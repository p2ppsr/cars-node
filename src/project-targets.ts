import { FRONTEND_RUNTIME, type StaticBundle } from './static-bundle';

const targetsKey = 'cars.bsv.io/deploy-targets';
const releaseKey = 'cars.bsv.io/deployment-id';
const digestKey = 'cars.bsv.io/static-sha256';
const releaseId = /^[a-f0-9]{32}$/;

function targets(frontend: boolean, backend: boolean) {
    return [frontend && 'frontend', backend && 'backend'].filter(Boolean).join(',');
}

// Play may stage new assets while still serving the previous document.
// Its primary bundle identifies the release actually published at this step.
export function projectAnnotations(deploymentId: string, frontend: boolean, backend: boolean, bundle?: StaticBundle) {
    return { [targetsKey]: targets(frontend, backend), [releaseKey]: deploymentId, ...bundle?.annotations };
}

// Parse the final tag, never the registry port or digest. A maintenance
// rebase may replace the original tag. Keep its identity unknown instead of
// interpreting a runtime version as a CARS deployment ID.
function imageRelease(image: string, projectId: string, component: string): string | null {
    const match = /^[^\s@]+\/cars-project-([a-f0-9]{32})\/(frontend|backend):([a-f0-9]{32})(?:@sha256:[a-f0-9]{64})?$/.exec(image);
    return match && match[1] === projectId && match[2] === component ? match[3] : null;
}

function maintenanceImage(container: any, projectId: string) {
    if (!/^[^\s@]+:[\w.-]+@sha256:[a-f0-9]{64}$/.test(container.image)) return false;
    // A backend may use a shared runtime after a maintenance rebase.
    // This never exempts the project from any backend checks.
    if (container.name === 'backend') return !container.image.includes('/cars-project-');
    return container.image.includes(`/cars-project-${projectId}/frontend:nginx-`) &&
        container.readinessProbe?.httpGet?.path === '/';
}

function playRelease(deployment: any, frontend: any): string | null {
    const meta = deployment.metadata?.annotations;
    const template = deployment.spec.template;
    const digest = meta?.[digestKey];
    const map = template.spec.volumes?.find(v => v.name === 'static-frontend')?.configMap;
    const mounted = (path: string) => frontend.volumeMounts?.some(m =>
        m.name === 'static-frontend' && m.mountPath === path && /^f\d+$/.test(m.subPath) && m.readOnly);
    if (frontend.image !== FRONTEND_RUNTIME || !releaseId.test(meta?.[releaseKey]) ||
        !/^[a-f0-9]{64}$/.test(digest) || template.metadata?.annotations?.[digestKey] !== digest ||
        map?.name !== 'cars-static-' + digest.slice(0, 40) || map.defaultMode !== 0o644 || map.optional || map.items ||
        !mounted('/usr/share/nginx/html/index.html') || !mounted('/etc/nginx/conf.d/default.conf')) return null;
    return meta[releaseKey];
}

// Older deployments have no target declaration. A missing backend alone is
// never proof of static hosting. Require independent agreement between the
// generated workload, Service and routes before omitting backend checks.
export function projectTargets(projectId: string, deployment: any, service: any,
                               frontendHost: string, backendHost: string, readyPods: any[]) {
    const annotations = deployment?.metadata?.annotations || {};
    const spec = deployment?.spec?.template?.spec;
    const containers = spec?.containers || [];
    const ports = service?.spec?.ports || [];
    const frontend = containers.find(c => c.name === 'frontend');
    const backend = containers.find(c => c.name === 'backend');
    const actual = targets(!!frontend, !!backend);
    const count = Number(!!frontend) + Number(!!backend);
    const legacy = annotations[targetsKey] === undefined && annotations[releaseKey] === undefined;
    const legacyPort = legacy && ports.some(p => p.name === 'frontend' && p.targetPort === 80);
    const frontendPort = legacyPort ? 80 : backend ? 8081 : 8080;
    const validPort = (container: any, port: number, target: number) =>
        container.ports?.some(p => p.containerPort === target && (p.protocol ?? 'TCP') === 'TCP') &&
        ports.some(p => p.name === container.name && p.port === port && p.targetPort === target && (p.protocol ?? 'TCP') === 'TCP');

    if (!actual || containers.length !== count || ports.length !== count ||
        (annotations[targetsKey] !== undefined && annotations[targetsKey] !== actual) ||
        !!frontend !== !!frontendHost || !!backend !== !!backendHost ||
        (frontend && !validPort(frontend, 80, frontendPort)) ||
        (backend && !validPort(backend, 8080, 8080)) ||
        (!backend && spec.initContainers?.length) ||
        service?.spec?.selector?.app !== 'cars-project-' + projectId.slice(0, 24)) {
        return { frontendOnly: false, deploymentId: null, error: 'Project targets, containers, service ports or routes disagree' };
    }

    const digest = annotations[digestKey];
    const frontendId = frontend && (digest !== undefined ? playRelease(deployment, frontend) :
        imageRelease(frontend.image, projectId, 'frontend'));
    const backendId = backend && imageRelease(backend.image, projectId, 'backend');
    const rebased = legacy && digest === undefined && containers.every(c => maintenanceImage(c, projectId));
    const deploymentId = rebased ? null : (backend ? backendId : frontendId);
    if ((!rebased && (!deploymentId || (frontend && frontendId !== deploymentId))) ||
        (digest !== undefined && backend) || (!legacy && annotations[releaseKey] !== deploymentId)) {
        return { frontendOnly: false, deploymentId: null, error: 'Project release and deployed images disagree' };
    }

    // Ready replicas can still belong to an older revision during a rollout.
    const matches = (pod: any) => containers.every(c =>
        pod.spec?.containers?.some(p => p.name === c.name && p.image === c.image)) &&
        pod.metadata?.annotations?.[digestKey] === digest &&
        Object.entries(service.spec.selector).every(([k, v]) => pod.metadata?.labels?.[k] === v);
    const minimum = Math.min(deployment.spec.replicas || 0, 2);
    if (minimum < 1 || readyPods.length < minimum || !readyPods.every(matches) ||
        !deployment.metadata?.generation || deployment.status?.observedGeneration !== deployment.metadata.generation ||
        (deployment.status?.availableReplicas ?? 0) < minimum) {
        return { frontendOnly: !backend, deploymentId: null, error: 'Ready pods do not yet match the project release' };
    }
    return { frontendOnly: !backend, deploymentId, error: undefined };
}
