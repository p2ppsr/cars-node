import { fundingExempt, getPolicy, nodeRates, sponsorAllowed, sponsorNewProject } from '../billing-policy';
import { Router, Request, Response } from 'express';
import { isPlayPublisher, playHost, reservedPlayDomain } from '../play-publisher';
import crypto from 'crypto';
import logger from '../logger';
import type { Knex } from 'knex';
import { Utils, WalletInterface } from '@bsv/sdk';
import { execFileSync } from 'child_process';
import dns from 'dns/promises';
import { sendAdminNotificationEmail, sendWelcomeEmail, sendDomainChangeEmail } from '../utils/email';
import { enableIngress } from '../utils/ingress';
import axios from 'axios';
import { collectProjectHealth } from '../health';
import { getProjectDbMode, getSharedDbConfig } from '../shared-db';
import { normalizeProjectNetwork } from '../network';
import {
    deleteProjectNamespace,
    ensureProjectNamespace,
    logLifecycleFailure,
} from '../namespace-lifecycle';

import { requestProjectDeletion, completeProjectDeletion, ProjectDeletionConflict } from '../project-deletion';
import { advisoryDb } from '../advisory-db';

const router = Router();

const VALID_LOG_PERIODS = ['5m', '15m', '30m', '1h', '2h', '6h', '12h', '1d', '2d', '7d'] as const;
const VALID_LOG_LEVELS = ['all', 'error', 'warn', 'info'] as const;
const MAX_TAIL_LINES = 10000;
const configuredPaymentChunk = Number.parseInt(process.env.CARS_MAX_PAYMENT_CHUNK_SATS || '10000', 10);
if (!Number.isSafeInteger(configuredPaymentChunk) || configuredPaymentChunk < 1 || configuredPaymentChunk > 100_000_000) {
    throw new Error('CARS_MAX_PAYMENT_CHUNK_SATS must be an integer between 1 and 100000000');
}
const MAX_PAYMENT_CHUNK_SATS = configuredPaymentChunk;

type LogPeriod = typeof VALID_LOG_PERIODS[number];
type LogLevel = typeof VALID_LOG_LEVELS[number];

function isValidLogPeriod(period: string): period is LogPeriod {
    return VALID_LOG_PERIODS.includes(period as LogPeriod);
}

function isValidLogLevel(level: string): level is LogLevel {
    return VALID_LOG_LEVELS.includes(level as LogLevel);
}

function sanitizeTailValue(tail: number): number {
    return Math.min(Math.max(1, Math.floor(tail)), MAX_TAIL_LINES);
}

function ok(res: Response, payload: Record<string, any> = {}, message = 'OK', status = 200) {
    return res.status(status).json({
        message,
        ...payload,
        data: payload
    });
}

function validateTopUpAmount(amount: unknown) {
    const parsed = Number(amount);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { valid: false, amount: 0, error: 'Invalid amount. Must be a positive integer number of satoshis.' };
    }
    if (parsed > MAX_PAYMENT_CHUNK_SATS) {
        return {
            valid: false,
            amount: parsed,
            error: `Amount exceeds max top-up chunk of ${MAX_PAYMENT_CHUNK_SATS} satoshis. Split the top-up into smaller chunks.`
        };
    }
    return { valid: true, amount: parsed };
}

/**
 * Middleware to ensure user is registered
 */
async function requireRegisteredUser(req: Request, res: Response, next: Function) {
    const { db }: { db: Knex } = req as any;
    const identityKey = (req as any).auth.identityKey;
    const user = await db('users').where({ identity_key: identityKey }).first();
    if (!user) {
        logger.warn({ identityKey }, 'User not registered');
        return res.status(401).json({ error: 'User not registered' });
    }
    (req as any).user = user;
    next();
}

/**
 * Check project existence
 */
async function requireProject(req: Request, res: Response, next: Function) {
    const { db }: { db: Knex } = req as any;
    const { projectId } = req.params;
    const project = await db('projects').where({ project_uuid: projectId }).first();
    if (!project) {
        logger.warn({ projectId }, 'Project not found');
        return res.status(404).json({ error: 'Project not found' });
    }
    (req as any).project = project;
    next();
}

/**
 * Check if user is project admin
 */
async function requireProjectAdmin(req: Request, res: Response, next: Function) {
    const { db }: { db: Knex } = req as any;
    const identityKey = (req as any).auth.identityKey;
    const project = (req as any).project;

    const admin = await db('project_admins').where({ project_id: project.id, identity_key: identityKey }).first();
    if (!admin) {
        logger.warn({ identityKey, projectId: project.project_uuid }, 'User is not admin of project');
        return res.status(403).json({ error: 'User not admin' });
    }
    if (project.deletion_requested_at && !req.path.endsWith('/delete')) {
        return res.status(409).json({ error: 'Project deletion is in progress', code: 'CARS_PROJECT_DELETING' });
    }
    next();
}

async function requireDeployment(req: Request, res: Response, next: Function) {
    const { db }: { db: Knex } = req as any;
    const { deploymentId, projectId } = req.params;
    const deploy = await db('deploys').where({ deployment_uuid: deploymentId }).first();
    if (!deploy) {
        return res.status(404).json({ error: 'Deploy not found' });
    }
    const project = await db('projects').where({ id: deploy.project_id }).first();
    if (!project || project.project_uuid !== projectId) {
        return res.status(404).json({ error: 'Project not found for the given deployment' });
    }
    (req as any).deploy = deploy;
    (req as any).project = project;
    next();
}

async function requireProjectAdminForDeploy(req: Request, res: Response, next: Function) {
    const { db }: { db: Knex } = req as any;
    const identityKey = (req as any).auth.identityKey;
    const deploy = (req as any).deploy;

    const admin = await db('project_admins').where({ project_id: deploy.project_id, identity_key: identityKey }).first();
    if (!admin) {
        return res.status(403).json({ error: 'Not admin of project' });
    }
    next();
}

/**
 * Create a new project
 * @body { name: string, network?: 'mainnet'|'testnet'|'teratestnet'|'ttn' }
 */
router.post('/create', requireRegisteredUser, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const identityKey = (req as any).auth.identityKey;
    let { name, network, billingProfile } = req.body;
    if (billingProfile !== undefined && billingProfile !== 'bitgenius-create') {
        return res.status(400).json({ error: 'Unsupported billing profile' });
    }
    if (billingProfile && !await sponsorAllowed(db, identityKey)) {
        return res.status(403).json({ error: 'Billing profile requires operator authorization' });
    }
    if (name != null && (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 120 || /[\x00-\x1f\x7f]/.test(name))) {
        return res.status(400).json({ error: 'Project name must be 1-120 printable characters' });
    }
    name = typeof name === 'string' ? name.trim() : 'Unnamed Project';
    try {
        network = normalizeProjectNetwork(network);
    } catch (error: any) {
        return res.status(400).json({ error: error.message });
    }
    if (network === 'teratestnet' && !(req as any).ttnWallet) {
        return res.status(503).json({
            error: 'TerraTestNet projects are disabled because TTN_PRIVATE_KEY is not configured'
        });
    }
    const projectId = crypto.randomBytes(16).toString('hex');

    try {
        await ensureProjectNamespace(projectId);
        logger.info({ projectId }, 'Project namespace and runtime RBAC ensured');
    } catch (error: any) {
        logLifecycleFailure(error, { projectId, requestId: (req as any).requestId });
        return res.status(503).json({
            error: 'CARS cannot provision a project namespace right now',
            code: 'CARS_NAMESPACE_LIFECYCLE_UNAVAILABLE',
            requestId: (req as any).requestId,
        });
    }

    // Generate a random admin bearer token for OverlayExpress
    const adminBearerToken = crypto.randomBytes(32).toString('hex');

    // Provide some default advanced config
    const defaultEngineConfig = {
        syncConfiguration: {},
        logTime: false,
        logPrefix: '[CARS OVERLAY ENGINE] ',
        throwOnBroadcastFailure: false,
        suppressDefaultSyncAdvertisements: true
    };

    try {
        await db.transaction(async trx => {
            const inserted = await trx('projects').insert({
                project_uuid: projectId,
                name,
                balance: 0,
                network,
                private_key: null,
                engine_config: JSON.stringify(defaultEngineConfig),
                admin_bearer_token: adminBearerToken
            }, ['id']).returning('id');
            const first = inserted[0] as any;
            const projectDbId = typeof first === 'object' ? first.id : first;
            if (projectDbId == null) throw new Error('Project insert did not return an id');

            if (billingProfile) await sponsorNewProject(trx, projectDbId, projectId, identityKey);
            await trx('project_admins').insert({
                project_id: projectDbId,
                identity_key: identityKey
            });
            await trx('logs').insert({
                project_id: projectDbId,
                message: 'Project created'
            });
        });
    } catch (error: any) {
        let compensationFailed = false;
        try {
            await deleteProjectNamespace(projectId);
        } catch (compensationError: any) {
            compensationFailed = true;
            logLifecycleFailure(compensationError, {
                projectId,
                requestId: (req as any).requestId,
                alert: 'cars.project_create.compensation_failed',
                splitBrain: true,
            });
        }
        logger.error({
            projectId,
            requestId: (req as any).requestId,
            error: error.message,
            compensationFailed,
            alert: 'cars.project_create.failed',
        }, 'Project database creation failed');
        return res.status(503).json({
            error: 'CARS could not complete project creation',
            code: compensationFailed ? 'CARS_PROJECT_CREATE_RECONCILIATION_REQUIRED' : 'CARS_PROJECT_CREATE_FAILED',
            requestId: (req as any).requestId,
        });
    }

    logger.info({ projectId, name, network }, 'Project created');
    return ok(res, { projectId, billingDisabled: Boolean(billingProfile) }, 'Project created');
});

/**
 * Quote current balance top-up constraints. Clients should split larger fills
 * into chunks no larger than maxAmount so Authrite/payment headers stay small.
 */
router.post('/:projectId/pay/quote', requireRegisteredUser, requireProject, requireProjectAdmin, async (_req: Request, res: Response) => {
    return ok(res, {
        minAmount: 1,
        maxAmount: MAX_PAYMENT_CHUNK_SATS,
        currency: 'satoshis'
    }, 'Top-up quote');
});

/**
 * Pay (add funds) to a project
 * @body { amount: number } - Amount in satoshis to add
 */
router.post('/:projectId/pay', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const { amount } = req.body;
    const validation = validateTopUpAmount(amount);

    if (!validation.valid) {
        return res.status(400).json({
            error: validation.error,
            maxAmount: MAX_PAYMENT_CHUNK_SATS,
            data: { maxAmount: MAX_PAYMENT_CHUNK_SATS }
        });
    }

    const payment = (req as any).payment;
    if (payment?.accepted !== true || !Number.isSafeInteger(payment.satoshisPaid) || payment.satoshisPaid < validation.amount) {
        return res.status(402).json({ error: 'Matching top-up payment required' });
    }

    let oldBalance = 0;
    let newBalance = 0;
    await db.transaction(async trx => {
        const lockedProject = await trx('projects').where({ id: project.id }).forUpdate().first();
        if (!lockedProject) throw new Error('Project disappeared while applying payment');
        oldBalance = Number(lockedProject.balance);
        newBalance = oldBalance + validation.amount;
        if (!Number.isSafeInteger(oldBalance) || !Number.isSafeInteger(newBalance)) {
            throw new Error('Project balance is outside the supported integer range');
        }
        await trx('projects').where({ id: project.id }).update({ balance: newBalance });
        await trx('project_accounting').insert({
            project_id: project.id,
            type: 'credit',
            amount_sats: validation.amount,
            balance_after: newBalance,
            metadata: JSON.stringify({ reason: 'Admin payment' })
        });
        await trx('logs').insert({
            project_id: project.id,
            message: `Balance increased by ${validation.amount}. New balance: ${newBalance}`
        });
    });

    // If balance was negative and now is >=0, re-enable ingress
    if (oldBalance < 0 && newBalance >= 0) {
        const enabled = await enableIngress(db, project.project_uuid);
        if (enabled) { // TODO: This process could be handled better, when re-enabling after delinquency
            await db('logs').insert({
                project_id: project.id,
                message: `Ingress re-enabled after payment. Balance: ${newBalance}`
            });
        } else {
            await db('logs').insert({
                project_id: project.id,
                message: `Unable to re-enable ingress after payment, project needs to be redeployed.`
            });
        }
    }

    return ok(res, {
        amount: validation.amount,
        balance: newBalance,
        projectId: project.project_uuid
    }, `Paid ${validation.amount} sats. New balance: ${newBalance}`);
});

/**
 * List projects where user is admin.
 * Returns project name, network, id, balance, created_at.
 */
router.post('/list', requireRegisteredUser, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const identityKey = (req as any).auth.identityKey;

    const projects = await db('projects')
        .join('project_admins', 'projects.id', 'project_admins.project_id')
        .where('project_admins.identity_key', identityKey)
        .select('projects.project_uuid as id', 'projects.name', 'projects.network', 'projects.balance', 'projects.created_at');

    res.json({ projects });
});

/**
 * Helper to resolve a user by identityKey or email
 */
async function resolveUser(db: Knex, identityOrEmail: string) {
    if (typeof identityOrEmail !== 'string' || identityOrEmail.length > 254) return undefined;
    let user = await db('users').where({ identity_key: identityOrEmail }).first();
    if (!user && identityOrEmail.includes('@')) {
        const matches = await db('users').where({ email: identityOrEmail.trim().toLowerCase() }).limit(2);
        if (matches.length === 1 && matches[0].email !== 'placeholder@domain.com') user = matches[0];
    }
    return user;
}

/**
 * Add Admin to a project
 * @body { identityKeyOrEmail: string }
 */
router.post('/:projectId/addAdmin', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const user = (req as any).user; // Originating user
    const { identityKeyOrEmail } = req.body;

    const targetUser = await resolveUser(db, identityKeyOrEmail);
    if (!targetUser) {
        return res.status(400).json({ error: 'Target user not registered' });
    }

    const existing = await db('project_admins').where({ project_id: project.id, identity_key: targetUser.identity_key }).first();
    if (!existing) {
        await db('project_admins').insert({ project_id: project.id, identity_key: targetUser.identity_key });
        await db('logs').insert({
            project_id: project.id,
            message: `Admin added: ${targetUser.identity_key}`
        });

        // Notify all admins
        const admins = await db('project_admins')
            .join('users', 'users.identity_key', 'project_admins.identity_key')
            .where({ 'project_admins.project_id': project.id })
            .select('users.email', 'users.identity_key');

        const emails = admins.map((a: any) => a.email);
        const subject = `Admin Added to Project: ${project.name}`;
        const body = `Hello,

User ${targetUser.identity_key} (${targetUser.email}) has been added as an admin to project "${project.name}" (ID: ${project.project_uuid}).

Originated by: ${user.identity_key} (${user.email})

Regards,
CARS System`;

        await sendAdminNotificationEmail(emails, project, body, subject);

        // Send welcome email to the newly added admin
        const welcomeSubject = `You have been added as an admin to: ${project.name}`;
        const welcomeBody = `Hello,

You have been added as an admin to project "${project.name}" (ID: ${project.project_uuid}).

Originated by: ${user.identity_key} (${user.email})

Regards,
CARS System`;

        await sendWelcomeEmail(targetUser.email, project, welcomeBody, welcomeSubject);

        return res.json({ message: 'Admin added' });
    } else {
        return res.json({ message: 'User is already an admin' });
    }
});

/**
 * Remove Admin from a project
 * @body { identityKeyOrEmail: string }
 */
router.post('/:projectId/removeAdmin', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const user = (req as any).user; // Originator
    const { identityKeyOrEmail } = req.body;

    const targetUser = await resolveUser(db, identityKeyOrEmail);
    if (!targetUser) {
        return res.status(400).json({ error: 'Target user not registered' });
    }

    const admins = await db('project_admins').where({ project_id: project.id });
    if (admins.length === 1 && admins[0].identity_key === targetUser.identity_key) {
        return res.status(400).json({ error: 'Cannot remove last admin' });
    }

    const existing = admins.find(a => a.identity_key === targetUser.identity_key);
    if (!existing) {
        return res.status(400).json({ error: 'User not an admin' });
    }

    await db('project_admins').where({ project_id: project.id, identity_key: targetUser.identity_key }).del();
    await db('logs').insert({
        project_id: project.id,
        message: `Admin removed: ${targetUser.identity_key}`
    });


    // Notify admins
    const adminList = await db('project_admins')
        .join('users', 'users.identity_key', 'project_admins.identity_key')
        .where({ 'project_admins.project_id': project.id })
        .select('users.email');

    const emails = adminList.map((a: any) => a.email);
    const subject = `Admin Removed from Project: ${project.name}`;
    const body = `Hello,

User ${targetUser.identity_key} (${targetUser.email}) has been removed as an admin from project "${project.name}" (ID: ${project.project_uuid}).

Originated by: ${user.identity_key} (${user.email})

Regards,
CARS System`;

    await sendAdminNotificationEmail(emails, project, body, subject);

    res.json({ message: 'Admin removed' });
});

/**
 * List admins for a project
 * Returns admin identity_key, email, added_at
 */
router.post('/:projectId/admins/list', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;

    const admins = await db('project_admins')
        .join('users', 'users.identity_key', 'project_admins.identity_key')
        .where({ project_id: project.id })
        .select('project_admins.identity_key', 'users.email', 'project_admins.added_at');

    res.json({ admins });
});

/**
 * List deployments for a project
 * Returns deployment_uuid and creation time
 */
router.post('/:projectId/deploys/list', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;

    const deploys = await db('deploys').where({ project_id: project.id }).select(
        'deployment_uuid',
        'status',
        'error_message',
        'created_at',
        'accepted_at',
        'completed_at',
    );
    res.json({ deploys });
});

/**
 * Create a new deploy for a project
 * @returns { deploymentId, url } - URL for uploading release files.
 */
router.post('/:projectId/deploy', requireRegisteredUser, async (req: Request, res: Response) => {
    const { db, mainnetWallet: wallet }: { db: Knex, mainnetWallet: WalletInterface } = req as any;
    const { projectId } = req.params;
    const identityKey = (req as any).auth.identityKey;

    const project = await db('projects').where({ project_uuid: projectId }).first();
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const admin = await db('project_admins').where({ project_id: project.id, identity_key: identityKey }).first();
    if (!admin) return res.status(403).json({ error: 'Not admin of project' });

    const deploymentId = crypto.randomBytes(16).toString('hex');

    const [depId] = await db('deploys').insert({
        deployment_uuid: deploymentId,
        project_id: project.id,
        creator_identity_key: identityKey,
        status: 'pending',
    }, ['id']).returning('id');

    await db('logs').insert({
        project_id: project.id,
        deploy_id: depId,
        message: 'Deployment started'
    });

    const { signature } = await wallet.createSignature({
        data: Utils.toArray(deploymentId, 'hex'),
        protocolID: [2, 'url signing'],
        keyID: deploymentId,
        counterparty: 'self'
    });

    const uploadUrl = `${process.env.CARS_NODE_SERVER_BASEURL || 'http://localhost:7777'}/api/v1/upload/${deploymentId}/${Utils.toHex(signature)}`;
    res.json({
        url: uploadUrl,
        deploymentId,
        message: 'Deployment created',
        data: {
            url: uploadUrl,
            deploymentId
        }
    });
});

/**
 * Set Web UI Config for a project
 * @body { config: object }
 */
router.post('/:projectId/webui/config', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const { config } = req.body;

    if (!config || typeof config !== 'object') {
        return res.status(400).json({ error: 'Invalid config - must be an object' });
    }

    try {
        const serialized = JSON.stringify(config);
        if (Buffer.byteLength(serialized) > 64 * 1024) {
            return res.status(413).json({ error: 'Web UI config exceeds 64 KiB' });
        }
        await db('projects')
            .where({ id: project.id })
            .update({ web_ui_config: serialized });

        await db('logs').insert({
            project_id: project.id,
            message: 'Web UI config updated'
        });

        res.json({ message: 'Web UI config updated' });
    } catch (error) {
        return res.status(400).json({ error: 'Invalid config - must be JSON serializable' });
    }
});

/**
 * Get project info
 * Returns billing info, SSL, custom domains, web UI config, etc.
 * The optional publication view returns only identity, network, balance
 * and custom domains plus the current authorized billing policy.
 */
router.post('/:projectId/info', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;

    try {
        const { db }: { db: Knex } = req as any;
        const [billing, defaults] = await Promise.all([getPolicy(db, project.id), nodeRates(db)]);
        const rates = { ...defaults, ...billing.rateOverrides };
        const billingInfo = {
            fundingExempt: fundingExempt(billing, rates),
            balance: Number(project.balance),
            disabled: billing.disabled,
            serviceCreditSats: billing.serviceCreditSats,
            discountBps: billing.discountBps,
        };

        const customDomains = {
            frontend: project.frontend_custom_domain || null,
            backend: project.backend_custom_domain || null
        };

        // A publication needs fresh authorization, billing and address data.
        // This narrow view makes no assertion about deployment health.
        if (req.body?.view === 'publication') {
            return res.json({
                id: project.project_uuid,
                network: project.network,
                billing: billingInfo,
                customDomains,
            });
        }

        const health = await collectProjectHealth(project.project_uuid, {
            includeRemoteBackendHealth: false,
            frontendCustomDomain: project.frontend_custom_domain,
            backendCustomDomain: project.backend_custom_domain,
        });
        const status = {
            online: health.online,
            lastChecked: new Date(health.checkedAt),
            domains: {
                frontend: health.hosts.frontend || undefined,
                backend: health.hosts.backend || undefined,
                ssl: Boolean(health.hosts.frontend || health.hosts.backend)
            },
            deploymentId: health.deploymentId
        };

        const webUIConfig = project.web_ui_config ? JSON.parse(project.web_ui_config) : null;

        res.json({
            id: project.project_uuid,
            name: project.name,
            network: project.network,
            status,
            health,
            billing: { ...billingInfo, rates },
            sslEnabled: status.domains.ssl,
            customDomains,
            webUIConfig,
            engine_config: project.engine_config
        });
    } catch (error: any) {
        logger.error({
            error: error.message,
            projectId: project.project_uuid,
            requestId: (req as any).requestId,
            alert: 'cars.project_info.unavailable',
        }, 'Error getting project info');
        res.status(503).json({
            error: 'CARS Kubernetes control plane is unavailable for this project',
            code: 'CARS_KUBERNETES_UNAVAILABLE',
            requestId: (req as any).requestId,
        });
    }
});

router.post('/:projectId/health', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;

    try {
        const health = await collectProjectHealth(project.project_uuid, {
            includeRemoteBackendHealth: true,
            frontendCustomDomain: project.frontend_custom_domain,
            backendCustomDomain: project.backend_custom_domain,
        });
        res.status(health.status === 'error' ? 503 : 200).json(health);
    } catch (error: any) {
        logger.error({
            error: error.message,
            projectId: project.project_uuid,
            requestId: (req as any).requestId,
            alert: 'cars.project_health.unavailable',
        }, 'Error getting project health');
        res.status(503).json({
            error: 'CARS Kubernetes control plane is unavailable for this project',
            code: 'CARS_KUBERNETES_UNAVAILABLE',
            requestId: (req as any).requestId,
        });
    }
});

/**
 * Delete project endpoint
 * Removes all resources and sends email to admins.
 */
router.post('/:projectId/delete', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const user = (req as any).user;

    try {
        await requestProjectDeletion(db, project.project_uuid, user.identity_key);
    } catch (error: any) {
        if (error instanceof ProjectDeletionConflict) return res.status(409).json({ error: error.message });
        throw error;
    }
    try {
        const completed = await completeProjectDeletion(db, project.project_uuid, undefined, undefined, advisoryDb);
        if (!completed) return res.status(202).json({
            message: 'Project deletion is recorded and pending; retry to confirm completion',
            code: 'CARS_PROJECT_DELETE_PENDING',
        });
    } catch (error: any) {
        logLifecycleFailure(error, { projectId: project.project_uuid, requestId: (req as any).requestId });
        return res.status(503).json({
            error: 'Project deletion is recorded and will be reconciled automatically; retry to confirm completion',
            code: 'CARS_PROJECT_DELETE_PENDING',
            requestId: (req as any).requestId,
        });
    }

    res.json({ message: 'Project deleted' });
});

/**
 * Project billing stats endpoint.
 * Query params (all optional):
 *  - resource?: CPU|MEMORY|DISK|NETWORK|ALL
 *  - type?: debit|credit
 *  - start?: timestamp
 *  - end?: timestamp
 * Add as you like; here we just implement a flexible filter.
 */
router.post('/:projectId/billing/stats', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;

    const { type, start, end } = req.body;

    let query = db('project_accounting').where({ project_id: project.id });

    if (type && ['debit', 'credit'].includes(type)) {
        query = query.andWhere({ type });
    }

    if (start) {
        query = query.andWhere('timestamp', '>=', new Date(start));
    }

    if (end) {
        query = query.andWhere('timestamp', '<=', new Date(end));
    }

    const records = await query.orderBy('timestamp', 'desc').select('*');

    res.json({ records });
});

/**
 * ==============================
 * LOGGING ENDPOINTS
 * ==============================
 */

/**
 * PROJECT LOGS (SYSTEM-LEVEL)
 * Retrieve logs from the `logs` table that belong to the project but have no `deploy_id`.
 * These logs represent system-level or administrative actions related to the project.
 *
 * Endpoint: POST /:projectId/logs/project
 *
 * Response:
 *   { logs: string } - A joined string of logs.
 */
router.post('/:projectId/logs/project', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;

    const logs = await db('logs')
        .where({ project_id: project.id })
        .whereNull('deploy_id')
        .orderBy('timestamp', 'asc');

    const joinedLogs = logs.map(l => `[${l.timestamp}] ${l.message}`).join('\n');
    res.json({ logs: joinedLogs });
});

/**
 * DEPLOYMENT LOGS
 * Retrieve logs from the `logs` table that belong to a specific deployment.
 * These logs represent events that occurred during or for that particular deployment.
 *
 * Endpoint: POST /:projectId/logs/deployment/:deploymentId
 *
 * Response:
 *   { logs: string }
 */
router.post('/:projectId/logs/deployment/:deploymentId', requireRegisteredUser, requireProject, requireDeployment, requireProjectAdminForDeploy, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const deploy = (req as any).deploy;

    const logs = await db('logs')
        .where({ deploy_id: deploy.id })
        .orderBy('timestamp', 'asc');

    const joinedLogs = logs.map(l => `[${l.timestamp}] ${l.message}`).join('\n');
    res.json({ logs: joinedLogs });
});

/**
 * RESOURCE LOGS (CLUSTER-LEVEL)
 * Retrieve logs from Kubernetes pods for a given resource type within the project's namespace.
 *
 * Supported resources: 'frontend', 'backend', 'mongo', 'mysql'
 * Filters:
 *   - since: time period to look back (default: 1h)
 *   - tail: number of lines (default: 1000)
 *   - level: 'all', 'error', 'warn', 'info' (default: 'all')
 *
 * Endpoint: POST /:projectId/logs/resource/:resource
 * Request Body:
 *   {
 *     since?: '5m' | '15m' | '30m' | '1h' | '2h' | '6h' | '12h' | '1d' | '2d' | '7d',
 *     tail?: number,
 *     level?: 'all' | 'error' | 'warn' | 'info'
 *   }
 *
 * Response:
 *   {
 *     resource: string,
 *     logs: string,
 *     metadata: { podName: string, since: string, tail: number, level: string }
 *   }
 */
router.post('/:projectId/logs/resource/:resource', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;
    const { resource } = req.params;
    const { since = '1h', tail = 1000, level = 'all' } = req.body;

    // Validate inputs
    if (!['frontend', 'backend', 'mongo', 'mysql'].includes(resource)) {
        return res.status(400).json({ error: 'Invalid resource type' });
    }

    if (!isValidLogPeriod(since)) {
        return res.status(400).json({
            error: 'Invalid time period',
            validPeriods: VALID_LOG_PERIODS
        });
    }

    if (!isValidLogLevel(level)) {
        return res.status(400).json({
            error: 'Invalid log level',
            validLevels: VALID_LOG_LEVELS
        });
    }

    const sanitizedTail = sanitizeTailValue(tail);

    try {
        if ((resource === 'mysql' || resource === 'mongo') && getProjectDbMode() === 'shared') {
            const sharedDbConfig = getSharedDbConfig();
            return res.json({
                resource,
                logs: '',
                message: `${resource} logs are operator-managed because this CARS node uses shared project databases.`,
                metadata: {
                    mode: 'shared',
                    operatorNamespace: sharedDbConfig.namespace,
                    since,
                    tail: sanitizedTail,
                    level
                }
            });
        }

        const namespace = `cars-project-${project.project_uuid}`;
        const podsOutput = execFileSync('kubectl', ['get', 'pods', '-n', namespace, '-o', 'json'], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 30_000,
        });
        const pods = JSON.parse(podsOutput.toString());

        if (!pods.items?.length) {
            return res.status(404).json({ error: `No ${resource} pods found, are things finished deploying?` });
        }

        let logs;
        let podName;

        if (resource === 'mysql' || resource === 'mongo') {
            // Define the expected pod name
            podName = `${resource}-0`; // mysql-0 or mongo-0

            // Check if the pod exists
            const pod = pods.items.find(p => p.metadata.name === podName);
            if (!pod) {
                return res.status(404).json({ error: `No logs found for ${resource}, does your project have it and is it deployed?` });
            }

            // Fetch logs from the pod (no container specification needed)
            logs = execFileSync('kubectl', [
                'logs', '-n', namespace, podName, `--since=${since}`, `--tail=${sanitizedTail}`,
            ], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }).toString();
        } else {
            // For frontend and backend, find the main deployment pod
            const pod = pods.items.find(x => x.metadata.name.startsWith('cars-project-'));
            if (!pod) {
                return res.status(404).json({ error: `No pod found for ${resource}` });
            }
            podName = pod.metadata.name;

            // Verify the container exists in the pod
            const container = pod.spec.containers.find(c => c.name === resource);
            if (!container) {
                return res.status(404).json({ error: `No container ${resource} found in pod ${podName}` });
            }

            // Fetch logs from the specific container
            logs = execFileSync('kubectl', [
                'logs', '-n', namespace, podName, '-c', resource,
                `--since=${since}`, `--tail=${sanitizedTail}`,
            ], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }).toString();
        }

        // Filter logs by level if required
        let filteredLogs = logs;
        if (level !== 'all') {
            const levelPattern = new RegExp(`\\b${level.toUpperCase()}\\b`, 'i');
            filteredLogs = logs
                .split('\n')
                .filter(line => levelPattern.test(line))
                .join('\n');
        }

        res.json({
            resource,
            logs: filteredLogs,
            metadata: {
                since,
                tail: sanitizedTail,
                level
            }
        });
    } catch (error: any) {
        logger.error({ error: error.message }, 'Error getting resource logs');
        res.status(500).json({ error: 'Failed to get resource logs' });
    }
});

// A new Play name may still be absent from a recursive cache. Both owned
// nameservers use this one service. Never change the process-wide resolver.
async function playDnsProof(host: string, proofHost: string, expected: string) {
    const resolver = new dns.Resolver({ timeout: 850, tries: 1 });
    // Distinguish a missing owner from a present owner with no such record.
    const records = async <T>(query: Promise<T[]>): Promise<T[] | null> => {
        try { return await query; }
        catch (error: any) {
            if (error.code === 'ENOTFOUND') return null;
            if (error.code === 'ENODATA') return [];
            throw error;
        }
    };
    try {
        resolver.setServers(['64.6.44.5']);
        const [txt, a, aaaa, alias, proofAlias] = await Promise.all([
            records(resolver.resolveTxt(proofHost)), records(resolver.resolve4(host)), records(resolver.resolve6(host)),
            records(resolver.resolveCname(host)), records(resolver.resolveCname(proofHost))
        ]);
        // Never follow aliases or accept contradictory responses about the
        // same owner. One TXT record may contain several character strings.
        if (alias?.length || proofAlias?.length || aaaa?.length ||
            (a === null) !== (aaaa === null) || (a === null) !== (alias === null) ||
            (txt === null) !== (proofAlias === null) ||
            (a?.length && (a.length !== 1 || a[0] !== '64.6.44.2')) ||
            (txt?.length && (txt.length !== 1 || txt[0].join('') !== expected))) return 'conflict';
        return a?.length && txt?.length ? 'verified' : 'missing';
    } catch {
        resolver.cancel();
        return 'unavailable';
    }
}

async function verifyPlayDns(host: string, proofHost: string, expected: string): Promise<boolean> {
    const started = Date.now();
    for (let attempt = 1; attempt <= 2; attempt++) {
        const outcome = await playDnsProof(host, proofHost, expected);
        logger.info({ attempt, outcome, elapsedMs: Date.now() - started }, 'Play authoritative DNS verification');
        if (outcome !== 'missing') return outcome === 'verified';
    }
    return false;
}

/**
 * Helper to validate and set a custom domain (for either frontend or backend).
 * This function:
 * - Validates domain format
 * - Queries DNS TXT records for `cars_project.<domain>`
 * - Expects a TXT record: cars-project-verification=<project_uuid>:<type>
 * - If not present, returns instructions. If present and correct, updates DB.
 * - After successful verification, send notification email to admins.
 */
async function handleCustomDomain(
    req: Request,
    res: Response,
    domainType: 'frontend' | 'backend'
) {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;
    const user = (req as any).user;

    const { domain } = req.body;
    const validDomain = (value: string) => value.length <= 253 && value.includes('.') && value.split('.').every(label =>
        label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    );
    if (!domain || typeof domain !== 'string' || !validDomain(domain)) {
        return res.status(400).json({ error: 'Invalid domain format. Please provide a valid domain (e.g. example.com)' });
    }
    const normalizedDomain = domain.toLowerCase();
    const play = reservedPlayDomain(normalizedDomain);
    if (play && (process.env.CARS_PLAY_SHARED_TLS !== 'true' || domainType !== 'frontend'
        || !playHost(normalizedDomain) || !isPlayPublisher(user.identity_key))) {
        return res.status(403).json({ error: 'This domain is reserved for the authorized play publisher' });
    }

    // The expected TXT record
    const expectedRecord = `cars-project-verification=${project.project_uuid}:${domainType}`;
    const verificationHost = `cars_project.${normalizedDomain}`;

    try {
        const authoritative = play && process.env.CARS_PLAY_AUTHORITATIVE_DNS === 'true';
        const found = authoritative
            ? await verifyPlayDns(normalizedDomain, verificationHost, expectedRecord)
            : (await dns.resolveTxt(verificationHost)).some(recordSet => recordSet.includes(expectedRecord));
        if (!found) {
            // Not found, return instructions
            const instructions = `Please create a DNS TXT record at:\n\n  ${verificationHost}\n\nWith the exact value:\n\n  ${expectedRecord}\n\nOnce this TXT record is in place, please try again.`;
            return res.status(400).json({ error: 'DNS verification failed', instructions });
        }

        if (!authoritative) {
            const [ipv4Records, ipv6Records] = await Promise.all([
                dns.resolve4(normalizedDomain).catch(() => []),
                dns.resolve6(normalizedDomain).catch(() => [])
            ]);
            if (ipv4Records.length === 0 && ipv6Records.length === 0) {
                return res.status(400).json({
                    error: 'Domain does not resolve',
                    instructions: `Please point ${normalizedDomain} at the CARS ingress before enabling it as a custom ${domainType} domain.`
                });
            }
        }

        // Atomically claim the hostname across frontend and backend routes. A
        // DNS proof can be changed later, so the database constraint is what
        // prevents two projects from racing to route the same hostname.
        const updateField = domainType === 'frontend' ? 'frontend_custom_domain' : 'backend_custom_domain';
        await db.transaction(async trx => {
            const lockedProject = await trx('projects').where({ id: project.id }).forUpdate().first();
            if (!lockedProject) throw new Error('Project disappeared while claiming custom domain');
            // An in-flight chart is bound to the project's current domain claims.
            if (lockedProject[updateField] !== normalizedDomain) {
                // Do not drop a serving claim when a normal upgrade can no longer
                // silently migrate the corresponding local certificate group.
                const previous = lockedProject[updateField];
                if (previous && !(play && playHost(previous))) {
                    throw Object.assign(new Error('Prepare a verified hostname migration before replacing this domain'), { statusCode: 409, busy: true });
                }
                const active = await trx('deploys').where({ project_id: project.id })
                    .whereIn('status', ['uploading', 'processing']).first('id');
                if (active || lockedProject.deletion_requested_at) {
                    throw Object.assign(new Error('Wait for project activity to finish before changing the project address'), { statusCode: 409, busy: true });
                }
            }
            const existingClaim = await trx('cars_domain_claims').where({ domain: normalizedDomain }).forUpdate().first();
            if (existingClaim && Number(existingClaim.project_id) !== Number(project.id)) {
                const conflict: any = new Error('Custom domain is already assigned to another project');
                conflict.statusCode = 409;
                throw conflict;
            }
            if (!existingClaim) {
                try {
                    await trx('cars_domain_claims').insert({ domain: normalizedDomain, project_id: project.id });
                } catch (error: any) {
                    if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
                        const conflict: any = new Error('Custom domain is already assigned to another project');
                        conflict.statusCode = 409;
                        throw conflict;
                    }
                    throw error;
                }
            }
            await trx('projects').where({ id: project.id }).update({ [updateField]: normalizedDomain });
            // Keep any old shared Play claim through a successful cutover.
            await trx('logs').insert({
                project_id: project.id,
                message: `${domainType.charAt(0).toUpperCase() + domainType.slice(1)} custom domain set: ${normalizedDomain}`
            });
        });

        // Notify admins of domain change
        const admins = await db('project_admins')
            .join('users', 'users.identity_key', 'project_admins.identity_key')
            .where({ 'project_admins.project_id': project.id })
            .select('users.email');

        const emails = admins.map((a: any) => a.email);
        const subject = `Custom Domain Updated for Project: ${project.name}`;
        const body = `Hello,

The ${domainType} custom domain for project "${project.name}" (ID: ${project.project_uuid}) has been set to: ${normalizedDomain}

Originated by: ${user.identity_key} (${user.email})

Regards,
CARS System`;

        await sendDomainChangeEmail(emails, project, body, subject);

        return ok(res, {
            domain: normalizedDomain,
            domainType
        }, `${domainType.charAt(0).toUpperCase() + domainType.slice(1)} custom domain verified and set`);
    } catch (err: any) {
        if (err?.statusCode === 409) {
            if (err.busy) return res.status(409).json({ error: err.message });
            return res.status(409).json({ error: 'Custom domain is already assigned to another CARS project' });
        }
        // DNS query failed or some other error
        logger.error({ err: err.message }, 'Error during DNS verification process');
        const instructions = `Please ensure that DNS is functioning and that you create a TXT record:\n\n  ${verificationHost}\n\nWith the value:\n\n  ${expectedRecord}\n\nThen try again.`;
        return res.status(400).json({ error: 'Failed to verify domain', instructions });
    }
}

/**
 * Set or verify a frontend custom domain for the project.
 * Body: { domain: string }
 * If DNS record is correct, updates database. Otherwise returns instructions.
 */
router.post('/:projectId/domains/frontend', requireRegisteredUser, requireProject, requireProjectAdmin, (req: Request, res: Response) => {
    return handleCustomDomain(req, res, 'frontend');
});

/**
 * Set or verify a backend custom domain for the project.
 * Body: { domain: string }
 * If DNS record is correct, updates database. Otherwise returns instructions.
 */
router.post('/:projectId/domains/backend', requireRegisteredUser, requireProject, requireProjectAdmin, (req: Request, res: Response) => {
    return handleCustomDomain(req, res, 'backend');
});

/**
 * ==============================
 * ADVANCED ENGINE CONFIG
 * ==============================
 */

/**
 * Update advanced engine settings for this project.
 * This includes toggling GASP, request logging, sync config, etc.
 * Body can include partial updates:
 * {
 *   requestLogging?: boolean,
 *   gaspSync?: boolean,
 *   syncConfiguration?: Record<string, false | string[] | 'SHIP'>,
 *   logTime?: boolean,
 *   logPrefix?: string,
 *   throwOnBroadcastFailure?: boolean,
 *   suppressDefaultSyncAdvertisements?: boolean
 * }
 */
router.post('/:projectId/settings/update', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const { db }: { db: Knex } = req as any;
    const project = (req as any).project;

    let {
        requestLogging,
        gaspSync,
        syncConfiguration,
        logTime,
        logPrefix,
        throwOnBroadcastFailure,
        suppressDefaultSyncAdvertisements
    } = req.body;

    // Load existing engine_config
    let engineConfig: any;
    try {
        engineConfig = project.engine_config ? JSON.parse(project.engine_config) : {};
    } catch (e) {
        engineConfig = {};
    }

    // Merge updates
    if (typeof requestLogging === 'boolean') {
        engineConfig.requestLogging = requestLogging;
    }
    if (typeof gaspSync === 'boolean') {
        engineConfig.gaspSync = gaspSync;
    }
    if (syncConfiguration && typeof syncConfiguration === 'object') {
        engineConfig.syncConfiguration = syncConfiguration;
    }
    if (typeof logTime === 'boolean') {
        engineConfig.logTime = logTime;
    }
    if (typeof logPrefix === 'string') {
        engineConfig.logPrefix = logPrefix.slice(0, 256);
    }
    if (typeof throwOnBroadcastFailure === 'boolean') {
        engineConfig.throwOnBroadcastFailure = throwOnBroadcastFailure;
    }
    if (typeof suppressDefaultSyncAdvertisements === 'boolean') {
        engineConfig.suppressDefaultSyncAdvertisements = suppressDefaultSyncAdvertisements;
    }

    // Save back to DB
    const serializedEngineConfig = JSON.stringify(engineConfig);
    if (Buffer.byteLength(serializedEngineConfig) > 64 * 1024) {
        return res.status(413).json({ error: 'Engine config exceeds 64 KiB' });
    }
    await db('projects').where({ id: project.id }).update({
        engine_config: serializedEngineConfig
    });

    await db('logs').insert({
        project_id: project.id,
        message: 'Engine settings updated'
    });

    return res.json({ message: 'Engine settings updated successfully', engineConfig });
});

/**
 * ==============================
 * PROXY ADMIN ENDPOINTS
 * ==============================
 * Admins can request things like /admin/syncAdvertisements or /admin/startGASPSync
 * on their deployed OverlayExpress instance, or evict outputs. We'll find the right domain,
 * attach the stored admin_bearer_token, and proxy the request.
 */

/**
 * Helper for constructing the backend domain for the project
 */
export function getBackendDomain(project: any) {
    // If there's a custom backend domain, use that; otherwise, fallback to "backend.<project_uuid>.<PROJECT_DEPLOYMENT_DNS_NAME>"
    const projectsDomain = process.env.PROJECT_DEPLOYMENT_DNS_NAME!;
    return project.backend_custom_domain || `backend.${project.project_uuid}.${projectsDomain}`;
}

export function getInternalBackendUrl(project: any) {
    if (!project || !/^[a-f0-9]{32}$/.test(project.project_uuid)) {
        throw new Error('Invalid CARS project identifier');
    }
    const namespace = `cars-project-${project.project_uuid}`;
    const release = `cars-project-${project.project_uuid.substring(0, 24)}`;
    return `http://${release}-service.${namespace}.svc.cluster.local:8080`;
}

/**
 * Admin route: syncAdvertisements
 * We'll POST to https://<backend-domain>/admin/syncAdvertisements using Bearer token
 */
router.post('/:projectId/admin/syncAdvertisements', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;
    const adminBearerToken = project.admin_bearer_token;
    if (!adminBearerToken) {
        return res.status(400).json({ error: 'No admin bearer token stored for this project' });
    }

    const backendDomain = getBackendDomain(project);
    const url = `${getInternalBackendUrl(project)}/admin/syncAdvertisements`;

    try {
        const response = await axios.post(url, {}, {
            headers: {
                Authorization: `Bearer ${adminBearerToken}`
            },
            timeout: 120000,
            maxRedirects: 0,
            maxContentLength: 1024 * 1024,
            maxBodyLength: 1024 * 1024,
        });
        return res.json({
            message: 'syncAdvertisements called successfully',
            data: response.data
        });
    } catch (error: any) {
        logger.error({ error: error.message, backendDomain }, 'syncAdvertisements proxy error');
        if (error.response) {
            return res.status(error.response.status).json({ error: error.response.data });
        }
        return res.status(500).json({ error: error.message });
    }
});

/**
 * Admin route: evictOutpoint
 * We'll POST to https://<backend-domain>/admin/evictOutpoint using Bearer token
 */
router.post('/:projectId/admin/evictOutpoint', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;
    const adminBearerToken = project.admin_bearer_token;
    if (!adminBearerToken) {
        return res.status(400).json({ error: 'No admin bearer token stored for this project' });
    }
    if (!/^[a-f0-9]{64}$/i.test(req.body.txid || '') || !Number.isSafeInteger(req.body.outputIndex) || req.body.outputIndex < 0 || req.body.outputIndex > 0xffffffff) {
        return res.status(400).json({ error: 'No txid or outputIndex provided' })
    }

    const backendDomain = getBackendDomain(project);
    const url = `${getInternalBackendUrl(project)}/admin/evictOutpoint`;

    try {
        const response = await axios.post(url, {
            service: req.body.service,
            txid: req.body.txid,
            outputIndex: req.body.outputIndex
        }, {
            headers: {
                Authorization: `Bearer ${adminBearerToken}`
            },
            timeout: 120000,
            maxRedirects: 0,
            maxContentLength: 1024 * 1024,
            maxBodyLength: 1024 * 1024,
        });
        return res.json({
            message: 'evictOutpoint called successfully',
            data: response.data
        });
    } catch (error: any) {
        logger.error({ error: error.message, backendDomain }, 'syncAdvertisements proxy error');
        if (error.response) {
            return res.status(error.response.status).json({ error: error.response.data });
        }
        return res.status(500).json({ error: error.message });
    }
});

/**
 * Admin route: startGASPSync
 * We'll POST to https://<backend-domain>/admin/startGASPSync with Bearer token
 */
router.post('/:projectId/admin/startGASPSync', requireRegisteredUser, requireProject, requireProjectAdmin, async (req: Request, res: Response) => {
    const project = (req as any).project;
    const adminBearerToken = project.admin_bearer_token;
    if (!adminBearerToken) {
        return res.status(400).json({ error: 'No admin bearer token stored for this project' });
    }

    const backendDomain = getBackendDomain(project);
    const url = `${getInternalBackendUrl(project)}/admin/startGASPSync`;

    try {
        const response = await axios.post(url, {}, {
            headers: {
                Authorization: `Bearer ${adminBearerToken}`
            },
            timeout: 3600000,
            maxRedirects: 0,
            maxContentLength: 1024 * 1024,
            maxBodyLength: 1024 * 1024,
        });
        return res.json({
            message: 'startGASPSync called successfully',
            data: response.data
        });
    } catch (error: any) {
        logger.error({ error: error.message, backendDomain }, 'startGASPSync proxy error');
        if (error.response) {
            return res.status(error.response.status).json({ error: error.response.data });
        }
        return res.status(500).json({ error: error.message });
    }
});

export default router;
