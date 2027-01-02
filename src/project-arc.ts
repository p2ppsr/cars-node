import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { isCallbackToken } from './advertisements/provider';
import { assertProjectId } from './namespace-lifecycle';
import { runCommand } from './process';

const secretName = 'cars-arc-callback';
const field = 'ARC_CALLBACK_TOKEN';
const ownerLabel = 'cars.babbage.systems/project-id';

// An explicit floating override may resolve to an Overlay Express requiring callbacks.
export function requiresProjectCallback(dependencies: Record<string, string>): boolean {
  const version = dependencies['@bsv/overlay-express'];
  return !!version && !/^[~=v]?2\.[0-6]\.\d+$/.test(version.trim());
}

export const projectCallbackEnv = `        - name: ${field}
          valueFrom:
            secretKeyRef:
              name: ${secretName}
              key: ${field}
`;

// A backend credential outlives any one Helm revision. Keep its value off the
// command line, out of release records, and out of stdout and error messages.
export async function ensureProjectCallback(
  db: Knex, project: { id: number; project_uuid: string }, execute = runCommand,
): Promise<void> {
  const id = project.project_uuid;
  assertProjectId(id);
  const namespace = 'cars-project-' + id;
  const projectKey = { project_id: project.id };
  const prior = await db('cars_project_arc_callbacks').where(projectKey).first('digest');
  const read = async (): Promise<string | undefined> => {
    try {
      const text = await execute('kubectl',
        ['get', 'secret', secretName, '-n', namespace, '--ignore-not-found', '-o', 'json'],
        { timeoutMs: 8000, maxOutputBytes: 32768 });
      if (!text.trim()) return undefined;
      const secret = JSON.parse(text);
      const meta = secret.metadata;
      const encoded = secret.data[field];
      const token = Buffer.from(encoded, 'base64').toString('utf8');
      if (secret.kind !== 'Secret' || secret.apiVersion !== 'v1' || secret.type !== 'Opaque' ||
          secret.immutable !== true || meta.name !== secretName || meta.namespace !== namespace ||
          meta.deletionTimestamp || meta.ownerReferences?.length || meta.labels?.[ownerLabel] !== id ||
          Object.keys(secret.data).length !== 1 || !isCallbackToken(token) ||
          Buffer.from(token).toString('base64') !== encoded) throw new Error();
      return createHash('sha256').update(token).digest('hex');
    } catch {
      throw new Error('Unable to verify the project ARC callback Secret');
    }
  };
  let digest = await read();
  if (prior) {
    if (digest !== prior.digest) throw new Error('Project ARC callback changed or missing. Restore its original Secret.');
    return;
  }
  if (!digest) {
    const token = randomBytes(32).toString('base64url');
    const input = JSON.stringify({
      apiVersion: 'v1', kind: 'Secret', type: 'Opaque', immutable: true,
      metadata: { name: secretName, namespace, labels: { [ownerLabel]: id } },
      data: { [field]: Buffer.from(token).toString('base64') },
    });
    // A timeout can happen after persistence. Only readback establishes success.
    try {
      await execute('kubectl', ['create', '-f', '-', '-n', namespace, '-o', 'name'], { input, timeoutMs: 8000 });
    } catch { /* Do not include potentially sensitive kubectl diagnostics. */ }
    digest = await read();
    if (!digest || digest !== createHash('sha256').update(token).digest('hex')) {
      throw new Error('Project ARC callback Secret was not created as expected');
    }
  }
  // Deploys are serialized per project. A retry after interrupted provisioning
  // can bind the already verified immutable Secret without issuing a new one.
  await db('cars_project_arc_callbacks').insert({ ...projectKey, digest }).onConflict('project_id').ignore();
  const bound = await db('cars_project_arc_callbacks').where(projectKey).first('digest');
  if (bound?.digest !== digest) throw new Error('Project ARC callback binding changed');
}
