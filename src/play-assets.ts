import { gzipSync } from 'node:zlib';
import { FRONTEND_RUNTIME, restoreBundle, verifyStaticRelease, type StaticBundle } from './static-bundle';

const root = '/usr/share/nginx/html/';
const volumeName = 'static-previous-assets';
const releaseKey = 'cars.bsv.io/deployment-id';
const versionedAsset = /^assets\/[a-zA-Z0-9_.~-]+-[a-zA-Z0-9_-]{8,64}\.(?:js|css)$/;
type Mount = StaticBundle['mounts'][number];
export type AssetPhase = ReturnType<typeof phase>;

function paths(mounts: Mount[]) {
  return mounts.filter(m => m.name === 'static-frontend' && m.mountPath.startsWith(root))
    .sort((a, b) => Number(a.subPath.slice(1)) - Number(b.subPath.slice(1)))
    .map(m => m.mountPath.slice(root.length));
}

function files(bundle: StaticBundle) {
  return new Map(paths(bundle.mounts).map((p, i) => [p, bundle.configMap.binaryData['f' + i]]));
}

function phase(primary: StaticBundle, other?: StaticBundle, staging = false) {
  const active = files(primary);
  const extra = other?.mounts.filter(m => {
    const path = m.mountPath.slice(root.length);
    return m.mountPath.startsWith(root) && versionedAsset.test(path) && !active.has(path);
  }).map(m => ({ ...m, name: volumeName })) || [];
  const retained = extra.length ? other : undefined;
  return {
    primary, retained,
    mounts: [...primary.mounts, ...extra],
    volumes: [primary.volume, ...(retained ? [{ ...retained.volume, name: volumeName }] : [])],
    values: {
      playDeploymentId: primary.annotations[releaseKey],
      ...(staging ? { playAssetStaging: true } : retained ? {
        playAssetPrevious: { deployment: retained.annotations[releaseKey], paths: paths(retained.mounts) },
      } : {}),
    },
  };
}

// Supply both directions before the new document can enter the endpoint set.
// Keep at most one prior revision. Only the immutable, versioned asset paths
// cross generations. Never overlay a document, routing rule or server config.
export function planAssets(candidate: StaticBundle, prior?: StaticBundle, retained?: StaticBundle): AssetPhase[] {
  if (!prior) return [phase(candidate)];
  if (prior.digest === candidate.digest) return [phase(candidate, retained)];
  const oldFiles = files(prior);
  const newFiles = files(candidate);
  const all = new Set([...oldFiles.keys(), ...newFiles.keys()]);
  if (['nginx.conf', 'Dockerfile'].some(name => oldFiles.get(name) !== newFiles.get(name)) ||
      all.has('cars-static-routing.json') || [...all].some(path => path.includes('/') && !versionedAsset.test(path))) {
    return [phase(candidate)];
  }
  for (const name of all) {
    if (versionedAsset.test(name) && oldFiles.has(name) && newFiles.has(name) && oldFiles.get(name) !== newFiles.get(name)) {
      // The two byte strings cannot occupy the same URL. Preserve the normal
      // upload path instead of rejecting a valid, non-content-addressed app.
      return [phase(candidate)];
    }
  }
  const prepare = phase(prior, candidate, true);
  const activate = phase(candidate, prior);
  if (!prepare.retained && !activate.retained) return [phase(candidate)];
  // Helm stores both template bytes (base64) and the rendered manifests in the
  // gzipped release. Leave over 300 KiB for metadata, policies and other files.
  const raw = [prior, candidate].map(bundle => JSON.stringify(bundle.configMap));
  const data = [...raw.map(s => Buffer.from(s).toString('base64')), ...raw].join('\n');
  if (gzipSync(data, { level: 1 }).toString('base64').length > 700 * 1024) return [phase(candidate)];
  return prepare.retained ? [prepare, activate] : [activate];
}

type Read = (names: string[], optional?: boolean) => Promise<any>;

// Read only controller-owned objects of this release, in this project namespace.
// The caller serializes Play claims and rechecks the domain and publisher before
// every Helm invocation. A missing first release or a prior image takes one step.
export async function prepareAssets(candidate: StaticBundle, project: string, host: string,
    read: Read, values: () => Promise<any>, succeeded: (id: string) => Promise<boolean>) {
  const release = 'cars-project-' + project.slice(0, 24);
  const deployment = await read(['deployment/' + release + '-deployment'], true);
  const spec = deployment?.spec?.template?.spec;
  const previousName = spec?.volumes?.find(v => v.name === 'static-frontend')?.configMap?.name;
  if (!previousName) return planAssets(candidate);
  const previousId = deployment.metadata.annotations?.[releaseKey];
  const owned = obj => obj?.metadata?.annotations?.['meta.helm.sh/release-name'] === release &&
    obj.metadata.annotations['meta.helm.sh/release-namespace'] === 'cars-project-' + project;
  if (!owned(deployment) || !/^cars-static-[a-f0-9]{40}$/.test(previousName) || !/^[a-f0-9]{32}$/.test(previousId)) {
    throw new Error('Unverified Play deployment owner or identity');
  }
  const info = await values();
  // A rename or new publisher must never inherit bytes from the old origin.
  if (info.ingressCustomFrontend !== host || !(await succeeded(previousId))) return planAssets(candidate);
  if (info.playDeploymentId !== previousId || info.backendImage || info.frontendImage !== FRONTEND_RUNTIME ||
      info.frontendPort !== 8080) throw new Error('Unexpected active Play release');
  const previousMap = await read(['configmap/' + previousName]);
  if (!owned(previousMap)) throw new Error('Unverified Play ConfigMap owner');
  const frontend = spec.containers.find(c => c.name === 'frontend');
  const prior = restoreBundle(project, previousId, paths(frontend.volumeMounts), previousMap);
  verifyStaticRelease(prior, deployment, previousMap);
  // Idempotent retries must not evict the previous assets or trigger a rollout.
  const last = info.playAssetPrevious;
  if (candidate.digest !== prior.digest || !last) return planAssets(candidate, prior);
  const retainedName = spec.volumes.find(v => v.name === volumeName)?.configMap?.name;
  if (!/^cars-static-[a-f0-9]{40}$/.test(retainedName) || !/^[a-f0-9]{32}$/.test(last.deployment) ||
      !(await succeeded(last.deployment))) throw new Error('Unverified Play retention identity');
  const retainedMap = await read(['configmap/' + retainedName]);
  if (!owned(retainedMap)) throw new Error('Unverified retained ConfigMap owner');
  const retained = restoreBundle(project, last.deployment, last.paths, retainedMap);
  const phases = planAssets(candidate, prior, retained);
  verifyAssets(phase(prior, retained), [deployment, previousMap, retainedMap]);
  return phases;
}

function verifyMounts(expected: AssetPhase, spec: any) {
  const mounts = spec?.containers?.find(c => c.name === 'frontend')?.volumeMounts || [];
  return expected.volumes.every(v => spec?.volumes?.some(x => x.name === v.name &&
    x.configMap?.name === v.configMap.name && x.configMap.defaultMode === v.configMap.defaultMode &&
    !x.configMap.items && !x.configMap.optional)) &&
    expected.mounts.every(m => mounts.some(x => x.name === m.name && x.mountPath === m.mountPath &&
      x.subPath === m.subPath && x.readOnly === true)) &&
    mounts.filter(m => m.mountPath.startsWith(root)).length === paths(expected.primary.mounts).length +
      expected.mounts.filter(m => m.name === volumeName).length;
}

export function verifyAssets(expected: AssetPhase, items: any[]) {
  const deployment = items.find(i => i.kind === 'Deployment');
  const byName = (bundle: StaticBundle) =>
    items.find(i => i.kind === 'ConfigMap' && i.metadata.name === bundle.configMap.metadata.name);
  verifyStaticRelease(expected.primary, deployment, byName(expected.primary));
  if (!expected.retained) return;
  const extra = expected.retained;
  const actual = byName(extra);
  if (!verifyMounts(expected, deployment.spec.template.spec) || actual?.immutable !== true ||
      actual.metadata.annotations?.['cars.bsv.io/static-sha256'] !== extra.digest ||
      Object.keys(actual.binaryData || {}).length !== Object.keys(extra.configMap.binaryData).length ||
      !Object.entries(extra.configMap.binaryData).every(([key, data]) => actual.binaryData[key] === data)) {
    throw new Error('Retained Play content or mounts did not match');
  }
}

// Deployment.availableReplicas alone can include the old generation. Check
// every Ready Service endpoint by Pod UID against the actual dual mounts.
export function readyAssets(expected: AssetPhase, endpoints: any, pods: any[]) {
  const nodes = new Set<string>();
  for (const subset of endpoints.subsets || []) {
    for (const address of subset.addresses || []) {
      const pod = pods.find(p => p.metadata.uid && p.metadata.uid === address.targetRef?.uid);
      if (!pod || pod.metadata.deletionTimestamp || !pod.spec.nodeName ||
          !pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True') ||
          pod.spec.containers?.find(c => c.name === 'frontend')?.image !== FRONTEND_RUNTIME ||
          !verifyMounts(expected, pod.spec)) return false;
      nodes.add(pod.spec.nodeName);
    }
  }
  return nodes.size >= 2;
}
