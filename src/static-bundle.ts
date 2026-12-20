import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Exactly the base used by the ordinary static frontend image build.
export const FRONTEND_RUNTIME = 'docker.io/nginx/nginx-unprivileged:1.31.9-alpine@sha256:60214a103e6f38e953ff957f34b1f2e97a9db801ab2df3821da955d0fe6cadd6';
const maxFiles = 40;
const maxBytes = 256 * 1024; // allow for the chart + rendered release in the Helm Secret
const volumeName = 'static-frontend';
const digestKey = 'cars.bsv.io/static-sha256';
const releaseKey = 'cars.bsv.io/deployment-id';
const destination = '/usr/share/nginx/html/';

// Only called after normal bounded extraction, config validation and generation
// of the same NGINX and Dockerfile inputs. Never approximate COPY ignore rules.
export function staticBundle(directory: string, project: string, deployment: string) {
  if (![project, deployment].every(value => /^[0-9a-f]{32}$/.test(value))) {
    throw new Error('Invalid static release identity');
  }
  const entries: [string, string][] = [];
  let bytes = 0;
  const visit = (prefix = '', depth = 0): boolean => {
    const names = readdirSync(join(directory, prefix)).sort();
    if (!names.length || names.length > maxFiles || depth > 6) return false;
    for (const name of names) {
      const relative = prefix + name;
      if (entries.length >= maxFiles || relative.length > 220 || !/^[a-zA-Z0-9_.@~-]+$/.test(name)
          || name.startsWith('..') || /(?:^|\.)(?:dockerignore|containerignore)$/i.test(name)) return false;
      const file = join(directory, relative);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (stat.isDirectory()) {
          if ((stat.mode & 0o7777) !== 0o755 || !visit(relative + '/', depth + 1)) return false;
          continue;
        }
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected static file type');
        if ((stat.mode & 0o7777) !== 0o644 || stat.size > maxBytes - bytes) return false;
        const data = readFileSync(fd);
        if (data.length !== stat.size) throw new Error('Static input changed');
        bytes += data.length;
        entries.push([relative, data.toString('base64')]);
      } finally {
        closeSync(fd);
      }
    }
    return true;
  };
  if (!visit() || !['index.html', 'Dockerfile', 'nginx.conf'].every(
    required => entries.some(([name, data]) => name === required && data.length > 0))) return;
  return assemble(project, deployment, entries, bytes);
}

function assemble(project: string, deployment: string, entries: [string, string][], bytes: number) {

  // File names never become ConfigMap keys. Per-file mounts preserve NGINX's
  // stock files and keep Kubernetes projection symlinks out of the web root.
  const digest = createHash('sha256')
    .update(JSON.stringify(['cars.static.v1', project, FRONTEND_RUNTIME, entries])).digest('hex');
  const name = 'cars-static-' + digest.slice(0, 40);
  const mounts: { name: string; mountPath: string; subPath: string; readOnly: true }[] = [];
  const binaryData: Record<string, string> = {};
  entries.forEach(([path, data], i) => {
    const subPath = 'f' + i;
    binaryData[subPath] = data;
    mounts.push({ name: volumeName, mountPath: destination + path, subPath, readOnly: true });
    if (path === 'nginx.conf') {
      mounts.push({ name: volumeName, mountPath: '/etc/nginx/conf.d/default.conf', subPath, readOnly: true });
    }
  });
  const podAnnotations = { [digestKey]: digest };
  return {
    digest, bytes, mounts, podAnnotations,
    annotations: { ...podAnnotations, [releaseKey]: deployment },
    volume: { name: volumeName, configMap: { name, defaultMode: 0o644 } },
    configMap: {
      apiVersion: 'v1', kind: 'ConfigMap', immutable: true,
      metadata: {
        name, annotations: podAnnotations,
        labels: { app: 'cars-project-' + project.slice(0, 24), 'created-by': 'cars' },
      },
      binaryData,
    },
  };
}

export type StaticBundle = ReturnType<typeof staticBundle>;

// Recompute the project-bound digest. Never copy a previously recorded mount,
// volume or path into a new chart on the strength of its annotation alone.
export function restoreBundle(project: string, deployment: string, paths: string[], configMap: any): StaticBundle {
  const invalid = () => { throw new Error('Unverified prior static release'); };
  if (![project, deployment].every(value => /^[0-9a-f]{32}$/.test(value)) ||
      !Array.isArray(paths) || paths.length > maxFiles || new Set(paths).size !== paths.length ||
      !['index.html', 'Dockerfile', 'nginx.conf'].every(name => paths.includes(name)) ||
      configMap?.immutable !== true || Object.keys(configMap.binaryData ?? {}).length !== paths.length) invalid();
  let bytes = 0;
  const entries = paths.map((path, index): [string, string] => {
    if (typeof path !== 'string' || path.length > 220 || path.split('/').length > 7 ||
        path.split('/').some(part => !/^[a-zA-Z0-9_.@~-]+$/.test(part) || part === '.' ||
          part.startsWith('..') || /(?:^|\.)(?:dockerignore|containerignore)$/i.test(part))) invalid();
    const data = configMap.binaryData['f' + index];
    if (typeof data !== 'string' || Buffer.from(data, 'base64').toString('base64') !== data) invalid();
    bytes += Buffer.byteLength(data, 'base64');
    return [path, data];
  });
  if (bytes > maxBytes) invalid();
  const restored = assemble(project, deployment, entries, bytes);
  if (configMap.metadata?.name !== restored.configMap.metadata.name ||
      configMap.metadata.annotations?.[digestKey] !== restored.digest) invalid();
  return restored;
}

// Verify the actual pair. kubectl rollout status alone can follow a newer
// revision if a second upload overtakes this one.
export function verifyStaticRelease(expected: StaticBundle, deployment: any, configMap: any) {
  const template = deployment?.spec?.template;
  const frontend = template?.spec?.containers?.find(c => c.name === 'frontend');
  const volume = template?.spec?.volumes?.find(v => v.name === volumeName);
  const content = expected.configMap.binaryData;
  const deployed = configMap?.binaryData || {};
  if (deployment?.metadata?.annotations?.[releaseKey] !== expected.annotations[releaseKey]
      || template?.metadata?.annotations?.[digestKey] !== expected.digest
      || frontend?.image !== FRONTEND_RUNTIME
      || volume?.configMap?.name !== expected.configMap.metadata.name
      || volume.configMap.defaultMode !== 0o644 || volume.configMap.items
      || !expected.mounts.every(m => frontend.volumeMounts?.some(v =>
        v.name === m.name && v.mountPath === m.mountPath && v.subPath === m.subPath && v.readOnly === true))
      || configMap?.metadata?.name !== expected.configMap.metadata.name || configMap.immutable !== true
      || configMap.metadata.annotations?.[digestKey] !== expected.digest
      || Object.keys(deployed).length !== Object.keys(content).length
      || !Object.entries(content).every(([key, data]) => deployed[key] === data)) {
    throw new Error('Static release content or revision did not match');
  }
}
