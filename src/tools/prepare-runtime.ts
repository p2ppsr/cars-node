import Knex from 'knex';
import { MongoClient } from 'mongodb';
import db from '../db';
import { advisoryDb } from '../advisory-db';
import { MySqlLeaderLease } from '../advertisements/leader';
import { normalizeProjectNetwork } from '../network';
import { backgroundMaintenance } from '../background-maintenance';
import { assertControlReady, prepareControlUpgrade, requiredChanges } from '../compat/control';
import { prepareDiscoveryBridge } from '../compat/discovery';

/** Offline operator command for a backed-up, write-fenced controller. */
async function main() {
  const mode = process.argv[2];
  if (!['--check', '--apply'].includes(mode) || process.argv.length !== 3) {
    throw new Error('Specify --check or --apply');
  }
  const network = normalizeProjectNetwork(process.env.ADVERTISEMENT_NETWORK || 'mainnet');
  const { ADVERTISEMENT_KNEX_URL: sqlUrl, ADVERTISEMENT_MONGO_URL: mongoUrl } = process.env;
  if (!process.env.MYSQL_DATABASE_URL || !sqlUrl || !mongoUrl) throw new Error('Missing database configuration');
  const sql = Knex({ client: 'mysql2', connection: sqlUrl });
  const client = new MongoClient(mongoUrl);
  const mongo = client.db('CARS_lookup_services');
  const apply = mode === '--apply';
  const leader = new MySqlLeaderLease(advisoryDb, 'cars-advertisement-controller:' + network);
  const cron = new MySqlLeaderLease(advisoryDb, 'cars.cron.five_minute.v1');
  const fenced = async () => {
    const pause = backgroundMaintenance();
    if (!pause.paused || pause.expired || !process.env.CARS_ADVISORY_MYSQL_HOST ||
        !await leader.acquire() || !await cron.acquire()) throw new Error('Writer fence unavailable');
  };
  try {
    await requiredChanges(db);
    await prepareDiscoveryBridge(sql, mongo, false);
    if (apply) {
      await fenced();
      if (await db('deploys').whereIn('status', ['uploading', 'processing']).first('id') ||
          await db('projects').whereNotNull('deletion_requested_at').first('id')) {
        throw new Error('CARS projects still processing');
      }
      await prepareControlUpgrade(db);
      await fenced();
      await prepareDiscoveryBridge(sql, mongo, true);
      await fenced();
      await assertControlReady(db);
    }
    console.log(apply ? 'Runtime bridge prepared' : 'Runtime preflight passed. No changes requested.');
  } finally {
    await Promise.allSettled([leader.release(), cron.release(), sql.destroy(), client.close()]);
  }
}

main().catch(() => {
  // Database errors can contain private records. Never print driver diagnostics here.
  console.error('Runtime preparation stopped. Verify database inventory, backup and maintenance fence.');
  process.exitCode = 1;
}).finally(async () => {
  if (advisoryDb !== db) await advisoryDb.destroy();
  await db.destroy();
});
