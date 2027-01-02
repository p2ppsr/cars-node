import path from 'path';
import { DEFAULT_TTN_ARCADE_URL, DEFAULT_TTN_CHAINTRACKS_API_PREFIX } from './network';

/**
 * The shape of the "deployment-info.json" used by CARS
 */
export interface CARSConfigInfo {
  schema: string;
  schemaVersion: string;
  topicManagers?: Record<string, string>;
  lookupServices?: Record<string, { serviceFactory: string; hydrateWith?: string }>;
  frontend?: { language: string; sourceDirectory: string };
  contracts?: { language: string; baseDirectory: string };
  configs?: CARSConfig[];
}

export interface CARSConfig {
  provider: string;
  projectID?: string;
  deploy?: string[];
  network?: string;
}

/**
 * generateIndexTs:
 * Produces a TypeScript file used as the "main" entrypoint in the
 * OverlayExpress container. We inject environment variables and
 * advanced engine config alignment so that the final server
 * respects the new features (adminBearerToken, sync config, etc.).
 */
export function generateIndexTs(info: CARSConfigInfo, modern = false): string {
  const topicManagerNames = JSON.stringify(Object.keys(info.topicManagers || {}));
  const lookupServiceNames = JSON.stringify(Object.keys(info.lookupServices || {}));
  let imports = `
import OverlayExpress from '@bsv/overlay-express'
import crypto from 'crypto'
import { PushDrop, Utils } from '@bsv/sdk'
`;

  let mainFunction = `
const main = async () => {
  // The process key is only used for short-lived server authentication. CARS
  // owns fleet advertisements under a separate controller key.
  const runtimePrivateKey = crypto.randomBytes(32).toString('hex');
  const server = new OverlayExpress(
    \`CARS\`,
    runtimePrivateKey,
    process.env.HOSTING_URL!,
    process.env.ADMIN_BEARER_TOKEN || undefined // 4th param is optional
  );
  const publicDiscoveryRoot = process.env.CARS_PUBLIC_DISCOVERY_ROOT === 'true';

  // Basic server config
  server.configurePort(8080);
  server.configureVerboseRequestLogging(process.env.REQUEST_LOGGING === 'true');
  const network = process.env.NETWORK === 'ttn' || process.env.NETWORK === 'teratestnet'
    ? 'ttn'
    : process.env.NETWORK === 'mainnet' || process.env.NETWORK === 'main'
      ? 'main'
      : 'test';
  server.configureNetwork(network);

  // Databases
  await server.configureKnex(process.env.KNEX_URL!);
  await server.configureMongo(process.env.MONGO_URL!);

  // GASP enable/disable
  server.configureEnableGASPSync(process.env.GASP_SYNC === 'true');

  // TTN uses Arcade's EF /tx contract plus its go-chaintracks endpoint. It
  // must never fall back to the incompatible legacy ARC BEEF contract.
  const arcadeUrl = process.env.ARCADE_URL || (network === 'ttn' ? '${DEFAULT_TTN_ARCADE_URL}' : undefined);
  if (arcadeUrl) {
    server.configureArcade(arcadeUrl, {
      apiKey: process.env.ARCADE_API_KEY || undefined,
      deploymentId: process.env.ARCADE_DEPLOYMENT_ID || undefined,
      chaintracksApiPrefix: process.env.CHAINTRACKS_API_PREFIX || '${DEFAULT_TTN_CHAINTRACKS_API_PREFIX}'
    });
  }
  const chaintracksUrl = process.env.CHAINTRACKS_URL || (network === 'ttn' ? arcadeUrl : undefined);
  if (chaintracksUrl) {
    server.configureChaintracks(chaintracksUrl, {
      apiPrefix: process.env.CHAINTRACKS_API_PREFIX || '${DEFAULT_TTN_CHAINTRACKS_API_PREFIX}'
    });
  }
  if (network !== 'ttn' && process.env.ARC_API_KEY) {
    server.configureArcApiKey(process.env.ARC_API_KEY!);
  }
  if (process.env.ARC_CALLBACK_TOKEN) {
    server.configureArcCallbackToken(process.env.ARC_CALLBACK_TOKEN!);
  }

  // If a WebUI config is set, parse it and configure
  if (process.env.WEB_UI_CONFIG) {
    try {
      server.configureWebUI(JSON.parse(process.env.WEB_UI_CONFIG!));
    } catch (e) {
      console.error('Failed to parse WEB_UI_CONFIG:', e);
    }
  }

  // Additional advanced engine config
  const logTime = process.env.LOG_TIME === 'true';
  const logPrefix = process.env.LOG_PREFIX || '[CARS ENGINE] ';
  const throwOnBroadcastFailure = process.env.THROW_ON_BROADCAST_FAIL === 'true';
  const suppressDefaultSyncAdvertisements = process.env.SUPPRESS_DEFAULT_SYNC_ADVERTISEMENTS !== 'false'; // defaults to true
  let parsedSyncConfig = {};
  if (process.env.SYNC_CONFIG_JSON) {
    try {
      parsedSyncConfig = JSON.parse(process.env.SYNC_CONFIG_JSON);
    } catch(e) {
      console.error('Failed to parse SYNC_CONFIG_JSON:', e);
    }
  }

  // Combine advanced options into EngineConfig
  const passiveAdvertiser = {
    createAdvertisements: async () => { throw new Error('Advertisements are managed by the CARS node'); },
    findAllAdvertisements: async () => [],
    revokeAdvertisements: async () => { throw new Error('Advertisements are managed by the CARS node'); },
    parseAdvertisement: (outputScript: any) => {
      const decoded = PushDrop.decode(outputScript);
      const protocol = Utils.toUTF8(decoded.fields[0]);
      if (decoded.fields.length < 4 || (protocol !== 'SHIP' && protocol !== 'SLAP')) {
        throw new Error('Invalid SHIP/SLAP advertisement');
      }
      return {
        protocol,
        identityKey: Utils.toHex(decoded.fields[1]),
        domain: Utils.toUTF8(decoded.fields[2]),
        topicOrService: Utils.toUTF8(decoded.fields[3])
      };
    }
  };
  server.configureEngineParams({
    logTime,
    logPrefix,
    throwOnBroadcastFailure,
    suppressDefaultSyncAdvertisements,
    syncConfiguration: parsedSyncConfig,
    advertiser: passiveAdvertiser
  });
`;

  // For each Topic Manager in the deployment-info.json
  let topicIndex = 0;
  for (const [name, pathToTm] of Object.entries(info.topicManagers || {})) {
    const importName = `tm_${topicIndex++}`;
    // Adjust path so it’s importable from inside the container
    const pathToTmInContainer = pathToTm.replace('/backend', '');
    imports += `import ${importName} from ${JSON.stringify(pathToTmInContainer)}\n`;
    mainFunction += `  server.configureTopicManager(${JSON.stringify(name)}, new ${importName}());\n`;
  }

  // For each Lookup Service in the deployment-info.json
  let lookupIndex = 0;
  for (const [name, lsConfig] of Object.entries(info.lookupServices || {})) {
    const importName = `lsf_${lookupIndex++}`;
    const pathToLsInContainer = lsConfig.serviceFactory.replace('/backend', '');
    imports += `import ${importName} from ${JSON.stringify(pathToLsInContainer)}\n`;
    if (lsConfig.hydrateWith === 'mongo') {
      mainFunction += `  server.configureLookupServiceWithMongo(${JSON.stringify(name)}, ${importName});\n`;
    } else if (lsConfig.hydrateWith === 'knex') {
      mainFunction += `  server.configureLookupServiceWithKnex(${JSON.stringify(name)}, ${importName});\n`;
    } else {
      // If neither mongo nor knex is specified, assume a direct factory
      mainFunction += `  server.configureLookupService(${JSON.stringify(name)}, ${importName}());\n`;
    }
  }

  // Conclude
  mainFunction += `
  server.configureHealth({
    contextProvider: async () => ({
      serviceType: 'cars-project-backend',
      hostingUrl: process.env.HOSTING_URL,
      network: process.env.NETWORK,
      publicDiscoveryRoot,
      gaspSyncEnabled: process.env.GASP_SYNC === 'true',
      topicManagers: [...${topicManagerNames}, ...(publicDiscoveryRoot ? ['tm_ship', 'tm_slap'] : [])],
      lookupServices: [...${lookupServiceNames}, ...(publicDiscoveryRoot ? ['ls_ship', 'ls_slap'] : [])]
    })
  });
  // A designated public root serves the shared SHIP/SLAP state for SDK
  // bootstrap compatibility. Its passive advertiser above keeps all
  // advertisement authorship in the centralized controller.
  await server.configureEngine(publicDiscoveryRoot);
  await server.start();${modern ? `
  // PID 1 receives signals directly. Keep active requests through shutdown.
  const close = () => {
    void server.close().catch(() => {
      console.error('Overlay shutdown failed');
      process.exitCode = 1;
    });
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);` : ''}
};

main()`;

  // Return the entire file as a string
  return imports + mainFunction;
}

/**
 * generatePackageJson:
 * Produces a minimal package.json so the container can install dependencies
 * (including overlay-express) at build time.
 */
export function generatePackageJson(backendDependencies: Record<string, string>) {
  const packageJsonContent = {
    "name": "overlay-express-dev",
    "version": "1.0.0",
    "description": "",
    "type": "module",
    "main": "index.ts",
    "scripts": {
      "start": "tsx index.ts"
    },
    "keywords": [],
    "author": "",
    "license": "ISC",
    "dependencies": {
      "@bsv/overlay-express": "2.6.0",
      "@bsv/sdk": "2.8.8",
      "mysql2": "^3.11.5",
      "tsx": "^4.19.2",
      "chalk": "^5.3.0",
      // Application pins must survive generation: its overlay may require
      // SDK exports that are absent from an older platform default.
      ...backendDependencies
    },
    "devDependencies": {
      "@types/node": "^22.10.1"
    }
  };
  return packageJsonContent;
}

/**
 * generateDockerfile:
 * Produces a Dockerfile for building the backend environment
 * with optional contract artifacts if "enableContracts" is true.
 */
export function generateDockerfile(enableContracts: boolean, modern = false) {
  let file = `FROM docker.io/node:22.23.4-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914
WORKDIR /app
COPY ./package.json .
RUN npm i
RUN node --input-type=module -e "await import('@bsv/overlay-express')"
COPY ./index.ts .
COPY ./safe-access-logger.cjs .
COPY ./tsconfig.json .
COPY ./wait-for-services.sh /wait-for-services.sh
RUN chmod +x /wait-for-services.sh
USER node`
  if (enableContracts) {
    file += `
COPY ./artifacts ./artifacts`
  }
  file += `
COPY ./src ./src

EXPOSE 8080
CMD ["/wait-for-services.sh", "mysql", "3306", "mongo", "27017", ${modern ? '"node", "--import", "tsx", "index.ts"' : '"npm", "run", "start"'}]`;
  return file;
}

/**
 * generateTsConfig:
 * Just a minimal tsconfig enabling decorators as required by overlay.
 */
export function generateTsConfig() {
  return `{
  "compilerOptions": {
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true
  }
}`;
}

/**
 * generateWaitScript:
 * A script that waits for MySQL and Mongo containers to come up
 * before starting the Node process.
 */
export function generateWaitScript() {
  return `#!/bin/sh

set -e

if [ "\${SAFE_REQUEST_LOGGING:-false}" = "true" ]; then
  export NODE_OPTIONS="--require=/app/safe-access-logger.cjs \${NODE_OPTIONS:-}"
fi

host1="\${MYSQL_WAIT_HOST:-\${1:-mysql}}"
port1="\${MYSQL_WAIT_PORT:-\${2:-3306}}"
host2="\${MONGO_WAIT_HOST:-\${3:-mongo}}"
port2="\${MONGO_WAIT_PORT:-\${4:-27017}}"
shift 4

echo "Waiting for $host1:$port1..."
while ! nc -z $host1 $port1; do
  sleep 1
done
echo "$host1:$port1 is up"

echo "Waiting for $host2:$port2..."
while ! nc -z $host2 $port2; do
  sleep 1
done
echo "$host2:$port2 is up"

exec "$@"`
}

export function generateSafeAccessLoggerCjs() {
  return `'use strict';

if (process.env.CARS_CENTRALIZED_ADVERTISEMENTS === 'true') {
  // Existing images still read SERVER_PRIVATE_KEY in index.ts. Supply a
  // process-local authentication key without persisting it in Kubernetes.
  process.env.SERVER_PRIVATE_KEY = require('crypto').randomBytes(32).toString('hex');
}

if (process.env.SAFE_REQUEST_LOGGING === 'true') {
  const { createRequire } = require('module');
  const appRequire = createRequire('/app/index.ts');
  const crypto = require('crypto');
  const dns = require('dns').promises;
  const http = require('http');
  const https = require('https');
  const net = require('net');
  const express = appRequire('express');
  const { PushDrop, Transaction, Utils } = appRequire('@bsv/sdk');
  const normalizeDeniedDomain = (value) => {
    let normalized = String(value || '').trim().toLowerCase();
    while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    return normalized;
  };
  const deniedDiscoveryDomains = new Set(
    String(process.env.CARS_BANNED_AD_DOMAINS || '')
      .split(',')
      .map(normalizeDeniedDomain)
      .filter(Boolean)
  );
  const discoveryCapabilityKey = (protocol, domain, capability) =>
    protocol + '|' + normalizeDeniedDomain(domain) + '|' + String(capability || '').trim();
  const deniedDiscoveryCapabilities = new Set(
    String(process.env.CARS_BANNED_AD_CAPABILITIES || '')
      .split(',')
      .map(value => {
        const parts = value.split('|');
        if (parts.length < 3 || (parts[0] !== 'SHIP' && parts[0] !== 'SLAP')) return '';
        return discoveryCapabilityKey(parts[0], parts[1], parts.slice(2).join('|'));
      })
      .filter(Boolean)
  );
  const isDeniedDiscoveryCapability = (protocol, domain, capability) => {
    const normalizedDomain = normalizeDeniedDomain(domain);
    return deniedDiscoveryDomains.has(normalizedDomain) || deniedDiscoveryCapabilities.has(
      discoveryCapabilityKey(protocol, normalizedDomain, capability)
    );
  };
  const preferredDiscoveryIdentityKey = String(
    process.env.CARS_DISCOVERY_PREFERRED_IDENTITY_KEY || ''
  ).trim();

  if (deniedDiscoveryDomains.size > 0 || deniedDiscoveryCapabilities.size > 0) {
    try {
      const { Engine } = appRequire('@bsv/overlay');
      const { SHIPStorage, SLAPStorage } = appRequire('@bsv/overlay-discovery-services');
      if (Engine && Engine.prototype && !Engine.prototype.__carsDiscoveryDenylistPatched) {
        const originalSubmit = Engine.prototype.submit;
        Engine.prototype.__carsDiscoveryDenylistPatched = true;
        Engine.prototype.submit = async function carsDiscoveryDenylistSubmit(taggedBEEF, ...rest) {
          try {
            if (taggedBEEF && Array.isArray(taggedBEEF.beef) && Array.isArray(taggedBEEF.topics)) {
              const transaction = Transaction.fromBEEF(taggedBEEF.beef);
              const blockedTopics = new Set();
              for (const output of transaction.outputs) {
                try {
                  const decoded = PushDrop.decode(output.lockingScript);
                  if (decoded.fields.length < 4) continue;
                  const protocol = Utils.toUTF8(decoded.fields[0]);
                  if (protocol !== 'SHIP' && protocol !== 'SLAP') continue;
                  const domain = normalizeDeniedDomain(Utils.toUTF8(decoded.fields[2]));
                  const capability = Utils.toUTF8(decoded.fields[3]);
                  if (isDeniedDiscoveryCapability(protocol, domain, capability)) {
                    blockedTopics.add(protocol === 'SHIP' ? 'tm_ship' : 'tm_slap');
                  }
                } catch {
                  // Normal topic managers retain responsibility for non-ad outputs.
                }
              }
              if (blockedTopics.size > 0) {
                const originalTopics = taggedBEEF.topics.map(String);
                const filteredTopics = originalTopics.filter(topic => !blockedTopics.has(topic));
                console.log('CARS_DISCOVERY_DENYLIST ' + JSON.stringify({
                  txid: transaction.id('hex'),
                  blockedTopics: [...blockedTopics].sort(),
                  filteredTopics
                }));
                if (filteredTopics.length === 0) {
                  const steak = {};
                  for (const topic of originalTopics) {
                    if (blockedTopics.has(topic)) {
                      steak[topic] = { outputsToAdmit: [], coinsToRetain: [], coinsRemoved: [] };
                    }
                  }
                  return steak;
                }
                taggedBEEF = { ...taggedBEEF, topics: filteredTopics };
              }
            }
          } catch (error) {
            console.error('CARS_DISCOVERY_DENYLIST inspect failed', error);
          }
          return originalSubmit.call(this, taggedBEEF, ...rest);
        };
      }

      const patchDiscoveryStorage = (StorageClass, methodName, protocol) => {
        const prototype = StorageClass && StorageClass.prototype;
        const marker = '__carsDiscovery' + protocol + 'StoragePatched';
        if (!prototype || prototype[marker] || typeof prototype[methodName] !== 'function') return;
        const originalStore = prototype[methodName];
        prototype[marker] = true;
        prototype[methodName] = async function carsDiscoveryDenylistStore(
          txid, outputIndex, identityKey, domain, advertisedName
        ) {
          const normalizedDomain = normalizeDeniedDomain(domain);
          if (isDeniedDiscoveryCapability(protocol, normalizedDomain, advertisedName)) {
            console.log('CARS_DISCOVERY_DENYLIST_STORAGE ' + JSON.stringify({
              protocol, txid, outputIndex, domain: normalizedDomain, advertisedName
            }));
            return;
          }
          const collection = protocol === 'SHIP' ? this.shipRecords : this.slapRecords;
          const capabilityField = protocol === 'SHIP' ? 'topic' : 'service';
          if (collection) {
            const capabilityFilter = { domain, [capabilityField]: advertisedName };
            if (identityKey === preferredDiscoveryIdentityKey) {
              await collection.deleteMany({
                ...capabilityFilter,
                identityKey: { $ne: preferredDiscoveryIdentityKey }
              });
            } else if (preferredDiscoveryIdentityKey && await collection.findOne({
              ...capabilityFilter,
              identityKey: preferredDiscoveryIdentityKey
            })) {
              console.log('CARS_DISCOVERY_DUPLICATE rejected in favor of the controller identity');
              return;
            } else {
              await collection.deleteMany({
                ...capabilityFilter,
                identityKey: { $ne: identityKey }
              });
            }
          }
          return originalStore.call(this, txid, outputIndex, identityKey, domain, advertisedName);
        };
      };

      patchDiscoveryStorage(SHIPStorage, 'storeSHIPRecord', 'SHIP');
      patchDiscoveryStorage(SLAPStorage, 'storeSLAPRecord', 'SLAP');
      console.log('CARS_DISCOVERY_DENYLIST installed for ' + JSON.stringify({
        domains: [...deniedDiscoveryDomains].sort(),
        capabilities: [...deniedDiscoveryCapabilities].sort()
      }));
    } catch (error) {
      console.error('CARS_DISCOVERY_DENYLIST failed to install', error);
    }
  }

  if (!express.application.__carsSafeAccessPatched) {
    express.application.__carsSafeAccessPatched = true;
    const originalUse = express.application.use;
    const lookupCache = new Map();

    const parseNonNegativeInt = (name, fallback) => {
      const parsed = Number.parseInt(process.env[name] || '', 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
    };

    const lookupDedupeEnabled = process.env.SAFE_LOOKUP_DEDUPE !== 'false';
    const lookupCacheEnabled = process.env.SAFE_LOOKUP_CACHE !== 'false';
    const lookupCacheTtlMs = parseNonNegativeInt('SAFE_LOOKUP_CACHE_TTL_MS', 5 * 60 * 1000);
    const lookupCacheMaxEntries = parseNonNegativeInt('SAFE_LOOKUP_CACHE_MAX_ENTRIES', 256);
    const lookupCacheMaxBodyBytes = parseNonNegativeInt('SAFE_LOOKUP_CACHE_MAX_BODY_BYTES', 8 * 1024 * 1024);
    const lookupMutationMaxBodyBytes = parseNonNegativeInt('SAFE_LOOKUP_MUTATION_MAX_BODY_BYTES', 64 * 1024 * 1024);
    const publicDiscoveryRoot = process.env.CARS_PUBLIC_DISCOVERY_ROOT === 'true';
    const discoveryProbeTimeoutMs = parseNonNegativeInt('CARS_DISCOVERY_PROBE_TIMEOUT_MS', 1500);
    const discoveryLiveTtlMs = parseNonNegativeInt('CARS_DISCOVERY_LIVE_TTL_MS', 60 * 1000);
    const discoveryDeadTtlMs = parseNonNegativeInt('CARS_DISCOVERY_DEAD_TTL_MS', 30 * 1000);
    const discoveryLookupCacheTtlMs = parseNonNegativeInt('CARS_DISCOVERY_LOOKUP_CACHE_TTL_MS', 30 * 1000);
    const discoveryProbeConcurrency = Math.max(1, parseNonNegativeInt('CARS_DISCOVERY_PROBE_CONCURRENCY', 8));
    const discoveryProbeCache = new Map();
    const discoveryProbeInflight = new Map();

    const byteLength = (value) => {
      if (value == null) return 0;
      if (Buffer.isBuffer(value)) return value.length;
      if (typeof value === 'string') return Buffer.byteLength(value);
      try {
        return Buffer.byteLength(JSON.stringify(value));
      } catch {
        return 0;
      }
    };

    const stableJson = (value) => {
      const normalize = (input) => {
        if (!input || typeof input !== 'object') return input;
        if (Array.isArray(input)) return input.map(normalize);
        return Object.keys(input).sort().reduce((result, key) => {
          result[key] = normalize(input[key]);
          return result;
        }, {});
      };
      try {
        return JSON.stringify(normalize(value));
      } catch {
        return '';
      }
    };

    const hashValue = (value) => {
      const json = stableJson(value);
      return json ? crypto.createHash('sha256').update(json).digest('hex') : undefined;
    };

    const discoveryService = (body) => body && (
      body.service || body.lookupService || body.serviceName
    );

    const isDiscoveryLookup = (body) => publicDiscoveryRoot && (
      discoveryService(body) === 'ls_ship' || discoveryService(body) === 'ls_slap'
    );

    const normalizeDiscoveryDomain = (domain) => {
      const url = new URL(String(domain));
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('Advertisement domain must use HTTP or HTTPS');
      }
      url.username = '';
      url.password = '';
      url.hash = '';
      url.search = '';
      return url.toString().replace(/\\\/$/, '');
    };

    const mapWithConcurrency = async (items, limit, callback) => {
      const results = new Array(items.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
          const index = cursor;
          cursor += 1;
          results[index] = await callback(items[index], index);
        }
      });
      await Promise.all(workers);
      return results;
    };

    const isPublicProbeAddress = (address) => {
      const family = net.isIP(address);
      if (family === 4) {
        const octets = address.split('.').map(Number);
        const [a, b] = octets;
        return !(
          a === 0 || a === 10 || a === 127 ||
          (a === 100 && b >= 64 && b <= 127) ||
          (a === 169 && b === 254) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && (b === 0 || b === 168)) ||
          (a === 198 && (b === 18 || b === 19 || b === 51)) ||
          (a === 203 && b === 0) || a >= 224
        );
      }
      if (family === 6) {
        const normalized = address.toLowerCase();
        return !(
          normalized === '::' || normalized === '::1' ||
          normalized.startsWith('fc') || normalized.startsWith('fd') ||
          normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
          normalized.startsWith('fea') || normalized.startsWith('feb') ||
          normalized.startsWith('ff') || normalized.startsWith('2001:db8:') ||
          normalized.startsWith('::ffff:')
        );
      }
      return false;
    };

    const fetchPublicInventory = async (endpoint) => {
      const hostname = endpoint.hostname.toLowerCase();
      if (
        hostname === 'localhost' || hostname.endsWith('.local') ||
        hostname.endsWith('.internal') || hostname.endsWith('.cluster.local')
      ) throw new Error('Discovery probes require a public hostname');
      const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
      const target = addresses.find(candidate => isPublicProbeAddress(candidate.address));
      if (!target) throw new Error('Discovery hostname has no public address');

      return new Promise((resolve, reject) => {
        const transport = endpoint.protocol === 'https:' ? https : http;
        const request = transport.request(endpoint, {
          method: 'GET',
          headers: { accept: 'application/json' },
          lookup: (_hostname, options, callback) => {
            if (options && options.all) callback(null, [target]);
            else callback(null, target.address, target.family);
          }
        }, response => {
          if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
            response.resume();
            resolve(undefined);
            return;
          }
          const chunks = [];
          let bytes = 0;
          response.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 256 * 1024) {
              request.destroy(new Error('Discovery inventory response is too large'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (error) {
              reject(error);
            }
          });
        });
        request.setTimeout(discoveryProbeTimeoutMs, () => {
          request.destroy(new Error('Discovery inventory probe timed out'));
        });
        request.on('error', reject);
        request.end();
      });
    };

    const probeDiscoveryCapability = async (descriptor) => {
      const key = stableJson([descriptor.protocol, descriptor.domain, descriptor.capability]);
      if (isDeniedDiscoveryCapability(
        descriptor.protocol,
        descriptor.domain,
        descriptor.capability
      )) return false;
      const now = Date.now();
      const cached = discoveryProbeCache.get(key);
      if (cached && cached.expiresAt > now) return cached.live;
      const inflight = discoveryProbeInflight.get(key);
      if (inflight) return inflight;

      const probe = (async () => {
        const path = descriptor.protocol === 'SHIP'
          ? '/listTopicManagers'
          : '/listLookupServiceProviders';
        let live = false;
        try {
          const inventory = await fetchPublicInventory(new URL(path, descriptor.domain));
          live = Boolean(
            inventory && typeof inventory === 'object' &&
            Object.prototype.hasOwnProperty.call(inventory, descriptor.capability)
          );
        } catch {
          live = false;
        }
        discoveryProbeCache.set(key, {
          live,
          expiresAt: Date.now() + (live ? discoveryLiveTtlMs : discoveryDeadTtlMs)
        });
        return live;
      })().finally(() => discoveryProbeInflight.delete(key));
      discoveryProbeInflight.set(key, probe);
      return probe;
    };

    const parseDiscoveryOutput = (item, expectedProtocol, index) => {
      try {
        const beef = Array.isArray(item && item.beef)
          ? item.beef
          : Array.from(Buffer.from((item && item.beef && item.beef.data) || []));
        const outputIndex = Number(item && item.outputIndex);
        if (!beef.length || !Number.isInteger(outputIndex) || outputIndex < 0) return undefined;
        const transaction = Transaction.fromBEEF(beef);
        const output = transaction.outputs[outputIndex];
        if (!output) return undefined;
        const decoded = PushDrop.decode(output.lockingScript);
        if (decoded.fields.length < 4) return undefined;
        const protocol = Utils.toUTF8(decoded.fields[0]);
        if (protocol !== expectedProtocol) return undefined;
        const domain = normalizeDiscoveryDomain(Utils.toUTF8(decoded.fields[2]));
        const capability = Utils.toUTF8(decoded.fields[3]);
        return {
          item,
          index,
          protocol,
          domain,
          capability,
          blockHeight: transaction.merklePath?.blockHeight ?? -1,
          txid: transaction.id('hex'),
          outputIndex
        };
      } catch {
        return undefined;
      }
    };

    const compareDiscoveryOutput = (left, right) => {
      if (left.blockHeight !== right.blockHeight) return right.blockHeight - left.blockHeight;
      const txidOrder = right.txid.localeCompare(left.txid);
      if (txidOrder) return txidOrder;
      return right.outputIndex - left.outputIndex;
    };

    const filterDiscoveryLookupPayload = async (buffer, service) => {
      if (!publicDiscoveryRoot || !buffer || buffer.length > lookupMutationMaxBodyBytes) return undefined;
      const expectedProtocol = service === 'ls_ship' ? 'SHIP' : service === 'ls_slap' ? 'SLAP' : undefined;
      if (!expectedProtocol) return undefined;
      const parsed = JSON.parse(buffer.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') return undefined;
      const outputKey = ['outputs', 'results', 'outputList'].find(key => Array.isArray(parsed[key]));
      if (!outputKey) return undefined;
      const original = parsed[outputKey];
      const groups = new Map();
      let unreadable = 0;
      for (let index = 0; index < original.length; index += 1) {
        const descriptor = parseDiscoveryOutput(original[index], expectedProtocol, index);
        if (!descriptor) {
          unreadable += 1;
          continue;
        }
        const key = stableJson([descriptor.protocol, descriptor.domain, descriptor.capability]);
        const group = groups.get(key) || [];
        group.push(descriptor);
        groups.set(key, group);
      }
      const grouped = [...groups.values()];
      const evaluated = await mapWithConcurrency(grouped, discoveryProbeConcurrency, async group => ({
        group,
        live: await probeDiscoveryCapability(group[0])
      }));
      const winners = [];
      let unavailable = 0;
      let duplicates = 0;
      for (const { group, live } of evaluated) {
        if (!live) {
          unavailable += group.length;
          continue;
        }
        group.sort(compareDiscoveryOutput);
        winners.push(group[0]);
        duplicates += Math.max(0, group.length - 1);
      }
      winners.sort((left, right) => left.index - right.index);
      parsed[outputKey] = winners.map(winner => winner.item);
      const body = Buffer.from(JSON.stringify(parsed));
      return {
        body,
        originalOutputCount: original.length,
        dedupedOutputCount: winners.length,
        originalBytes: buffer.length,
        dedupedBytes: body.length,
        unavailableOutputCount: unavailable,
        duplicateOutputCount: duplicates,
        unreadableOutputCount: unreadable
      };
    };

    const emptyDiscoveryLookupPayload = (buffer) => {
      try {
        const parsed = JSON.parse(buffer.toString('utf8'));
        const outputKey = ['outputs', 'results', 'outputList'].find(key => Array.isArray(parsed && parsed[key]));
        if (!outputKey) return undefined;
        const originalOutputCount = parsed[outputKey].length;
        parsed[outputKey] = [];
        const body = Buffer.from(JSON.stringify(parsed));
        return {
          body,
          originalOutputCount,
          dedupedOutputCount: 0,
          originalBytes: buffer.length,
          dedupedBytes: body.length,
          unavailableOutputCount: originalOutputCount,
          duplicateOutputCount: 0,
          unreadableOutputCount: 0
        };
      } catch {
        return undefined;
      }
    };

    const lookupRequestKey = (req, body) => {
      if (!body || typeof body !== 'object') return undefined;
      return hashValue({
        method: req.method,
        route: '/lookup',
        service: body.service || body.lookupService || body.serviceName,
        query: body.query,
        body
      });
    };

    const firstIp = (req) => {
      const forwarded = req.headers && req.headers['x-forwarded-for'];
      if (Array.isArray(forwarded)) return String(forwarded[0]).split(',')[0].trim();
      if (forwarded) return String(forwarded).split(',')[0].trim();
      return req.ip || (req.socket && req.socket.remoteAddress);
    };

    const countLookupOutputs = (parsed) => {
      if (Array.isArray(parsed)) return parsed.length;
      if (Array.isArray(parsed && parsed.outputs)) return parsed.outputs.length;
      if (Array.isArray(parsed && parsed.results)) return parsed.results.length;
      if (Array.isArray(parsed && parsed.outputList)) return parsed.outputList.length;
      return undefined;
    };

    const dedupeArray = (items) => {
      const seen = new Set();
      const deduped = [];
      for (const item of items) {
        const key = stableJson(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }
      return deduped;
    };

    const dedupeLookupPayload = (buffer) => {
      if (!lookupDedupeEnabled || !buffer || buffer.length > lookupMutationMaxBodyBytes) return undefined;
      const text = buffer.toString('utf8').trim();
      if (!text || (text[0] !== '[' && text[0] !== '{')) return undefined;

      try {
        const parsed = JSON.parse(text);
        const originalOutputCount = countLookupOutputs(parsed);
        let dedupedOutputCount = originalOutputCount;
        let changed = false;

        if (Array.isArray(parsed)) {
          const deduped = dedupeArray(parsed);
          changed = deduped.length !== parsed.length;
          dedupedOutputCount = deduped.length;
          if (!changed) return undefined;
          const body = Buffer.from(JSON.stringify(deduped));
          return { body, originalOutputCount, dedupedOutputCount, originalBytes: buffer.length, dedupedBytes: body.length };
        }

        if (!parsed || typeof parsed !== 'object') return undefined;
        for (const key of ['outputs', 'results', 'outputList']) {
          if (!Array.isArray(parsed[key])) continue;
          const originalLength = parsed[key].length;
          const deduped = dedupeArray(parsed[key]);
          if (deduped.length !== originalLength) {
            parsed[key] = deduped;
            changed = true;
          }
        }

        if (!changed) return undefined;
        dedupedOutputCount = countLookupOutputs(parsed);
        const body = Buffer.from(JSON.stringify(parsed));
        return { body, originalOutputCount, dedupedOutputCount, originalBytes: buffer.length, dedupedBytes: body.length };
      } catch {
        return undefined;
      }
    };

    const collectResponseInfo = (bytes, chunks, truncated, dedupeInfo) => {
      const info = { bytes };
      if (dedupeInfo) {
        info.originalOutputCount = dedupeInfo.originalOutputCount;
        info.outputCount = dedupeInfo.dedupedOutputCount;
        info.dedupedResponseBytes = dedupeInfo.dedupedBytes;
        info.originalResponseBytes = dedupeInfo.originalBytes;
        info.unavailableOutputCount = dedupeInfo.unavailableOutputCount;
        info.duplicateOutputCount = dedupeInfo.duplicateOutputCount;
        info.unreadableOutputCount = dedupeInfo.unreadableOutputCount;
      }
      if (truncated) return info;
      const text = Buffer.concat(chunks.map((chunk) => (
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      ))).toString('utf8');

      try {
        const parsed = JSON.parse(text);
        info.outputCount = info.outputCount ?? countLookupOutputs(parsed);
      } catch {
        // Response bodies are intentionally not logged.
      }
      return info;
    };

    const safeAccessMiddleware = (req, res, next) => {
      const route = (req.path || req.originalUrl || '').split('?')[0];
      if (route !== '/lookup' && route !== '/submit') return next();

      const started = Date.now();
      let lookupCacheHit = false;
      const bodyAtStart = req.body && typeof req.body === 'object' ? req.body : undefined;
      const cacheKeyAtStart = route === '/lookup' ? lookupRequestKey(req, bodyAtStart) : undefined;
      const responseCaptureLimit = Math.max(2 * 1024 * 1024, Math.min(lookupCacheMaxBodyBytes, lookupMutationMaxBodyBytes));
      let responseBytes = 0;
      let responseCaptureBytes = 0;
      let responseTruncated = false;
      let sawWrite = false;
      let dedupeInfo;
      let cacheableResponseBody;
      let cacheableContentType;
      const responseChunks = [];
      const originalWrite = res.write;
      const originalEnd = res.end;
      const captureChunk = (chunk, encoding) => {
        if (!chunk) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : undefined);
        responseBytes += buffer.length;
        if (responseCaptureBytes >= responseCaptureLimit) {
          responseTruncated = true;
          return;
        }
        const remaining = responseCaptureLimit - responseCaptureBytes;
        if (buffer.length > remaining) {
          responseChunks.push(buffer.subarray(0, remaining));
          responseCaptureBytes += remaining;
          responseTruncated = true;
        } else {
          responseChunks.push(buffer);
          responseCaptureBytes += buffer.length;
        }
      };

      res.write = function patchedWrite(chunk, encoding, callback) {
        sawWrite = true;
        captureChunk(chunk, encoding);
        return originalWrite.call(this, chunk, encoding, callback);
      };

      const finishEnd = (context, chunk, encoding, callback, discoveryInfo) => {
        let outgoingChunk = chunk;
        if (route === '/lookup' && !sawWrite && chunk && res.statusCode >= 200 && res.statusCode < 300 && !res.getHeader('content-encoding')) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : undefined);
          const deduped = discoveryInfo || dedupeLookupPayload(buffer);
          if (deduped) {
            dedupeInfo = deduped;
            outgoingChunk = deduped.body;
            if (res.getHeader('content-length')) res.setHeader('Content-Length', String(deduped.body.length));
            res.setHeader('X-CARS-Lookup-Deduped', 'true');
            if (discoveryInfo) res.setHeader('X-CARS-Discovery-Filtered', 'true');
            if (deduped.originalOutputCount !== undefined) res.setHeader('X-CARS-Lookup-Original-Count', String(deduped.originalOutputCount));
            if (deduped.dedupedOutputCount !== undefined) res.setHeader('X-CARS-Lookup-Output-Count', String(deduped.dedupedOutputCount));
            if (deduped.unavailableOutputCount !== undefined) res.setHeader('X-CARS-Discovery-Unavailable-Count', String(deduped.unavailableOutputCount));
            if (deduped.duplicateOutputCount !== undefined) res.setHeader('X-CARS-Discovery-Duplicate-Count', String(deduped.duplicateOutputCount));
          }

          const outgoingBuffer = Buffer.isBuffer(outgoingChunk) ? outgoingChunk : Buffer.from(String(outgoingChunk), typeof encoding === 'string' ? encoding : undefined);
          const contentType = String(res.getHeader('content-type') || 'application/json; charset=utf-8');
          if (lookupCacheEnabled && outgoingBuffer.length <= lookupCacheMaxBodyBytes && contentType.toLowerCase().includes('json')) {
            cacheableResponseBody = Buffer.from(outgoingBuffer);
            cacheableContentType = contentType;
          }
        }

        captureChunk(outgoingChunk, encoding);
        return originalEnd.call(context, outgoingChunk, encoding, callback);
      };

      res.end = function patchedEnd(chunk, encoding, callback) {
        if (typeof chunk === 'function') {
          callback = chunk;
          chunk = undefined;
          encoding = undefined;
        } else if (typeof encoding === 'function') {
          callback = encoding;
          encoding = undefined;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (
          route === '/lookup' && isDiscoveryLookup(body) && !sawWrite && chunk &&
          res.statusCode >= 200 && res.statusCode < 300 && !res.getHeader('content-encoding')
        ) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : undefined);
          const context = this;
          void filterDiscoveryLookupPayload(buffer, discoveryService(body))
            .then(filtered => finishEnd(context, chunk, encoding, callback, filtered || emptyDiscoveryLookupPayload(buffer)))
            .catch(error => {
              console.error('CARS_DISCOVERY_FILTER ' + JSON.stringify({
                ts: new Date().toISOString(),
                service: discoveryService(body),
                error: String(error && error.message || error).slice(0, 500)
              }));
              finishEnd(context, chunk, encoding, callback, emptyDiscoveryLookupPayload(buffer));
            });
          return this;
        }
        return finishEnd(this, chunk, encoding, callback);
      };

      res.on('finish', () => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const query = body.query && typeof body.query === 'object' ? body.query : undefined;
        const responseInfo = collectResponseInfo(responseBytes, responseChunks, responseTruncated, dedupeInfo);
        const cacheTtlMs = isDiscoveryLookup(body) ? discoveryLookupCacheTtlMs : lookupCacheTtlMs;
        if (route === '/lookup' && lookupCacheEnabled && !lookupCacheHit && cacheableResponseBody && res.statusCode >= 200 && res.statusCode < 300 && cacheTtlMs > 0 && lookupCacheMaxEntries > 0) {
          const cacheKey = lookupRequestKey(req, body);
          if (cacheKey) {
            lookupCache.set(cacheKey, {
              body: cacheableResponseBody,
              contentType: cacheableContentType,
              statusCode: res.statusCode,
              expiresAt: Date.now() + cacheTtlMs
            });
            while (lookupCache.size > lookupCacheMaxEntries) {
              const oldestKey = lookupCache.keys().next().value;
              lookupCache.delete(oldestKey);
            }
          }
        }
        const record = {
          source: 'cars-safe-access',
          ts: new Date().toISOString(),
          method: req.method,
          route,
          remote: firstIp(req),
          userAgent: String((req.headers && req.headers['user-agent']) || '').slice(0, 120),
          requestBytes: Number(req.headers && req.headers['content-length']) || byteLength(body),
          statusCode: res.statusCode,
          durationMs: Date.now() - started,
          responseBytes: responseInfo.bytes
        };

        if (route === '/lookup') {
          record.service = body.service || body.lookupService || body.serviceName;
          record.queryKeys = query ? Object.keys(query).sort() : [];
          record.queryHash = query ? hashValue(query) : undefined;
          record.queryBytes = query ? byteLength(query) : 0;
          record.outputCount = responseInfo.outputCount;
          record.originalOutputCount = responseInfo.originalOutputCount;
          record.originalResponseBytes = responseInfo.originalResponseBytes;
          record.dedupedResponseBytes = responseInfo.dedupedResponseBytes;
          record.unavailableOutputCount = responseInfo.unavailableOutputCount;
          record.duplicateOutputCount = responseInfo.duplicateOutputCount;
          record.unreadableOutputCount = responseInfo.unreadableOutputCount;
          record.lookupCacheHit = lookupCacheHit;
        } else if (route === '/submit') {
          const topics = Array.isArray(body.topics) ? body.topics : (body.topic ? [body.topic] : []);
          record.topics = topics.map((topic) => String(topic)).sort();
          record.topicCount = topics.length;
          record.bodyBytes = byteLength(body);
          record.includesOffChainValues = Boolean(body.offChainValues || body.offChain);
        }

        console.log('CARS_SAFE_ACCESS ' + JSON.stringify(record));
      });

      if (lookupCacheEnabled && cacheKeyAtStart) {
        const cached = lookupCache.get(cacheKeyAtStart);
        if (cached && cached.expiresAt > Date.now()) {
          lookupCacheHit = true;
          res.setHeader('X-CARS-Lookup-Cache', 'hit');
          res.setHeader('Content-Type', cached.contentType || 'application/json; charset=utf-8');
          res.status(cached.statusCode).send(cached.body);
          return;
        }
        if (cached) lookupCache.delete(cacheKeyAtStart);
      }

      next();
    };

    express.application.use = function patchedUse(...args) {
      if (!this.__carsSafeAccessMiddlewareInstalled) {
        this.__carsSafeAccessMiddlewareInstalled = true;
        originalUse.call(this, safeAccessMiddleware);
      }
      return originalUse.apply(this, args);
    };

    console.log('CARS_SAFE_ACCESS instrumentation installed');
  }
}
`;
}

/** Convert an immutable legacy project entry point to the native thin mode. */
export function generateCentralizedAdvertisementsIndexTs(source: string): string {
  const marker = 'CARS_NODE_CENTRALIZED_ADVERTISEMENTS';
  if (source.includes(marker) || /server\.configureEngine\(\s*false\s*\)/.test(source)) {
    return source;
  }
  const configureEngine = /^(\s*)await server\.configureEngine\(\s*\);?\s*$/m;
  const match = source.match(configureEngine);
  if (!match) {
    throw new Error('Legacy backend index does not contain await server.configureEngine()');
  }
  const indent = match[1];
  const imports = "import { PushDrop as CARSNodePushDrop, Utils as CARSNodeUtils } from '@bsv/sdk'\n";
  const replacement = `${indent}// ${marker}: migration shim for immutable legacy images.
${indent}const carsNodePassiveAdvertiser = {
${indent}  createAdvertisements: async () => { throw new Error('Advertisements are managed by the CARS node'); },
${indent}  findAllAdvertisements: async () => [],
${indent}  revokeAdvertisements: async () => { throw new Error('Advertisements are managed by the CARS node'); },
${indent}  parseAdvertisement: (outputScript: any) => {
${indent}    const decoded = CARSNodePushDrop.decode(outputScript);
${indent}    const protocol = CARSNodeUtils.toUTF8(decoded.fields[0]);
${indent}    if (decoded.fields.length < 4 || (protocol !== 'SHIP' && protocol !== 'SLAP')) {
${indent}      throw new Error('Invalid SHIP/SLAP advertisement');
${indent}    }
${indent}    return {
${indent}      protocol,
${indent}      identityKey: CARSNodeUtils.toHex(decoded.fields[1]),
${indent}      domain: CARSNodeUtils.toUTF8(decoded.fields[2]),
${indent}      topicOrService: CARSNodeUtils.toUTF8(decoded.fields[3])
${indent}    };
${indent}  }
${indent}};
${indent}server.configureEngineParams({ advertiser: carsNodePassiveAdvertiser });
${indent}await server.configureEngine(false);
${indent}if (server.engine) {
${indent}  server.engine.syncAdvertisements = async () => {};
${indent}}`;
  return imports + source.replace(configureEngine, replacement);
}
