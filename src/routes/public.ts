import db from '../db';
import { nodeRates } from '../billing-policy';
import { ProtoWallet, PrivateKey } from '@bsv/sdk';

export default async (_, res) => {
    const mainnetKey = process.env.MAINNET_PRIVATE_KEY || '';
    const testnetKey = process.env.TESTNET_PRIVATE_KEY || '';
    const ttnKey = process.env.TTN_PRIVATE_KEY;
    const projectDomain = process.env.PROJECT_DEPLOYMENT_DNS_NAME || 'example.com';

    const pricing = await nodeRates(db);

    const mainnetWallet = new ProtoWallet(new PrivateKey(mainnetKey, 16));
    const testnetWallet = new ProtoWallet(new PrivateKey(testnetKey, 16));

    const mainnetPubKey = await mainnetWallet.getPublicKey({ identityKey: true });
    const testnetPubKey = await testnetWallet.getPublicKey({ identityKey: true });
    const ttnPublicKey = ttnKey
        ? await new ProtoWallet(new PrivateKey(ttnKey, 16)).getPublicKey({ identityKey: true })
        : undefined;

    res.json({
        mainnetPublicKey: mainnetPubKey,
        testnetPublicKey: testnetPubKey,
        ...(ttnPublicKey ? { teratestnetPublicKey: ttnPublicKey } : {}),
        pricing: {
            cpu_rate_per_5min: pricing.cpu,
            mem_rate_per_gb_5min: pricing.mem,
            disk_rate_per_gb_5min: pricing.disk,
            net_rate_per_gb_5min: pricing.net
        },
        projectDeploymentDomain: projectDomain
    });
}
