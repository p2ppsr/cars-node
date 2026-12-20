import { createHash } from 'node:crypto';
import type { Knex } from 'knex';

const playLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.play\.bitgenius\.net$/;

export function reservedPlayDomain(host?: string | null): boolean {
  return typeof host === 'string' && /(?:^|\.)play\.bitgenius\.net\.?$/i.test(host.trim());
}

export function playHost(host?: string | null): boolean {
  return typeof host === 'string' && playLabel.test(host);
}

// This is the authenticated deployment creator, never an artifact-supplied key.
export function isPlayPublisher(identity: string): boolean {
  if (typeof identity !== 'string' || !/^0[23][a-f0-9]{64}$/.test(identity)) return false;
  return createHash('sha256').update(identity).digest('hex') === process.env.CARS_PLAY_PUBLISHER_SHA256;
}

export async function authorizePlay(db: Knex, project: {
  id: number; frontend_custom_domain?: string | null; backend_custom_domain?: string | null;
}, creator: string, frontend: boolean, backend: boolean): Promise<boolean> {
  const host = project.frontend_custom_domain;
  const reservedBackend = reservedPlayDomain(project.backend_custom_domain);
  if (!reservedPlayDomain(host) && !reservedBackend) return false;
  if (process.env.CARS_PLAY_SHARED_TLS !== 'true' || !playHost(host) || reservedBackend ||
      !frontend || backend || !isPlayPublisher(creator)) {
    throw new Error('Play requires an authorized frontend-only publication and a verified play domain');
  }
  // Domain assignment verifies DNS. At publication require its exact unique claim,
  // continued publisher membership and the current (non-deleting) project.
  const verified = await db('projects as p')
    .join('project_admins as a', 'a.project_id', 'p.id')
    .join('cars_domain_claims as c', 'c.project_id', 'p.id')
    .where({ 'p.id': project.id, 'p.frontend_custom_domain': host, 'a.identity_key': creator, 'c.domain': host })
    .whereNull('p.deletion_requested_at').first('p.id');
  if (!verified) throw new Error('Play publisher membership or domain claim changed');
  return true;
}

// The payment recovery hook historically rolls back to revision 1. Never
// restore a past play address after a rename, or use a superseded creator.
export async function recoveryRevision(db: Knex, project: any, read: (args: string[]) => Promise<any>) {
  const release = 'cars-project-' + project.project_uuid.slice(0, 24);
  // The generated values.yaml lives in the chart, not in --set overrides.
  const values = (revision: number) => read(['get', 'values', release, '--all', '--revision', String(revision)]);
  if (!reservedPlayDomain(project.frontend_custom_domain)) {
    const first = await values(1);
    if (reservedPlayDomain(first?.ingressCustomFrontend) || reservedPlayDomain(first?.ingressCustomBackend)) {
      throw new Error('Refusing to restore a previous play address');
    }
    return 1;
  }
  const history = await read(['history', release]);
  const successful = history.filter(r => ['deployed', 'superseded'].includes(r.status))
    .map(r => Number(r.revision)).filter(r => Number.isSafeInteger(r) && r > 0).sort((a, b) => b - a);
  for (const revision of successful) {
    const info = await values(revision);
    if (info?.playAssetStaging || info?.ingressCustomFrontend !== project.frontend_custom_domain || !info.frontendImage || info.backendImage ||
        !/^[a-f0-9]{32}$/.test(info.playDeploymentId)) continue;
    const deploy = await db('deploys').where({
      project_id: project.id, deployment_uuid: info.playDeploymentId, status: 'succeeded',
    }).first('creator_identity_key');
    if (deploy && await authorizePlay(db, project, deploy.creator_identity_key, true, false)) return revision;
  }
  throw new Error('No verified successful revision for the current play address');
}
