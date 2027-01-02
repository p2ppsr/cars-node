import { parseAllDocuments } from 'yaml';
import { buildProjectGatewayResources, type ProjectGatewayOptions } from './gateway-routes';
import { playHost } from './play-publisher';
import { runCommand } from './process';

export type ReadHelm = (args: string[]) => Promise<string>;

function routing(manifest: string) {
  const routes = [];
  for (const document of parseAllDocuments(manifest, { prettyErrors: false, logLevel: 'silent' })) {
    if (document.errors.length || document.warnings.length) throw new Error();
    const item = document.toJS({ maxAliasCount: 0 });
    if (!item) continue;
    if (!item.kind || ['Ingress', 'List', 'Certificate'].includes(item.kind) || item.kind.endsWith('List')) throw new Error();
    if (item.kind === 'Gateway' || item.kind === 'HTTPRoute') routes.push(item);
  }
  return routes;
}

// Compare routing semantics, ignoring status, Kubernetes defaults and Helm
// tracking metadata. Do not retain or log the raw chart, which may contain
// application configuration and static bundles.
function projection(item: any, namespace: string) {
  const { apiVersion, kind, metadata, spec } = item;
  if (apiVersion !== 'gateway.networking.k8s.io/v1' || !metadata.name ||
      (metadata.namespace ?? namespace) !== namespace) throw new Error();
  if (kind === 'Gateway') {
    const a = metadata.annotations;
    if (a['cert-manager.io/issuer'] || a['cert-manager.io/issuer-kind'] || a['cert-manager.io/issuer-group']) throw new Error();
    const listeners = spec.listeners.map(l => [
      l.name, l.hostname, l.protocol, l.port, l.tls.mode,
      l.allowedRoutes?.namespaces?.from ?? 'Same', l.allowedRoutes?.kinds ?? [],
      l.allowedRoutes?.namespaces?.from === 'Selector' ? l.allowedRoutes.namespaces.selector : null,
      l.tls.certificateRefs.map(r => [r.group ?? '', r.kind ?? 'Secret', r.namespace ?? namespace, r.name]),
    ]);
    return { base: [a['cert-manager.io/cluster-issuer'], spec.gatewayClassName], listeners };
  }
  return {
    base: [
      spec.hostnames,
      spec.parentRefs.map(p => [p.group ?? 'gateway.networking.k8s.io', p.kind ?? 'Gateway',
        p.namespace ?? namespace, p.name, p.sectionName, p.port]),
      spec.rules.map(r => [
        (r.matches ?? [{}]).map(m => [m.path?.type ?? 'PathPrefix', m.path?.value ?? '/',
          m.method, m.headers ?? [], m.queryParams ?? []]),
        (r.backendRefs ?? []).map(b => [b.group ?? '', b.kind ?? 'Service',
          b.namespace ?? namespace, b.name, b.port, b.weight ?? 1]),
        (r.filters ?? []).filter(f => f.type === 'RequestRedirect' || f.type === 'URLRewrite')
          .map(f => [f.type, f.requestRedirect?.scheme, f.requestRedirect?.hostname, f.requestRedirect?.port,
            f.requestRedirect?.statusCode, f.requestRedirect?.path, f.urlRewrite]),
      ]),
    ],
    listeners: [],
  };
}

const key = (item: any) => item.kind + '/' + item.metadata.name;
const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

// Helm can prune any previous resource, even an unrelated-looking listener,
// and --atomic may restore the last deployed chart. Both must preserve TLS.
export async function checkedRelease(options: ProjectGatewayOptions, items: any[], bindings: ReadonlyMap<string, string>,
    read: ReadHelm = args => runCommand('helm', args, { timeoutMs: 15000, maxOutputBytes: 8 * 1024 * 1024 })) {
  const release = options.releaseName;
  const ns = 'cars-project-' + options.projectUuid;
  try {
    const list = JSON.parse(await read(['list', '-n', ns, '--filter', '^' + release + '$', '-o', 'json']));
    if (!Array.isArray(list) || list.length > 1) throw new Error();
    const previous = list[0];
    if (list.length && (!previous || previous.name !== release || previous.namespace !== ns || previous.status !== 'deployed' ||
        !/^[1-9][0-9]*$/.test(previous.revision) || !Number.isSafeInteger(Number(previous.revision)))) throw new Error();
    const prior = previous ? routing(await read(['get', 'manifest', release, '-n', ns, '--revision', String(previous.revision)])) : [];
    const planned = routing(buildProjectGatewayResources(options, { bindings }));
    const expected = new Map(planned.map(item => [key(item), item]));
    const owned = items.filter(i => i.metadata.annotations?.['meta.helm.sh/release-name'] === release);
    if ((previous && !prior.some(item => item.kind === 'Gateway')) || owned.length !== prior.length ||
        new Set(prior.map(key)).size !== prior.length || new Set(owned.map(key)).size !== owned.length) throw new Error();
    for (const item of items) {
      if (expected.has(key(item)) && !owned.includes(item)) throw new Error();
    }
    const retired = new Set<string>();
    for (const item of prior) {
      const live = owned.find(i => key(i) === key(item));
      if (!live || live.metadata.deletionTimestamp ||
          live.metadata.annotations['meta.helm.sh/release-namespace'] !== ns ||
          live.metadata.labels?.['app.kubernetes.io/managed-by'] !== 'Helm') throw new Error();
      const before = projection(item, ns);
      if (!same(before, projection(live, ns))) throw new Error();
      const next = expected.get(key(item));
      if (!next) {
        // A Play rename retires only the previous exact shared-host routes.
        // No local TLS listener or certificate is changed for a rename.
        const host = item.spec.hostnames?.[0];
        if (item.kind !== 'HTTPRoute' || !options.sharedPlayTLS || !playHost(host) ||
            host === options.frontendCustomDomain) throw new Error();
        const old = routing(buildProjectGatewayResources({ ...options, frontendCustomDomain: host }, { bindings }))
          .find(i => key(i) === key(item));
        if (!old || !same(before, projection(old, ns))) throw new Error();
        retired.add(host);
        continue;
      }
      const after = projection(next, ns);
      // New independent hosts append. Never move, remove or regroup a serving listener.
      if (!same(before.base, after.base) ||
          !same(before.listeners, after.listeners.slice(0, before.listeners.length))) throw new Error();
    }
    if (retired.size > 1) throw new Error();
    return { revision: previous ? Number(previous.revision) : 0, retired: [...retired][0] };
  } catch {
    throw new Error('Project TLS rollback inventory unavailable or incompatible. Verify the deployed Helm revision before upgrading.');
  }
}
