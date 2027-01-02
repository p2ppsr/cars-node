import { createAuthMiddleware } from '@bsv/auth-express-middleware';
import { createPaymentMiddleware } from '@bsv/payment-express-middleware';
import type { WalletInterface } from '@bsv/sdk';
import type { KnexSessionManager } from '@bsv/wallet-toolbox';
import type { Express, Request, RequestHandler } from 'express';
import type { Knex } from 'knex';
import { guardTopUp } from './billing-policy';
import logger from './logger';
import { KnexPaymentReplayStore } from './payment-replay';

// Payment middleware 2.3 no longer enforces maxPaymentHeaderBytes.
// Preserve the existing CARS limit even on a server with a larger HTTP budget.
export const limitPaymentHeader: RequestHandler = (req, res, next) => {
    const payment = req.get('x-bsv-payment');
    if (payment !== undefined && Buffer.byteLength(payment) > 64 * 1024) {
        res.status(400).json({
            status: 'error', code: 'ERR_MALFORMED_PAYMENT', description: 'The X-BSV-Payment header is too large.'
        });
        return;
    }
    next();
};

function topUpAmountFromRequest(req: Request, maxPaymentChunkSats: number) {
    if (req.method !== 'POST' || !/^\/api\/v1\/project\/[a-f0-9]{32}\/pay\/?$/i.test(req.path)) {
        return 0;
    }
    const amount = Number(req.body?.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > maxPaymentChunkSats) {
        logger.warn({ path: req.path, amount, maxPaymentChunkSats }, 'Rejecting invalid CARS top-up payment amount before charging');
        return 0;
    }
    return amount;
}

// Install after the public routes and body parsers, before the authenticated API.
export function installAuthenticatedApi(
    app: Express, db: Knex, wallet: WalletInterface, sessionManager: KnexSessionManager, maxPaymentChunkSats: number
): void {
    // Email is optional metadata. CARS does not request a certificate or
    // authorize routes on that basis. A required certificate policy would
    // also need a shared, session-scoped certificateApprovalStore.
    app.use(createAuthMiddleware({
        wallet,
        sessionManager,
        onCertificatesReceived: async (identityKey, certs) => {
            try {
                if (
                    certs.length === 1 &&
                    typeof certs[0].decryptedFields?.email === 'string'
                    && certs[0].certifier === '02cf6cdf466951d8dfc9e7c9367511d0007ed6fba35ed42d425cc412fd6cfd4a17' &&
                    certs[0].type === 'exOl3KM0dIJ04EW5pZgbZmPag6MdJXd3/a1enmUU/BA='
                ) {
                    await db('users').where('identity_key', '=', identityKey).update({
                        email: certs[0].decryptedFields.email
                    })
                }
            } catch (error: any) {
                logger.error({
                    identityKey,
                    error: error?.message || 'Unknown certificate persistence failure',
                    alert: 'cars.auth.certificate_persistence_failed',
                }, 'Error associating certificate with user')
            }
        },
    }));

    // Verify project permissions and billing policy before any payment challenge.
    app.post(['/api/v1/project/:projectId/pay', '/api/v1/project/:projectId/pay/quote'], guardTopUp);
    app.post('/api/v1/project/:projectId/pay', limitPaymentHeader);
    app.use(createPaymentMiddleware({
        wallet,
        replayStore: new KnexPaymentReplayStore(db),
        logger,
        // Quotes and all other authenticated calls are free.
        calculateRequestPrice: req => topUpAmountFromRequest(req, maxPaymentChunkSats)
    }));
}
