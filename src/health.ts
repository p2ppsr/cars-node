import { execFile, execFileSync } from 'child_process';
import axios from 'axios';
import type { Knex } from 'knex';
import { getProjectDbMode, getSharedDbConfig } from './shared-db';
import { assertProjectId, auditProjectNamespaces } from './namespace-lifecycle';
import { activeDeletionIds } from './project-deletion';
import { projectTargets } from './project-targets';
import { assertServingRoutes } from './project-tls';
import { playHost } from './play-publisher';
import { createKubernetesNamespaceReader } from './kubernetes-health';

type HealthStatus = 'ok' | 'degraded' | 'error';

interface HealthCheckResult {
    name: string;
    status: HealthStatus;
    critical: boolean;
    readinessCritical: boolean;
    livenessCritical: boolean;
    message?: string;
    details?: any;
    durationMs: number;
}

interface HealthCheckDefinition {
    name: string;
    critical?: boolean;
    readinessCritical?: boolean;
    livenessCritical?: boolean;
    handler: () => Promise<{ status?: HealthStatus; message?: string; details?: any } | void> | { status?: HealthStatus; message?: string; details?: any } | void;
}

function namespaceForProject(projectId: string) {
    return `cars-project-${projectId}`;
}

function releaseNameForProject(projectId: string) {
    return `cars-project-${projectId.substring(0, 24)}`;
}

function kubectlJson(args: string[]) {
    return JSON.parse(execFileSync('kubectl', args, {
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
    }));
}

function kubernetesHealthTimeoutMs() {
    const configured = Number(process.env.CARS_KUBERNETES_HEALTH_TIMEOUT_MS || 1000);
    if (!Number.isFinite(configured)) {
        return 1000;
    }
    return Math.max(100, Math.min(5000, Math.trunc(configured)));
}

function kubernetesHealthFailureGraceMs() {
    const configured = Number(process.env.CARS_KUBERNETES_HEALTH_FAILURE_GRACE_MS || 30_000);
    if (!Number.isFinite(configured)) {
        return 30_000;
    }
    return Math.max(100, Math.min(120_000, Math.trunc(configured)));
}

let lastKubernetesHealthSuccessAt = 0;
let namespaceReader: ReturnType<typeof createKubernetesNamespaceReader> | undefined;

async function getCarsNamespace() {
    if (process.env.KUBERNETES_SERVICE_HOST) {
        namespaceReader ??= createKubernetesNamespaceReader({
            host: process.env.KUBERNETES_SERVICE_HOST,
            port: Number(process.env.KUBERNETES_SERVICE_PORT_HTTPS || 443),
            serviceAccountDirectory: '/var/run/secrets/kubernetes.io/serviceaccount',
            timeoutMs: kubernetesHealthTimeoutMs,
        });
        return await namespaceReader.read();
    }
    return await new Promise<any>((resolve, reject) => {
        execFile(
            'kubectl',
            ['get', 'namespace', 'cars-operator-system', '-o', 'json'],
            {
                encoding: 'utf8',
                timeout: kubernetesHealthTimeoutMs(),
                maxBuffer: 1024 * 1024
            },
            (error, stdout) => {
                if (error) {
                    reject(error);
                    return;
                }
                try {
                    resolve(JSON.parse(stdout));
                } catch (parseError) {
                    reject(parseError);
                }
            }
        );
    });
}

async function checkKubernetesHealth() {
    try {
        const namespace = await getCarsNamespace();
        lastKubernetesHealthSuccessAt = Date.now();
        return {
            status: 'ok' as const,
            details: { phase: namespace.status?.phase || 'Unknown' }
        };
    } catch (error: any) {
        const failedAt = Date.now();
        const lastSuccessAgeMs = lastKubernetesHealthSuccessAt > 0
            ? failedAt - lastKubernetesHealthSuccessAt
            : undefined;
        const failureGraceMs = kubernetesHealthFailureGraceMs();
        if (lastSuccessAgeMs !== undefined && lastSuccessAgeMs <= failureGraceMs) {
            return {
                status: 'degraded' as const,
                message: error?.message || 'Kubernetes health check failed within the readiness grace period',
                details: { lastSuccessAgeMs, failureGraceMs }
            };
        }
        throw error;
    }
}

async function runHealthCheck(definition: HealthCheckDefinition): Promise<HealthCheckResult> {
    const startedAt = Date.now();
    try {
        const result = (await Promise.resolve(definition.handler())) || {};
        return {
            name: definition.name,
            status: result.status || 'ok',
            critical: definition.readinessCritical ?? definition.critical ?? true,
            readinessCritical: definition.readinessCritical ?? definition.critical ?? true,
            livenessCritical: definition.livenessCritical ?? definition.critical ?? true,
            message: result.message,
            details: result.details,
            durationMs: Date.now() - startedAt
        };
    } catch (error: any) {
        return {
            name: definition.name,
            status: 'error',
            critical: definition.readinessCritical ?? definition.critical ?? true,
            readinessCritical: definition.readinessCritical ?? definition.critical ?? true,
            livenessCritical: definition.livenessCritical ?? definition.critical ?? true,
            message: error?.message || 'Unexpected health-check error',
            durationMs: Date.now() - startedAt
        };
    }
}

function summarizeHealth(checks: HealthCheckResult[]): HealthStatus {
    if (checks.some(check => check.readinessCritical && check.status === 'error')) {
        return 'error';
    }
    if (checks.some(check => check.status !== 'ok')) {
        return 'degraded';
    }
    return 'ok';
}

function podReady(pod: any) {
    return pod?.status?.phase === 'Running' &&
        pod.status.conditions?.some((c: any) => c.type === 'Ready' && c.status === 'True') && Boolean(
        pod?.status?.containerStatuses?.length &&
        pod.status.containerStatuses.every((container: any) => container.ready)
    );
}

async function fetchHttpHealth(url: string) {
    const startedAt = Date.now();
    try {
        const response = await axios.get(url, {
            timeout: 5000,
            maxRedirects: 0,
            maxContentLength: 256 * 1024,
            validateStatus: () => true
        });
        return {
            status: response.status >= 200 && response.status < 400 && response.data?.status === 'ok' ? 'ok' : 'error',
            message: response.status >= 200 && response.status < 400 ? undefined : `HTTP ${response.status}`,
            details: {
                statusCode: response.status,
                response: response.data
            },
            durationMs: Date.now() - startedAt
        };
    } catch (error: any) {
        return {
            status: 'error',
            message: error?.message || 'HTTP health probe failed',
            durationMs: Date.now() - startedAt
        };
    }
}

export async function collectSystemHealth(db: Knex, options: {
    mainnetWalletReady: boolean;
    testnetWalletReady: boolean;
    teratestnetWalletConfigured?: boolean;
    teratestnetWalletReady?: boolean;
    migrationsComplete: boolean;
    namespaceLifecycleCheck?: (projectIds: string[], deletingProjectIds?: string[]) => Promise<any>;
    buildControllerCheck?: () => Promise<any>;
}) {
    const checks = await Promise.all([
        runHealthCheck({
            name: 'database',
            handler: async () => {
                await db.raw('select 1 as ok');
                return { status: 'ok' };
            }
        }),
        runHealthCheck({
            name: 'kubernetes',
            readinessCritical: true,
            livenessCritical: false,
            handler: checkKubernetesHealth
        }),
        runHealthCheck({
            name: 'startup',
            handler: async () => ({
                status: options.migrationsComplete ? 'ok' : 'error',
                message: options.migrationsComplete ? undefined : 'Database migrations are not complete'
            })
        }),
        runHealthCheck({
            name: 'wallets',
            handler: async () => {
                const requiredWalletsReady = options.mainnetWalletReady && options.testnetWalletReady;
                const teratestnetWalletReady = !options.teratestnetWalletConfigured || options.teratestnetWalletReady;
                const walletsReady = requiredWalletsReady && teratestnetWalletReady;
                return {
                    status: walletsReady ? 'ok' : 'error',
                    message: walletsReady ? undefined : 'One or more configured wallets are not ready',
                    details: {
                        mainnetWalletReady: options.mainnetWalletReady,
                        testnetWalletReady: options.testnetWalletReady,
                        teratestnetWalletConfigured: options.teratestnetWalletConfigured ?? false,
                        teratestnetWalletReady: options.teratestnetWalletReady ?? false
                    }
                };
            }
        }),
        runHealthCheck({
            name: 'projects',
            critical: false,
            handler: async () => {
                const countRow = await db('projects').count('* as count').first();
                return {
                    status: 'ok',
                    details: {
                        totalProjects: Number((countRow as any)?.count || 0)
                    }
                };
            }
        }),
        runHealthCheck({
            name: 'namespaceLifecycle',
            readinessCritical: true,
            livenessCritical: false,
            handler: async () => {
                const projectRows = await db('projects').select('project_uuid', 'deletion_requested_at');
                const projectIds = projectRows.map((row: any) => String(row.project_uuid));
                const audit = options.namespaceLifecycleCheck || auditProjectNamespaces;
                let report = await audit(projectIds, activeDeletionIds(projectRows));
                // Database intent and Kubernetes snapshots are separate reads.
                // Recheck a changing inventory once, never waive stable drift.
                if (report.status !== 'ok') {
                    const current = await db('projects').select('project_uuid', 'deletion_requested_at');
                    if (JSON.stringify(current) !== JSON.stringify(projectRows)) {
                        report = await audit(current.map((row: any) => String(row.project_uuid)), activeDeletionIds(current));
                    }
                }
                return {
                    status: report.status === 'ok' ? 'ok' : 'error',
                    message: report.status === 'ok' ? undefined : 'CARS project namespace drift detected',
                    details: report
                };
            }
        }),
        runHealthCheck({
            name: 'buildController',
            readinessCritical: true,
            livenessCritical: false,
            handler: async () => {
                if (options.buildControllerCheck) return await options.buildControllerCheck();
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 3000);
                try {
                    const response = await fetch('http://127.0.0.1:7790/health/ready', { signal: controller.signal });
                    const payload = await response.json().catch(() => ({}));
                    return {
                        status: response.ok && payload?.ready === true ? 'ok' : 'error',
                        message: response.ok ? undefined : `Build controller returned HTTP ${response.status}`,
                    };
                } finally {
                    clearTimeout(timeout);
                }
            }
        })
    ]);

    const status = summarizeHealth(checks);
    return {
        status,
        live: !checks.some(check => check.livenessCritical && check.status === 'error'),
        ready: !checks.some(check => check.readinessCritical && check.status === 'error'),
        checks
    };
}

export async function collectProjectHealth(projectId: string, options: {
    includeRemoteBackendHealth?: boolean;
    frontendCustomDomain?: string | null;
    backendCustomDomain?: string | null;
} = {}) {
    assertProjectId(projectId);
    const namespace = namespaceForProject(projectId);
    const releaseName = releaseNameForProject(projectId);
    const resources = kubectlJson([
        'get',
        'deploy,sts,svc,pdb,hpa,ingress,gateway.gateway.networking.k8s.io,httproute.gateway.networking.k8s.io,backendtrafficpolicy.gateway.envoyproxy.io',
        '-n', namespace,
        '-o', 'json'
    ]);
    const pods = kubectlJson(['get', 'pods', '-n', namespace, '-o', 'json']);
    const items = resources.items || [];
    const appDeployment = items.find((item: any) => item.kind === 'Deployment' && item.metadata?.name === `${releaseName}-deployment`);
    const appService = items.find((item: any) => item.kind === 'Service' && item.metadata?.name === `${releaseName}-service`);
    const appIngresses = items.filter((item: any) => item.kind === 'Ingress');
    const appGateways = items.filter((item: any) => item.kind === 'Gateway');
    const appRoutes = items.filter((item: any) => item.kind === 'HTTPRoute');
    const appTrafficPolicies = items.filter((item: any) => item.kind === 'BackendTrafficPolicy');
    const appPdb = items.find((item: any) => item.kind === 'PodDisruptionBudget' && item.metadata?.name === `${releaseName}-deployment`);
    const appHpa = items.find((item: any) => item.kind === 'HorizontalPodAutoscaler' && item.metadata?.name === `${releaseName}-deployment`);
    const mongoStatefulSet = items.find((item: any) => item.kind === 'StatefulSet' && item.metadata?.name === 'mongo-rs');
    const mongoArbiter = items.find((item: any) => item.kind === 'Deployment' && item.metadata?.name === 'mongo-arbiter');
    // Evicted or completed replicas can remain in the API long after a rollout.
    const appPods = (pods.items || []).filter((pod: any) => pod.metadata?.labels?.app === releaseName &&
        !pod.metadata?.deletionTimestamp && !['Succeeded', 'Failed'].includes(pod.status?.phase));
    const readyAppPods = appPods.filter((pod: any) => podReady(pod));
    const hostsForPort = (port: number): string[] => {
        const service = `${releaseName}-service`;
        const legacy = appIngresses.flatMap((ingress: any) => (ingress.spec?.rules || [])
            .filter((rule: any) => rule.http?.paths?.some((path: any) =>
                path.backend?.service?.name === service && path.backend.service.port?.number === port))
            .map((rule: any) => rule.host));
        const routed = appRoutes.flatMap((route: any) => route.spec?.rules?.some((rule: any) =>
            rule.backendRefs?.some((ref: any) => ref.name === service && (!ref.namespace || ref.namespace === namespace) &&
                (!ref.kind || ref.kind === 'Service') && !ref.group && ref.port === port && ref.weight !== 0)
        ) ? route.spec.hostnames || [] : []);
        return [...new Set<string>([...legacy, ...routed].filter(Boolean))];
    };
    const frontendHosts = hostsForPort(80);
    const backendHost = hostsForPort(8080)[0];
    const { frontendOnly, deploymentId, error: targetError } =
        projectTargets(projectId, appDeployment, appService, frontendHosts[0], backendHost, readyAppPods);

    const legacyStickyIngress = appIngresses.length > 0 && appIngresses.every((ingress: any) =>
        ingress.metadata?.annotations?.['nginx.ingress.kubernetes.io/affinity'] === 'cookie' &&
        ingress.metadata?.annotations?.['nginx.ingress.kubernetes.io/session-cookie-name'] === 'route'
    );
    const stickyGatewayRoutes = appRoutes.length > 0 && appTrafficPolicies.some((policy: any) =>
        policy.spec?.loadBalancer?.type === 'ConsistentHash' &&
        policy.spec?.loadBalancer?.consistentHash?.type === 'Cookie' &&
        policy.spec?.loadBalancer?.consistentHash?.cookie?.name === 'route'
    );
    const stickyIngress = legacyStickyIngress || stickyGatewayRoutes;

    // The chart provisions data services only when it includes a backend.
    const projectDbMode = frontendOnly ? undefined : getProjectDbMode();
    const sharedDbConfig = frontendOnly ? undefined : getSharedDbConfig();
    let pxcResources: any[] = [];
    if (projectDbMode === 'legacy-per-project') {
        try {
            pxcResources = kubectlJson(['get', 'pxc', '-n', namespace, '-o', 'json']).items || [];
        } catch {
            pxcResources = [];
        }
    }
    let sharedPxc: any | undefined;
    let sharedMongoStatefulSet: any | undefined;
    let sharedMongoArbiter: any | undefined;
    if (projectDbMode === 'shared') {
        try {
            sharedPxc = kubectlJson(['get', 'pxc', 'shared-mysql', '-n', sharedDbConfig.namespace, '-o', 'json']);
        } catch {
            sharedPxc = undefined;
        }
        try {
            sharedMongoStatefulSet = kubectlJson(['get', 'sts', 'shared-mongo', '-n', sharedDbConfig.namespace, '-o', 'json']);
        } catch {
            sharedMongoStatefulSet = undefined;
        }
        try {
            sharedMongoArbiter = kubectlJson(['get', 'deploy', 'shared-mongo-arbiter', '-n', sharedDbConfig.namespace, '-o', 'json']);
        } catch {
            sharedMongoArbiter = undefined;
        }
    }

    const pxc = pxcResources[0];
    let dbSecret: any | undefined;
    if (projectDbMode === 'shared') {
        try {
            dbSecret = kubectlJson(['get', 'secret', `${releaseName}-db-connection`, '-n', namespace, '-o', 'json']);
        } catch {
            dbSecret = undefined;
        }
    }

    const pending = [
        runHealthCheck({
            name: 'app-deployment',
            handler: async () => {
                if (!appDeployment) {
                    throw new Error('App deployment is missing');
                }
                if (targetError) throw new Error(targetError);
                const desiredReplicas = appDeployment.spec?.replicas || 0;
                const readyReplicas = appDeployment.status?.readyReplicas || 0;
                return {
                    status: desiredReplicas > 0 && readyReplicas >= Math.min(desiredReplicas, 2) ? 'ok' : 'error',
                    details: { desiredReplicas, readyReplicas, deploymentId }
                };
            }
        }),
        runHealthCheck({
            name: 'app-pods',
            handler: async () => ({
                status: appPods.length > 0 && appPods.every((pod: any) => podReady(pod)) ? 'ok' : 'error',
                details: {
                    podCount: appPods.length,
                    readyPodCount: readyAppPods.length,
                    pods: appPods.map((pod: any) => ({
                        name: pod.metadata?.name,
                        node: pod.spec?.nodeName,
                        ready: podReady(pod)
                    }))
                }
            })
        }),
        runHealthCheck({
            name: 'service-stickiness',
            handler: async () => ({
                status: appService?.spec?.sessionAffinity === 'ClientIP' ? 'ok' : 'error',
                details: {
                    sessionAffinity: appService?.spec?.sessionAffinity,
                    timeoutSeconds: appService?.spec?.sessionAffinityConfig?.clientIP?.timeoutSeconds
                }
            })
        }),
        runHealthCheck({
            name: 'gateway-routing',
            handler: () => {
                // Derive expected hosts independently of the route inventory.
                // A missing HTTPS route can leave a healthy redirect behind.
                const containers = appDeployment?.spec?.template?.spec?.containers || [];
                const domain = process.env.PROJECT_DEPLOYMENT_DNS_NAME;
                if (!domain) throw new Error('Project deployment DNS name is missing');
                assertServingRoutes({
                    projectUuid: projectId, releaseName,
                    frontendEnabled: containers.some(c => c.name === 'frontend'),
                    backendEnabled: containers.some(c => c.name === 'backend'),
                    frontendHost: `frontend.${projectId}.${domain}`,
                    backendHost: `backend.${projectId}.${domain}`,
                    frontendCustomDomain: options.frontendCustomDomain,
                    backendCustomDomain: options.backendCustomDomain,
                    sharedPlayTLS: playHost(options.frontendCustomDomain)
                }, [...appGateways, ...appRoutes]);
                return { details: {
                    gateways: appGateways.map((gateway: any) => gateway.metadata?.name),
                    routes: appRoutes.map((route: any) => route.metadata?.name)
                } };
            }
        }),
        runHealthCheck({
            name: 'traffic-stickiness',
            critical: false,
            handler: async () => ({
                status: stickyIngress ? 'ok' : 'degraded',
                details: {
                    ingresses: appIngresses.map((ingress: any) => ({
                        name: ingress.metadata?.name,
                        affinity: ingress.metadata?.annotations?.['nginx.ingress.kubernetes.io/affinity'],
                        sessionCookieName: ingress.metadata?.annotations?.['nginx.ingress.kubernetes.io/session-cookie-name']
                    })),
                    gatewayPolicies: appTrafficPolicies.map((policy: any) => ({
                        name: policy.metadata?.name,
                        type: policy.spec?.loadBalancer?.consistentHash?.type,
                        cookie: policy.spec?.loadBalancer?.consistentHash?.cookie?.name
                    }))
                }
            })
        }),
        runHealthCheck({
            name: 'pdb',
            critical: false,
            handler: async () => ({
                status: appPdb ? 'ok' : 'degraded',
                details: { name: appPdb?.metadata?.name || null }
            })
        }),
        runHealthCheck({
            name: 'hpa',
            critical: false,
            handler: async () => ({
                status: appHpa ? 'ok' : 'degraded',
                details: {
                    name: appHpa?.metadata?.name || null,
                    minReplicas: appHpa?.spec?.minReplicas || null,
                    maxReplicas: appHpa?.spec?.maxReplicas || null
                }
            })
        }),
    ];
    if (!frontendOnly) pending.push(
        runHealthCheck({
            name: 'mysql',
            handler: async () => {
                if (projectDbMode === 'shared') {
                    if (!dbSecret?.data?.KNEX_URL) {
                        return {
                            status: 'error',
                            message: 'Project DB secret is missing KNEX_URL',
                            details: { secret: `${releaseName}-db-connection` }
                        };
                    }
                    if (!sharedPxc) {
                        return {
                            status: 'error',
                            message: 'Shared MySQL cluster shared-mysql is missing',
                            details: { namespace: sharedDbConfig.namespace }
                        };
                    }
                    const ready = sharedPxc.status?.ready || 0;
                    const size = sharedPxc.spec?.pxc?.size || 0;
                    return {
                        status: ready >= size && size > 0 ? 'ok' : 'error',
                        details: {
                            mode: projectDbMode,
                            namespace: sharedDbConfig.namespace,
                            name: sharedPxc.metadata?.name,
                            ready,
                            size,
                            state: sharedPxc.status?.state
                        }
                    };
                }
                if (!pxc) {
                    return {
                        status: 'degraded',
                        message: 'No Percona cluster detected',
                        details: null
                    };
                }
                const ready = pxc.status?.ready || 0;
                const size = pxc.spec?.pxc?.size || 0;
                return {
                    status: ready >= size && size > 0 ? 'ok' : 'error',
                    details: {
                        name: pxc.metadata?.name,
                        ready,
                        size,
                        state: pxc.status?.state
                    }
                };
            }
        }),
        runHealthCheck({
            name: 'mongo',
            handler: async () => {
                if (projectDbMode === 'shared') {
                    if (!dbSecret?.data?.MONGO_URL) {
                        return {
                            status: 'error',
                            message: 'Project DB secret is missing MONGO_URL',
                            details: { secret: `${releaseName}-db-connection` }
                        };
                    }
                    if (!sharedMongoStatefulSet) {
                        return {
                            status: 'error',
                            message: 'Shared Mongo StatefulSet shared-mongo is missing',
                            details: { namespace: sharedDbConfig.namespace }
                        };
                    }
                    const desiredMembers = sharedMongoStatefulSet.spec?.replicas || 0;
                    const readyMembers = sharedMongoStatefulSet.status?.readyReplicas || 0;
                    const { arbiterReady, arbiterRequired, ready } = mongoReplicaReadiness(sharedMongoStatefulSet, sharedMongoArbiter);
                    return {
                        status: ready ? 'ok' : 'error',
                        details: {
                            mode: projectDbMode,
                            namespace: sharedDbConfig.namespace,
                            desiredMembers,
                            readyMembers,
                            arbiterRequired,
                            arbiterReady
                        }
                    };
                }
                if (!mongoStatefulSet) {
                    return {
                        status: 'degraded',
                        message: 'No mongo-rs StatefulSet detected',
                        details: null
                    };
                }
                const desiredMembers = mongoStatefulSet.spec?.replicas || 0;
                const readyMembers = mongoStatefulSet.status?.readyReplicas || 0;
                const arbiterReady = (mongoArbiter?.status?.readyReplicas || 0) >= 1;
                return {
                    status: desiredMembers > 0 && readyMembers >= desiredMembers && arbiterReady ? 'ok' : 'error',
                    details: {
                        desiredMembers,
                        readyMembers,
                        arbiterReady
                    }
                };
            }
        })
    );
    // /info reads the observed Kubernetes state, /health also exercises HTTP.
    if (!frontendOnly && options.includeRemoteBackendHealth) {
        pending.push(runHealthCheck({
            name: 'backend-http',
            handler: async () => {
                if (!backendHost) throw new Error('No backend host found');
                const live = await fetchHttpHealth(
                    `http://${releaseName}-service.${namespace}.svc.cluster.local:8080/health/live`
                );
                const ready = await fetchHttpHealth(
                    `http://${releaseName}-service.${namespace}.svc.cluster.local:8080/health/ready`
                );
                return {
                    status: live.status === 'ok' && ready.status === 'ok' ? 'ok' : 'error',
                    details: {
                        backendHost,
                        live,
                        ready
                    }
                };
            }
        }));
    }
    const checks = await Promise.all(pending);

    const status = summarizeHealth(checks);
    const online = status === 'ok';
    const issues = checks.filter(check => check.status !== 'ok').map(check => ({
        name: check.name,
        status: check.status,
        message: check.message
    }));

    return {
        status,
        online,
        namespace,
        releaseName,
        checkedAt: new Date().toISOString(),
        deploymentId,
        hosts: {
            frontend: frontendHosts[0] || null,
            backend: backendHost || null
        },
        app: {
            desiredReplicas: appDeployment?.spec?.replicas || 0,
            readyReplicas: appDeployment?.status?.readyReplicas || 0,
            podCount: appPods.length,
            readyPodCount: readyAppPods.length
        },
        traffic: {
            stickyService: appService?.spec?.sessionAffinity === 'ClientIP',
            stickyIngress
        },
        checks,
        issues
    };
}

/** Kubernetes readiness inventory; actual voting/data quorum is checked by operations. */
export function mongoReplicaReadiness(statefulSet: any, arbiter: any) {
    const desiredMembers = statefulSet?.spec?.replicas || 0;
    const readyMembers = statefulSet?.status?.readyReplicas || 0;
    const arbiterReady = (arbiter?.status?.readyReplicas || 0) >= 1;
    const arbiterRequired = desiredMembers < 3;
    return {
        arbiterReady,
        arbiterRequired,
        ready: desiredMembers >= 2 && readyMembers >= desiredMembers && (!arbiterRequired || arbiterReady),
    };
}
