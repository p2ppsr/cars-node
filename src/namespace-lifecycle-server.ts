import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import 'express-async-errors';
import { closeHttpServer } from './http-server';
import { runKubectlRead } from './kubectl-read';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import logger from './logger';
import { assertProjectId } from './namespace-lifecycle';

const serviceAccountName = process.env.CARS_RUNTIME_SERVICE_ACCOUNT || 'cars-operator-node';
const serviceAccountNamespace = process.env.CARS_RUNTIME_SERVICE_ACCOUNT_NAMESPACE || 'cars-operator-system';
const roleName = process.env.CARS_PROJECT_RUNTIME_ROLE || 'cars-project-runtime';
const bindingName = process.env.CARS_PROJECT_RUNTIME_BINDING || 'cars-project-runtime';
const networkPolicyName = 'cars-tenant-baseline';
const namespacePrefix = 'cars-project-';
// Namespace provisioning precedes SQL commit. This explicit creation intent is
// bounded by the API server's immutable creationTimestamp, so retries/restarts
// cannot extend it or hide an abandoned namespace indefinitely.
const creationIntentAnnotation = 'cars.bsv.io/creation-intent';
export const NAMESPACE_CREATION_TRANSITION_MS = 120_000;
const requiredNamespaceLabels = {
  'app.kubernetes.io/managed-by': 'cars-namespace-lifecycle',
  'cars.bsv.io/managed': 'true',
  'pod-security.kubernetes.io/enforce': 'baseline',
  'pod-security.kubernetes.io/enforce-version': 'v1.34',
  'pod-security.kubernetes.io/audit': 'restricted',
  'pod-security.kubernetes.io/audit-version': 'v1.34',
  'pod-security.kubernetes.io/warn': 'restricted',
  'pod-security.kubernetes.io/warn-version': 'v1.34',
};

function listenPort(): number {
  const value = Number.parseInt(process.env.CARS_NAMESPACE_LIFECYCLE_LISTEN_PORT || '7780', 10);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('CARS_NAMESPACE_LIFECYCLE_LISTEN_PORT must be a valid TCP port');
  }
  return value;
}

function token(): string {
  const value = process.env.CARS_NAMESPACE_LIFECYCLE_TOKEN;
  if (!value || value.length < 32) {
    throw new Error('CARS_NAMESPACE_LIFECYCLE_TOKEN must contain at least 32 characters');
  }
  return value;
}

function authorized(header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice(7));
  const expected = Buffer.from(token());
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function namespaceName(projectId: string): string {
  assertProjectId(projectId);
  return `${namespacePrefix}${projectId}`;
}

export function runKubectl(args: string[], input?: object, timeoutMs = 120000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimeout: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimeout = setTimeout(() => child.kill('SIGKILL'), 250);
      killTimeout.unref();
    }, timeoutMs);
    const collect = (target: Buffer[], chunk: Buffer) => {
      const value = Buffer.from(chunk);
      outputBytes += value.length;
      if (outputBytes > 16 * 1024 * 1024) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`kubectl ${args[0]} output exceeded 16 MiB`));
        return;
      }
      target.push(value);
    };
    child.stdout.on('data', chunk => collect(stdout, chunk));
    child.stderr.on('data', chunk => collect(stderr, chunk));
    child.once('error', error => {
      clearTimeout(timeout);
      clearTimeout(killTimeout);
      settled = true;
      reject(error);
    });
    // The exit event can precede the final stdout/stderr data. Namespace
    // inventories must be complete before JSON.parse sees them.
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(killTimeout);
      if (settled) return;
      settled = true;
      if (code === 0 && !timedOut) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim();
      if (timedOut) {
        reject(new Error(`kubectl ${args[0]} timed out after ${timeoutMs}ms: ${detail.slice(0, 800)}`));
        return;
      }
      reject(new Error(`kubectl ${args[0]} failed (${signal ? `signal ${signal}` : `exit ${code}`}): ${detail.slice(0, 800)}`));
    });
    if (input) child.stdin.end(JSON.stringify(input));
    else child.stdin.end();
  });
}

const readinessAuthorizationChecks = [
  ['create', 'namespaces'],
  ['patch', 'namespaces'],
  ['delete', 'namespaces'],
  ['list', 'namespaces'],
  ['create', 'rolebindings', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['get', 'rolebindings', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['patch', 'rolebindings', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['list', 'rolebindings', '--all-namespaces'],
  ['create', 'networkpolicies.networking.k8s.io', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['get', 'networkpolicies.networking.k8s.io', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['patch', 'networkpolicies.networking.k8s.io', '--namespace', `${namespacePrefix}${'0'.repeat(32)}`],
  ['list', 'networkpolicies.networking.k8s.io', '--all-namespaces'],
];

type AuthorizationCheck = (check: string[]) => Promise<string>;

async function runAuthorizationCheck(check: string[]): Promise<string> {
  return runKubectlRead(['auth', 'can-i', ...check], runKubectl);
}

export async function verifyNamespaceLifecyclePermissions(
  checkAuthorization: AuthorizationCheck = runAuthorizationCheck,
): Promise<void> {
  const results = await Promise.all(readinessAuthorizationChecks.map(async check => ({
    check,
    allowed: (await checkAuthorization(check)).trim(),
  })));
  const denied = results.find(result => result.allowed !== 'yes');
  if (denied) throw new Error(`ServiceAccount cannot ${denied.check[0]} ${denied.check[1]}`);
}

let readinessValidUntil = 0;
let readinessPromise: Promise<void> | undefined;

async function verifyCachedNamespaceLifecyclePermissions(): Promise<void> {
  if (Date.now() < readinessValidUntil) return;
  if (!readinessPromise) {
    readinessPromise = verifyNamespaceLifecyclePermissions()
      .then(() => {
        readinessValidUntil = Date.now() + 30000;
      })
      .finally(() => {
        readinessPromise = undefined;
      });
  }
  return readinessPromise;
}

function namespaceDocument(projectId: string) {
  return {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name: namespaceName(projectId),
      annotations: { [creationIntentAnnotation]: 'v1' },
      labels: {
        ...requiredNamespaceLabels,
        'cars.bsv.io/project-id': projectId,
      },
    },
  };
}

function bindingDocument(projectId: string) {
  return {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: bindingName,
      namespace: namespaceName(projectId),
      labels: {
        'app.kubernetes.io/managed-by': 'cars-namespace-lifecycle',
        'cars.bsv.io/managed': 'true',
        'cars.bsv.io/project-id': projectId,
      },
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'ClusterRole',
      name: roleName,
    },
    subjects: [{
      kind: 'ServiceAccount',
      name: serviceAccountName,
      namespace: serviceAccountNamespace,
    }],
  };
}

function networkPolicyDocument(projectId: string) {
  const namespace = namespaceName(projectId);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: networkPolicyName,
      namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'cars-namespace-lifecycle',
        'cars.bsv.io/managed': 'true',
        'cars.bsv.io/project-id': projectId,
      },
    },
    spec: {
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [{
        from: [
          { podSelector: {} },
          { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'ingress' } } },
          { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'envoy-gateway-system' } } },
          { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cars-operator-system' } } },
        ],
      }],
      egress: [
        { to: [{ podSelector: {} }] },
        {
          to: [{
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
            podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
          }],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
        {
          to: [{
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cars-operator-system' } },
            podSelector: {
              matchLabels: {
                'app.kubernetes.io/component': 'haproxy',
                'app.kubernetes.io/instance': 'shared-mysql',
              },
            },
          }],
          ports: [{ protocol: 'TCP', port: 3306 }],
        },
        {
          to: [{
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cars-operator-system' } },
            podSelector: { matchLabels: { app: 'shared-mongo' } },
          }],
          ports: [{ protocol: 'TCP', port: 27017 }],
        },
        {
          to: [{
            ipBlock: {
              cidr: '0.0.0.0/0',
              except: [
                '10.0.0.0/8',
                '100.64.0.0/10',
                '127.0.0.0/8',
                '169.254.0.0/16',
                '172.16.0.0/12',
                '192.168.0.0/16',
                '224.0.0.0/4',
                '240.0.0.0/4',
              ],
            },
          }],
          ports: [
            { protocol: 'TCP', port: 80 },
            { protocol: 'TCP', port: 443 },
            { protocol: 'UDP', port: 443 },
          ],
        },
      ],
    },
  };
}

function bindingIsValid(binding: any, projectId: string): boolean {
  const subjects = binding?.subjects || [];
  return binding?.metadata?.name === bindingName &&
    binding?.metadata?.namespace === namespaceName(projectId) &&
    binding?.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'cars-namespace-lifecycle' &&
    binding?.metadata?.labels?.['cars.bsv.io/managed'] === 'true' &&
    binding?.metadata?.labels?.['cars.bsv.io/project-id'] === projectId &&
    binding?.roleRef?.apiGroup === 'rbac.authorization.k8s.io' &&
    binding?.roleRef?.kind === 'ClusterRole' &&
    binding?.roleRef?.name === roleName &&
    subjects.length === 1 &&
    subjects[0]?.kind === 'ServiceAccount' &&
    subjects[0]?.name === serviceAccountName &&
    subjects[0]?.namespace === serviceAccountNamespace;
}

function namespaceIsValid(namespace: any, projectId: string): boolean {
  const labels = namespace?.metadata?.labels || {};
  return namespace?.metadata?.name === namespaceName(projectId) &&
    labels['cars.bsv.io/project-id'] === projectId &&
    Object.entries(requiredNamespaceLabels).every(([key, value]) => labels[key] === value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value);
}

function networkPolicyIsValid(policy: any, projectId: string): boolean {
  const expected = networkPolicyDocument(projectId);
  return policy?.metadata?.name === networkPolicyName &&
    policy?.metadata?.namespace === namespaceName(projectId) &&
    policy?.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'cars-namespace-lifecycle' &&
    policy?.metadata?.labels?.['cars.bsv.io/managed'] === 'true' &&
    policy?.metadata?.labels?.['cars.bsv.io/project-id'] === projectId &&
    canonicalJson(policy?.spec) === canonicalJson(expected.spec);
}

export async function ensure(projectId: string, execute: typeof runKubectl = runKubectl): Promise<void> {
  const apply = (document: object) =>
    execute(['apply', '--server-side', '--field-manager=cars-namespace-lifecycle', '-f', '-'], document);
  await apply(namespaceDocument(projectId));
  await apply(bindingDocument(projectId));
  await apply(networkPolicyDocument(projectId));
  // Keep admission and field ownership checks serial. Both objects must be
  // read back after the last write, even when one verification fails.
  const namespace = namespaceName(projectId);
  const [binding, policy] = await Promise.allSettled([
    execute(['-n', namespace, 'get', 'rolebinding', bindingName, '-o', 'json']),
    execute(['-n', namespace, 'get', 'networkpolicy', networkPolicyName, '-o', 'json']),
  ]);
  if (binding.status === 'rejected') throw binding.reason;
  if (!bindingIsValid(JSON.parse(binding.value), projectId)) {
    throw new Error(`RoleBinding verification failed for ${namespace}`);
  }
  if (policy.status === 'rejected') throw policy.reason;
  if (!networkPolicyIsValid(JSON.parse(policy.value), projectId)) {
    throw new Error(`NetworkPolicy verification failed for ${namespace}`);
  }
}

async function remove(projectId: string): Promise<void> {
  const namespace = namespaceName(projectId);
  await runKubectl(['delete', 'namespace', namespace, '--ignore-not-found=true', '--wait=true', '--timeout=120s'], undefined, 130000);
  try {
    await runKubectl(['get', 'namespace', namespace, '-o', 'name']);
    throw new Error(`Namespace ${namespace} still exists after deletion`);
  } catch (error: any) {
    if (!String(error?.message).includes('NotFound') && !String(error?.message).includes('not found')) throw error;
  }
}

async function audit(projectIds: string[], deletingProjectIds: string[] = []) {
  const [namespaceList, bindingList, policyList] = await Promise.all([
    ['get', 'namespaces', '-l', 'cars.bsv.io/managed=true', '-o', 'json'],
    ['get', 'rolebindings', '--all-namespaces', '-l', 'cars.bsv.io/managed=true', '-o', 'json'],
    ['get', 'networkpolicies', '--all-namespaces', '-l', 'cars.bsv.io/managed=true', '-o', 'json'],
  ].map(async args => JSON.parse(await runKubectlRead(args, runKubectl))));
  return namespaceInventoryReport(projectIds, deletingProjectIds, namespaceList, bindingList, policyList);
}

export function namespaceInventoryReport(projectIds: string[], deletingProjectIds: string[], namespaceList: any, bindingList: any, policyList: any, nowMs = Date.now()) {
  const expected = new Set(projectIds.map(projectId => {
    assertProjectId(projectId);
    return namespaceName(projectId);
  }));
  const deleting = new Set(deletingProjectIds.map(projectId => {
    const name = namespaceName(projectId);
    if (!expected.has(name)) throw new Error('Deletion transition must belong to an expected project');
    return name;
  }));
  const namespaceByName = new Map<string, any>((namespaceList.items || [])
    .map((item: any) => [item?.metadata?.name, item] as const)
    .filter(([name]) => Boolean(name)));
  const managed = new Set<string>(namespaceByName.keys());
  const bindingByNamespace = new Map<string, any>();
  for (const binding of bindingList.items || []) {
    if (binding?.metadata?.name === bindingName) bindingByNamespace.set(binding.metadata.namespace, binding);
  }
  const policyByNamespace = new Map<string, any>();
  for (const policy of policyList.items || []) {
    if (policy?.metadata?.name === networkPolicyName) policyByNamespace.set(policy.metadata.namespace, policy);
  }
  const missingNamespaces = [...expected].filter(name => !managed.has(name) && !deleting.has(name)).sort();
  const creatingNamespaces = [...managed].filter(name => {
    if (expected.has(name) || !/^cars-project-[a-f0-9]{32}$/.test(name)) return false;
    const namespace = namespaceByName.get(name);
    if (namespace?.metadata?.annotations?.[creationIntentAnnotation] !== 'v1' ||
      !namespaceIsValid(namespace, name.slice(namespacePrefix.length))) return false;
    const createdAt = Date.parse(namespace.metadata.creationTimestamp);
    return Number.isFinite(createdAt) && createdAt <= nowMs &&
      nowMs - createdAt < NAMESPACE_CREATION_TRANSITION_MS;
  }).sort();
  const creating = new Set(creatingNamespaces);
  const orphanNamespaces = [...managed].filter(name => !expected.has(name) && !creating.has(name)).sort();
  const invalidNamespaces = [...expected]
    .filter(name => managed.has(name))
    .filter(name => !namespaceIsValid(namespaceByName.get(name), name.slice(namespacePrefix.length)))
    .sort();
  const validating = new Set([...expected, ...creating]);
  const invalidBindings = [...validating]
    .filter(name => managed.has(name))
    .filter(name => (!deleting.has(name) && !creating.has(name)) || bindingByNamespace.has(name))
    .filter(name => !bindingIsValid(bindingByNamespace.get(name), name.slice(namespacePrefix.length)))
    .sort();
  const invalidNetworkPolicies = [...validating]
    .filter(name => managed.has(name))
    .filter(name => (!deleting.has(name) && !creating.has(name)) || policyByNamespace.has(name))
    .filter(name => !networkPolicyIsValid(policyByNamespace.get(name), name.slice(namespacePrefix.length)))
    .sort();
  return {
    status: missingNamespaces.length || orphanNamespaces.length || invalidNamespaces.length || invalidBindings.length || invalidNetworkPolicies.length ? 'error' : 'ok',
    expectedProjects: expected.size,
    managedNamespaces: managed.size,
    creatingNamespaces,
    missingNamespaces,
    orphanNamespaces,
    invalidNamespaces,
    invalidBindings,
    invalidNetworkPolicies,
    deletingNamespaces: [...deleting].sort(),
  };
}

export {
  namespaceDocument,
  bindingDocument,
  networkPolicyDocument,
  bindingIsValid,
  namespaceIsValid,
  networkPolicyIsValid,
};

async function main() {
  token();
  const port = listenPort();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use(rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many namespace-lifecycle requests' },
  }));

  app.get('/health/live', (_req, res) => res.json({ status: 'ok', live: true }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await verifyCachedNamespaceLifecyclePermissions();
      res.json({ status: 'ok', ready: true });
    } catch {
      res.status(503).json({ status: 'error', ready: false });
    }
  });
  app.use((req, res, next) => {
    if (!authorized(req.header('authorization'))) return res.status(401).json({ error: 'Unauthorized' });
    next();
  });
  app.put('/v1/projects/:projectId', async (req, res) => {
    try {
      await ensure(req.params.projectId);
      res.json({ status: 'ok', namespace: namespaceName(req.params.projectId) });
    } catch (error: any) {
      logger.error({ projectId: req.params.projectId, error: error.message, alert: 'cars.namespace_lifecycle.ensure_failed' }, 'Namespace ensure failed');
      res.status(error?.statusCode === 400 ? 400 : 503).json({ error: 'Unable to ensure project namespace' });
    }
  });
  app.delete('/v1/projects/:projectId', async (req, res) => {
    try {
      await remove(req.params.projectId);
      res.json({ status: 'ok' });
    } catch (error: any) {
      logger.error({ projectId: req.params.projectId, error: error.message, alert: 'cars.namespace_lifecycle.delete_failed' }, 'Namespace deletion failed');
      res.status(error?.statusCode === 400 ? 400 : 503).json({ error: 'Unable to delete project namespace' });
    }
  });
  app.post('/v1/audit', async (req, res) => {
    try {
      if (
        !Array.isArray(req.body?.projectIds) || req.body.projectIds.length > 10000 ||
        req.body.projectIds.some((projectId: unknown) => typeof projectId !== 'string')
      ) {
        return res.status(400).json({ error: 'projectIds must be an array' });
      }
      const deleting = req.body.deletingProjectIds ?? [];
      if (!Array.isArray(deleting) || deleting.length > 10000 || deleting.some(id => typeof id !== 'string' || !req.body.projectIds.includes(id))) {
        return res.status(400).json({ error: 'deletingProjectIds must be a subset of projectIds' });
      }
      const report = await audit(req.body.projectIds, deleting);
      res.status(report.status === 'ok' ? 200 : 409).json(report);
    } catch (error: any) {
      logger.error({ error: error.message, alert: 'cars.namespace_lifecycle.audit_failed' }, 'Namespace lifecycle audit failed');
      res.status(error?.statusCode === 400 ? 400 : 503).json({ error: 'Unable to audit project namespaces' });
    }
  });

  const server = app.listen(port, '0.0.0.0', () => logger.info({ port }, 'CARS namespace lifecycle controller listening'));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void closeHttpServer(server).catch(error => {
      logger.error({ error, alert: 'cars.namespace_lifecycle.shutdown_failed' }, 'Namespace lifecycle shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (require.main === module) {
  main().catch(error => {
    logger.fatal({ error: error.message, alert: 'cars.namespace_lifecycle.startup_failed' }, 'Namespace lifecycle controller failed to start');
    process.exit(1);
  });
}
