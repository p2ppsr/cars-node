import type OverlayExpress from '@bsv/overlay-express';
import type { OverlayNetwork } from '../network';

export function isCallbackToken(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, 'base64url').toString('base64url') === value;
}

/** Validate provider configuration before starting database migrations. */
export function configureAdvertisementProvider(
  server: OverlayExpress, network: OverlayNetwork, env: NodeJS.ProcessEnv = process.env,
): void {
  const apiKey = network === 'main' ? env.TAAL_API_KEY_MAIN : network === 'test' ? env.TAAL_API_KEY_TEST : undefined;
  const arcadeUrl = network === 'ttn' ? env.TTN_ARCADE_URL : undefined;
  if (!apiKey && !arcadeUrl) return;
  const token = env.ADVERTISEMENT_ARC_CALLBACK_TOKEN;
  if (!isCallbackToken(token) || [
    env.ADVERTISEMENT_ADMIN_BEARER_TOKEN, env.ADMIN_BEARER_TOKEN,
    env.ADVERTISEMENT_DATABASE_PASSWORD, env.CARS_ADVERTISEMENT_PRIVATE_KEY,
    env.MAINNET_PRIVATE_KEY, env.TESTNET_PRIVATE_KEY, env.TTN_PRIVATE_KEY,
    env.TAAL_API_KEY_MAIN, env.TAAL_API_KEY_TEST, env.TTN_ARCADE_API_KEY,
  ].includes(token)) {
    throw new Error('A dedicated 32-byte base64url ADVERTISEMENT_ARC_CALLBACK_TOKEN is required');
  }
  server.configureArcCallbackToken(token);
  if (apiKey) server.configureArcApiKey(apiKey);
  if (arcadeUrl) {
    server.configureArcade(arcadeUrl, {
      apiKey: env.TTN_ARCADE_API_KEY || undefined,
      deploymentId: env.TTN_ARCADE_DEPLOYMENT_ID || undefined,
      chaintracksApiPrefix: env.TTN_CHAINTRACKS_API_PREFIX || undefined,
    });
  }
}
