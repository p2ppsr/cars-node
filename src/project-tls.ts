import type { Knex } from 'knex';
import {
  gatewayObjectName, listenerName, projectGatewayRecords, PROJECT_CLUSTER_ISSUER, PROJECT_GATEWAY_CLASS,
  type ProjectGatewayOptions,
} from './gateway-routes';
import { checkedRelease, type ReadHelm } from './project-helm';
import { reservedPlayDomain } from './play-publisher';

type Read = (names: string[]) => Promise<any>;
interface TlsPlan {
  bindings?: ReadonlyMap<string, string>;
  retired?: string;
  recheck(phase?: number): Promise<void>;
}

function current(status: any, generation: number, ...types: string[]) {
  return Number.isSafeInteger(generation) && generation > 0 && types.every(type => {
    const found = status?.conditions?.filter(c => c.type === type);
    return found?.length === 1 && found[0].status === 'True' && found[0].observedGeneration === generation;
  });
}

// Migrated Helm resources can predate the app and created-by labels. Always
// require the exact release annotations and reject contradictory labels.
function owned(item: any, release: string, namespace: string) {
  const meta = item?.metadata;
  return !!meta?.uid && !meta.deletionTimestamp && meta.labels?.['app.kubernetes.io/managed-by'] === 'Helm' &&
    (meta.labels.app === undefined || meta.labels.app === release) &&
    (meta.labels['created-by'] === undefined || meta.labels['created-by'] === 'cars') &&
    meta.annotations?.['meta.helm.sh/release-name'] === release &&
    meta.annotations['meta.helm.sh/release-namespace'] === namespace;
}

function routeReady(route: any, gateway: any, section: string, release: string, host: string, port: number) {
  const { namespace } = gateway.metadata;
  const redirect = section === 'http-acme';
  const shared = section === 'https-play';
  const name = redirect ? 'evans-acme-http01' : shared ? 'bitgenius-play' : gateway.metadata.name;
  const targetNamespace = shared || redirect ? 'envoy-gateway-system' : namespace;
  const parent = (ref: any) => ref?.name === name && (ref.namespace ?? namespace) === targetNamespace &&
    (ref.group ?? 'gateway.networking.k8s.io') === 'gateway.networking.k8s.io' &&
    (ref.kind ?? 'Gateway') === 'Gateway' && ref.sectionName === section && ref.port === undefined;
  const spec = route?.spec;
  const status = route?.status?.parents?.filter(p => parent(p.parentRef));
  const rule = spec?.rules?.[0];
  if (!owned(route, release, namespace) || spec?.hostnames?.length !== 1 || spec.hostnames[0] !== host ||
      spec.parentRefs?.length !== 1 || !parent(spec.parentRefs[0]) || spec.rules?.length !== 1 ||
      status?.length !== 1 || !current(status[0], route.metadata.generation, 'Accepted', 'ResolvedRefs')) return false;
  if (rule.matches && !rule.matches.some(m => (m.path?.type ?? 'PathPrefix') === 'PathPrefix' &&
      (m.path?.value ?? '/') === '/' && !m.method && !m.headers?.length && !m.queryParams?.length)) return false;
  if (redirect) {
    const to = rule.filters?.find(f => f.type === 'RequestRedirect')?.requestRedirect;
    return to?.scheme === 'https' && !to.hostname && !to.path && !to.port;
  }
  const ref = rule.backendRefs?.[0];
  return rule.backendRefs?.length === 1 && ref?.name === release + '-service' &&
    (ref.kind ?? 'Service') === 'Service' && (ref.namespace ?? namespace) === namespace &&
    (ref.group ?? '') === '' && ref.port === port && (ref.weight ?? 1) > 0 &&
    !rule.filters?.some(f => f.type === 'RequestRedirect' || f.type === 'URLRewrite');
}

// The deployment identity can read Gateway API status, not cert-manager
// Certificate conditions. Preserve every serving binding. A change to an
// existing Secret or its SAN set requires a separately verified migration.
function inspect(options: ProjectGatewayOptions, items: any[], serving: boolean) {
  const { projectUuid, releaseName } = options;
  const namespace = 'cars-project-' + projectUuid;
  const gatewayName = releaseName + '-gateway';
  const platform = 'project-' + projectUuid + '-tls';
  // The Play wildcard is owned externally. Its generated platform listener
  // still belongs to this project and must not drop an old custom binding.
  const records = projectGatewayRecords(options).filter(r => !options.sharedPlayTLS || r.host !== options.frontendCustomDomain);
  if (!/^[a-f0-9]{32}$/.test(projectUuid) || releaseName !== 'cars-project-' + projectUuid.slice(0, 24) ||
      (options.frontendEnabled && !options.frontendHost.startsWith('frontend.' + projectUuid + '.')) ||
      (options.backendEnabled && !options.backendHost.startsWith('backend.' + projectUuid + '.')) ||
      records.some(({ host }) => reservedPlayDomain(host) || host.length > 253 || !host.includes('.') ||
        host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
    throw new Error('Invalid project TLS identity or hostname');
  }

  if (!Array.isArray(items) || items.some(item => item.metadata?.namespace !== namespace ||
      item.apiVersion !== 'gateway.networking.k8s.io/v1' || !['Gateway', 'HTTPRoute'].includes(item.kind))) {
    throw new Error('Unexpected project TLS inventory');
  }
  const gateways = items.filter(item => item.kind === 'Gateway');
  const routes = items.filter(item => item.kind === 'HTTPRoute');
  const matches = gateways.filter(g => g.metadata.name === gatewayName);
  const gateway = matches[0];
  const bindings = new Map<string, string>();
  const identities: Array<[string, number, number?]> = [];
  if (gateway) {
    const { metadata: meta, spec, status } = gateway;
    const annotations = meta.annotations;
    if (matches.length !== 1 || !owned(gateway, releaseName, namespace) ||
        annotations['cert-manager.io/cluster-issuer'] !== PROJECT_CLUSTER_ISSUER ||
        annotations['cert-manager.io/issuer'] || annotations['cert-manager.io/issuer-kind'] ||
        annotations['cert-manager.io/issuer-group'] || spec?.gatewayClassName !== PROJECT_GATEWAY_CLASS ||
        !spec.listeners?.length || !current(status, meta.generation, 'Accepted', 'Programmed')) {
      throw new Error('Project TLS Gateway ownership or readiness mismatch');
    }
    identities.push([meta.uid, meta.generation]);
    for (const listener of spec.listeners) {
      const host = listener.hostname;
      const record = records.find(r => r.host === host);
      const refs = listener.tls?.certificateRefs;
      const ref = refs?.[0];
      const observed = status.listeners?.filter(l => l.name === listener.name);
      if (!record || bindings.has(host) || listener.name !== listenerName(host, 'https') ||
          listener.port !== 443 || listener.protocol !== 'HTTPS' || listener.tls?.mode !== 'Terminate' ||
          refs?.length !== 1 || !ref || (ref.kind ?? 'Secret') !== 'Secret' || (ref.group ?? '') !== '' ||
          (ref.namespace ?? namespace) !== namespace || (ref.name !== record.secret && ref.name !== platform) ||
          observed?.length !== 1 || !Number.isSafeInteger(observed[0].attachedRoutes) || observed[0].attachedRoutes < 1 ||
          !current(observed[0], meta.generation, 'Accepted', 'ResolvedRefs', 'Programmed')) {
        throw new Error('Project TLS listener drift or unresolved certificate reference');
      }
      const name = gatewayObjectName('route', releaseName + '-ingress', host, 'https');
      const serving = routes.filter(r => r.metadata.name === name);
      if (serving.length !== 1 || !routeReady(serving[0], gateway, listener.name, releaseName, host, record.port)) {
        throw new Error('Project TLS route ownership, role or readiness mismatch');
      }
      // Additional independently managed path routes can share this listener.
      // Keep them untouched and reject changes during this deployment.
      identities.push([serving[0].metadata.uid, serving[0].metadata.generation, observed[0].attachedRoutes]);
      bindings.set(host, ref.name);
    }
  }

  for (const { host, secret, port } of projectGatewayRecords(options)) {
    const redirect = routes.find(r => r.metadata.name === gatewayObjectName('route', releaseName + '-ingress', host, 'http'));
    if (redirect) {
      if (!gateway || !routeReady(redirect, gateway, 'http-acme', releaseName, host, port)) {
        throw new Error('Project TLS redirect ownership or readiness mismatch');
      }
      identities.push([redirect.metadata.uid, redirect.metadata.generation]);
    }
    if (options.sharedPlayTLS && host === options.frontendCustomDomain) {
      const name = gatewayObjectName('route', releaseName + '-ingress', host, 'https');
      const shared = routes.filter(r => r.metadata.name === name);
      if (shared.length || serving) {
        if (!gateway || shared.length !== 1 || !routeReady(shared[0], gateway, 'https-play', releaseName, host, port)) {
          throw new Error('Project shared HTTPS route is not ready');
        }
        identities.push([shared[0].metadata.uid, shared[0].metadata.generation]);
      }
      continue;
    }
    if (gateways.some(g => g !== gateway && g.spec?.listeners?.some(l =>
        l.hostname === host || l.tls?.certificateRefs?.some(ref => ref.name === (bindings.get(host) ?? secret))))) {
      throw new Error('Conflicting project TLS Gateway or certificate reference');
    }
    if (bindings.has(host)) continue;
    // A clean install or a new independent custom hostname still uses normal
    // first issuance. Never expand a generated certificate already in use.
    if (serving || (gateway && secret === platform) ||
        routes.some(r => r.spec?.hostnames?.includes(host))) {
      throw new Error('Project TLS hostname change requires separate preparation');
    }
    bindings.set(host, secret);
  }
  return { bindings, identity: JSON.stringify([identities, [...bindings]]) };
}

export function assertServingRoutes(options: ProjectGatewayOptions, items: any[]): void {
  inspect(options, items, true);
}

export async function prepareProjectTls(options: ProjectGatewayOptions, read: Read, helm?: ReadHelm): Promise<TlsPlan> {
  const check = async () => {
    const { items } = await read(['gateways.gateway.networking.k8s.io,httproutes.gateway.networking.k8s.io']);
    const plan = inspect(options, items, false);
    const previous = await checkedRelease(options, items, plan.bindings, helm);
    return { ...plan, ...previous };
  };
  const plan = await check();
  return {
    bindings: plan.bindings, retired: plan.retired,
    async recheck(phase = 0) {
      const latest = await check();
      // Only the two-step Play bridge can advance our own revision.
      if (latest.identity !== plan.identity || latest.retired !== plan.retired || latest.revision !== plan.revision + phase ||
          (phase && (phase !== 1 || !options.sharedPlayTLS || !plan.revision))) {
        throw new Error('Project TLS changed before Helm upgrade');
      }
    },
  };
}

// The project lock rejects domain changes while the upload is processing.
// Verify the original publisher and exact per-role assignments at cutover.
export async function authorizeProjectRouting(db: Knex, projectId: number, creator: string, options: ProjectGatewayOptions) {
  const publisher = await db('projects as p')
    .join('project_admins as a', 'a.project_id', 'p.id')
    .where({ 'p.id': projectId, 'p.project_uuid': options.projectUuid, 'a.identity_key': creator })
    .whereNull('p.deletion_requested_at')
    .first('p.frontend_custom_domain', 'p.backend_custom_domain');
  if (!publisher || (publisher.frontend_custom_domain || null) !== (options.frontendCustomDomain || null) ||
      (publisher.backend_custom_domain || null) !== (options.backendCustomDomain || null)) {
    throw new Error('Project publisher or hostname changed before deployment');
  }
  for (const domain of [options.frontendCustomDomain, options.backendCustomDomain]) {
    if (domain && !await db('cars_domain_claims').where({ project_id: projectId, domain }).first('domain')) {
      throw new Error('Project domain claim changed before deployment');
    }
  }
}
