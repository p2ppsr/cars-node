import { execFile, execFileSync } from 'child_process';
import { promisify } from 'node:util';
import type { Knex } from 'knex';
import { recoveryRevision } from '../play-publisher';
import logger from '../logger';

// Disable public routing by removing both legacy and Gateway API resources.
export async function disableIngress(projectUUID: string) {
    if (!/^[a-f0-9]{32}$/.test(projectUUID)) throw new Error('Invalid project id');
    const namespace = `cars-project-${projectUUID}`;
    const helmReleaseName = `cars-project-${projectUUID.substr(0, 24)}`;
    const gatewayResources = 'gateway.gateway.networking.k8s.io,httproute.gateway.networking.k8s.io,backendtrafficpolicy.gateway.envoyproxy.io';
    try {
        execFileSync('kubectl', ['delete', 'ingress', '-n', namespace, `${helmReleaseName}-ingress`, '--ignore-not-found=true']);
        execFileSync('kubectl', [
            'delete',
            gatewayResources,
            '-n', namespace,
            '-l', `app=${helmReleaseName}`,
            '--ignore-not-found=true'
        ]);
        // During the migration, network-ops owns the same deterministic route
        // objects until a project is next deployed and Helm adopts them.
        execFileSync('kubectl', [
            'delete',
            gatewayResources,
            '-n', namespace,
            '-l', `network-ops.babbage.systems/source-ingress=${helmReleaseName}-ingress`,
            '--ignore-not-found=true'
        ]);
        logger.info({ project_uuid: projectUUID }, 'Public Gateway routes disabled (deleted).');
    } catch (e) {
        logger.error({ project_uuid: projectUUID, error: (e as Error).message }, 'Failed to disable ingress');
    }
}

// Enable ingress by re-running helm upgrade, which will recreate the ingress.
export async function enableIngress(db: Knex, projectUUID: string): Promise<boolean> {
    if (!/^[a-f0-9]{32}$/.test(projectUUID)) throw new Error('Invalid project id');
    const namespace = `cars-project-${projectUUID}`;
    const helmReleaseName = `cars-project-${projectUUID.substr(0, 24)}`;

    try {
        await db.transaction(async trx => {
            // Serialize recovery with domain assignment and deployment claim.
            const project = await trx('projects').where({ project_uuid: projectUUID }).forUpdate().first();
            if (!project || project.deletion_requested_at) throw new Error('Project unavailable for recovery');
            if (await trx('deploys').where({ project_id: project.id })
                .whereIn('status', ['uploading', 'processing']).first('id')) {
                throw new Error('Deployment in progress during recovery');
            }
            const exec = promisify(execFile);
            const revision = await recoveryRevision(trx, project, async args => {
                const { stdout } = await exec('helm', [...args, '-n', namespace, '-o', 'json'], { timeout: 10000 });
                return JSON.parse(stdout);
            });
            await exec('helm', ['rollback', helmReleaseName, String(revision), '-n', namespace]);
        });
        logger.info({ project_uuid: projectUUID }, 'Public Gateway routes enabled (rollback performed).');
        return true;
    } catch (e) {
        logger.error({ project_uuid: projectUUID, code: (e as any).code }, 'Failed to enable public Gateway routes. Re-run deployment.');
    }
    return false;
}
