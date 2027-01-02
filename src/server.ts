import 'express-async-errors';
import express from 'express';
import crypto from 'node:crypto';
import db from './db';
import { startControlDatabase } from './compat/control';
import { installAuthenticatedApi } from './auth-sessions';
import logger from './logger';
import bodyParser from 'body-parser';
import routes from './routes';
import upload from './routes/upload';
import publicRoute from './routes/public';
import globalEviction from './routes/globalEviction';
import { startCronJobs } from './cron';
import { startProjectDeletionReconciler } from './project-deletion';
import timeout from 'connect-timeout';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { makeWallet } from './utils/wallet';
import { collectSystemHealth } from './health';
import { KnexSessionManager } from '@bsv/wallet-toolbox';
import type { ProjectWallets } from './utils/wallet';
import { disableRequestTimeout, closeHttpServer } from './http-server';
import { advisoryDb } from './advisory-db';
import { backgroundWorkPaused, backgroundMaintenance } from './background-maintenance';
import { ActiveOperations } from './maintenance-worker';
import { HealthCache } from './health-cache';

function positiveInteger(name: string, fallback: number, maximum: number): number {
    const value = Number.parseInt(process.env[name] || String(fallback), 10);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new Error(`${name} must be an integer between 1 and ${maximum}`);
    }
    return value;
}

const port = positiveInteger('CARS_NODE_PORT', 7777, 65535);
const uploadTimeout = process.env.CARS_UPLOAD_TIMEOUT || '6h';
const jsonBodyLimit = process.env.CARS_JSON_BODY_LIMIT || '2mb';
const maxPaymentChunkSats = positiveInteger('CARS_MAX_PAYMENT_CHUNK_SATS', 10000, 100_000_000);
const MAINNET_PRIVATE_KEY = process.env.MAINNET_PRIVATE_KEY;
const TESTNET_PRIVATE_KEY = process.env.TESTNET_PRIVATE_KEY;
const TTN_PRIVATE_KEY = process.env.TTN_PRIVATE_KEY;

if (!MAINNET_PRIVATE_KEY || !TESTNET_PRIVATE_KEY) {
    throw new Error('Missing CARS node testnet or mainnet private keys on startup.');
}
if (!process.env.TAAL_API_KEY_MAIN || !process.env.TAAL_API_KEY_TEST) {
    throw new Error('TAAL API keys not configured');
}
if (process.env.NODE_ENV === 'production' && !/^https:\/\//.test(process.env.CARS_NODE_SERVER_BASEURL || '')) {
    throw new Error('CARS_NODE_SERVER_BASEURL must use HTTPS in production');
}

function haltOnTimedout(req, res, next) {
    if (!req.timedout) next()
}

function publicHealth(report: any, maintenance?: any) {
    return {
        status: report.status,
        live: report.live,
        ready: report.ready,
        maintenance,
        checks: (report.checks || []).map(check => ({
            name: check.name,
            status: check.status,
            critical: check.critical,
            readinessCritical: check.readinessCritical,
            livenessCritical: check.livenessCritical,
            durationMs: check.durationMs,
        })),
    };
}

function requestId(req: any): string {
    const supplied = req.headers['x-request-id'];
    if (typeof supplied === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(supplied)) return supplied;
    return crypto.randomUUID();
}

function sanitizeForLog(value: any): any {
    if (Array.isArray(value)) {
        return value.map(sanitizeForLog);
    }
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
            if (/key|token|secret|signature|authorization|password/i.test(key)) {
                return [key, '[redacted]'];
            }
            return [key, sanitizeForLog(entry)];
        }));
    }
    if (typeof value === 'string') {
        return value.replace(
            /(\/api\/v1\/upload\/[a-f0-9]{32}\/)[a-f0-9]{64,512}/gi,
            '$1[redacted]',
        );
    }
    return value;
}

async function main() {
    const paused = backgroundWorkPaused();
    let stopping = false;
    let lastHealthAlert = { fingerprint: '', emittedAt: 0 };

    await startControlDatabase(db, paused);
    logger.info({ paused }, 'Control database ready');

    // Mainnet remains the authentication/payment wallet. Project funding uses
    // the wallet matching each project's configured network.
    const mainnetWallet = await makeWallet('main', MAINNET_PRIVATE_KEY!)
    const testnetWallet = await makeWallet('test', TESTNET_PRIVATE_KEY!)
    const ttnWallet = TTN_PRIVATE_KEY ? await makeWallet('ttn', TTN_PRIVATE_KEY) : undefined;
    const projectWallets: ProjectWallets = {
        mainnet: mainnetWallet,
        testnet: testnetWallet,
        ...(ttnWallet ? { teratestnet: ttnWallet } : {})
    };
    const authSessionManager = new KnexSessionManager(db, { maxInitialRequestNoncesPerIdentity: 256 });

    const cron = startCronJobs(db, projectWallets, advisoryDb, authSessionManager);
    const deletions = startProjectDeletionReconciler(db, advisoryDb);
    const uploads = new ActiveOperations();
    const maintenance = () => ({ version: 1, stopping, uploads: uploads.count,
        cron: cron.state, deletions: deletions.state, ...backgroundMaintenance() });

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    const isUploadRequest = (req) => req.path.startsWith('/api/v1/upload/');
    const configuredOrigins = new Set(
        String(process.env.CARS_ALLOWED_ORIGINS || '')
            .split(',')
            .map(value => value.trim())
            .filter(Boolean)
    );

    app.use(helmet());
    app.use((req, res, next) => {
        const id = requestId(req);
        (req as any).requestId = id;
        res.setHeader('x-request-id', id);
        res.setHeader('cache-control', 'no-store');
        next();
    });

    const apiLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 600,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        message: { error: 'Too many CARS API requests', code: 'CARS_RATE_LIMITED' },
    });
    const uploadLimiter = rateLimit({
        windowMs: 60 * 60 * 1000,
        limit: 30,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        message: { error: 'Too many deployment upload attempts', code: 'CARS_UPLOAD_RATE_LIMITED' },
    });
    const evictionLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 10,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        message: { error: 'Too many takedown requests', code: 'CARS_EVICTION_RATE_LIMITED' },
    });
    app.use('/api/v1', apiLimiter);

    app.use((req, res, next) => {
        if (isUploadRequest(req)) {
            return next();
        }
        return bodyParser.json({ limit: jsonBodyLimit })(req, res, next);
    });
    app.use((req, res, next) => {
        if (isUploadRequest(req)) {
            return next();
        }
        return bodyParser.raw({ type: 'application/octet-stream', limit: '2mb' })(req, res, next);
    });

    // CORS
    app.use((req, res, next) => {
        const origin = req.header('origin');
        if (origin && configuredOrigins.size > 0 && !configuredOrigins.has(origin)) {
            return res.status(403).json({ error: 'Origin is not allowed' });
        }
        res.header('Access-Control-Allow-Origin', configuredOrigins.size > 0 && origin ? origin : '*')
        res.header('Vary', 'Origin')
        res.header('Access-Control-Allow-Headers', 'authorization, content-type, x-bsv-payment, x-request-id')
        res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.header('Access-Control-Expose-Headers', 'x-request-id, x-bsv-payment')
        if (req.method === 'OPTIONS') {
            return res.sendStatus(200)
        }
        next()
    });

    // Attach wallet and db to request context if needed
    app.use((req, res, next) => {
        (req as any).db = db;
        (req as any).mainnetWallet = mainnetWallet;
        (req as any).testnetWallet = testnetWallet;
        (req as any).ttnWallet = ttnWallet;
        (req as any).projectWallets = projectWallets;
        next();
    });

    const healthCache = new HealthCache(() => collectSystemHealth(db, {
            mainnetWalletReady: true,
            testnetWalletReady: true,
            teratestnetWalletConfigured: TTN_PRIVATE_KEY != null,
            teratestnetWalletReady: ttnWallet != null,
            migrationsComplete: true
        }).then(report => {
            const failedChecks = report.checks
                .filter(check => check.status !== 'ok')
                .map(check => ({ name: check.name, status: check.status, message: check.message }));
            const fingerprint = JSON.stringify(failedChecks);
            if (failedChecks.length > 0 && (
                fingerprint !== lastHealthAlert.fingerprint || Date.now() - lastHealthAlert.emittedAt >= 5 * 60 * 1000
            )) {
                logger.error({
                    status: report.status,
                    ready: report.ready,
                    live: report.live,
                    failedChecks,
                    alert: 'cars.health.degraded',
                }, 'CARS health degraded');
                lastHealthAlert = { fingerprint, emittedAt: Date.now() };
            } else if (failedChecks.length === 0 && lastHealthAlert.fingerprint) {
                logger.info({ alert: 'cars.health.recovered' }, 'CARS health recovered');
                lastHealthAlert = { fingerprint: '', emittedAt: Date.now() };
            }
            return report;
        }), 15000);
    const getSystemHealth = () => healthCache.get();
    // Preserve the same 15-second cache limit while refreshing before expiry,
    // leaving ten seconds for the bounded eight-second read-only API retry
    // and normal audit work. An expired result still waits for a fresh check.
    const healthRefresh = setInterval(() => {
        void healthCache.refresh().catch(error => {
            logger.error({ error, alert: 'cars.health.refresh_failed' }, 'Health refresh failed');
        });
    }, 5000);
    healthRefresh.unref();

    app.get('/health/live', async (_req, res) => {
        const report = await getSystemHealth();
        res.status(report.live ? 200 : 503).json(publicHealth(report, maintenance()));
    });

    app.get('/health/ready', async (_req, res) => {
        const report = await getSystemHealth();
        res.status(report.ready ? 200 : 503).json(publicHealth(report, maintenance()));
    });

    app.get('/health', async (_req, res) => {
        const report = await getSystemHealth();
        res.status(report.ready ? 200 : 503).json(publicHealth(report, maintenance()));
    });

    // Upload uses signed URLs, so is excluded from Authrite. Also, they are not logged for performance reasons (they are large).
    app.post('/api/v1/upload/:deploymentId/:signature', uploadLimiter, timeout(uploadTimeout), haltOnTimedout,
        async (req, res) => { await uploads.run(() => upload(req, res)); });

    // Public queries are also not authenticated
    app.get('/api/v1/public', publicRoute)

    // Global outpoint eviction endpoint also not authenticated
    app.post('/api/v1/evict-globally', evictionLimiter, globalEviction)

    // Logging middleware
    app.use((req, res, next) => {
        const startTime = Date.now();

        // Log incoming request details
        const requestId = (req as any).requestId;

        logger.info({ requestId, method: req.method, url: req.url, remoteAddress: req.ip }, 'Incoming Request');

        // Handle request body
        if (req.body && Object.keys(req.body).length > 0) {
            let bodyString;
            if (typeof req.body === 'object') {
                bodyString = JSON.stringify(req.body, null, 2);
                if (bodyString.length > 800) {
                    logger.info({ length: bodyString.length }, 'Request Body (object, truncated)')
                } else {
                    logger.info(sanitizeForLog(req.body), 'Request Body')
                }
            } else if (Buffer.isBuffer(req.body)) {
                bodyString = req.body.toString('utf8');
                logger.info({ length: bodyString.length }, 'Request Body (raw, truncated)')
            }
        }

        // Intercept the res.send method
        const originalSend = res.send;
        let responseBody: any;

        res.send = function (body?: any): any {
            responseBody = body;
            return originalSend.call(this, body);
        };

        // Log outgoing response details after the response is finished
        res.on('finish', () => {
            const duration = Date.now() - startTime;
            logger.info({ requestId, method: req.method, url: req.url, statusCode: res.statusCode, duration }, 'Outgoing Response')

            // Handle response body
            if (responseBody) {
                let bodyString;
                if (typeof responseBody === 'object') {
                    bodyString = JSON.stringify(responseBody, null, 2);
                    if (bodyString.length > 800) {
                        logger.info({ length: bodyString.length }, 'Response Body (object, truncated)')
                    } else {
                        logger.info(sanitizeForLog(responseBody), 'Response Body')
                    }
                } else if (Buffer.isBuffer(responseBody)) {
                    bodyString = responseBody.toString('utf8');
                    logger.info({ length: bodyString.length }, 'Response Body (raw, truncated)')
                } else if (typeof responseBody === 'string') {
                    bodyString = responseBody
                    if (bodyString.length > 800) {
                        logger.info({ length: bodyString.length }, 'Response Body (string, truncated)')
                    } else {
                        logger.info({ body: responseBody }, 'Response Body')
                    }
                }
            }
        });

        next();
    });

    installAuthenticatedApi(app, db, mainnetWallet, authSessionManager, maxPaymentChunkSats);
    app.use('/api/v1', routes);

    app.use((error: any, req: any, res: any, _next: any) => {
        logger.error({
            requestId: req.requestId,
            method: req.method,
            path: req.path,
            error: error?.message || 'Unhandled request error',
            alert: 'cars.http.unhandled_error',
        }, 'Unhandled CARS request error');
        if (!res.headersSent) {
            res.status(500).json({
                error: 'Internal CARS error',
                code: 'CARS_INTERNAL_ERROR',
                requestId: req.requestId,
            });
        }
    });

    const server = app.listen(port, () => {
        logger.info(`CARS Node listening on port ${port}`);
    });
    disableRequestTimeout(server);
    const stop = async (signal: string) => {
        if (stopping) return;
        stopping = true;
        clearInterval(healthRefresh);
        logger.info({ signal, uploads: uploads.count }, 'Finishing accepted CARS work before shutdown');
        // Endpoint withdrawal/preStop precedes SIGTERM. Stop HTTP admission and
        // timer admission, then await handlers that continue beyond HTTP 202.
        await Promise.all([closeHttpServer(server), cron.stop(), deletions.stop()]);
        await uploads.drain();
        await healthCache.drain();
        if (advisoryDb !== db) await advisoryDb.destroy();
        await db.destroy();
        logger.info('CARS shutdown completed');
    };
    const onSignal = (signal: string) => void stop(signal).catch(error => {
        logger.error({ error, alert: 'cars.shutdown.failed' }, 'CARS shutdown failed; retaining the process for inspection');
        process.exitCode = 1;
    });
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    process.once('SIGINT', () => onSignal('SIGINT'));
}

main().catch(err => {
    logger.fatal({ error: err?.message || String(err), alert: 'cars.startup.failed' }, 'CARS failed to start');
    process.exit(1);
});
