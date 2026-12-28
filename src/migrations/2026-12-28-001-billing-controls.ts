import type { Knex } from 'knex';

// Additive only. MySQL DDL commits independently so a retry must tolerate
// previously created tables, without overwriting any live policy.
export async function up(db: Knex): Promise<void> {
  if (!await db.schema.hasTable('billing_defaults')) {
    await db.schema.createTable('billing_defaults', table => {
      table.integer('id').unsigned().primary();
      table.json('rate_overrides').notNullable();
    });
  }
  await db('billing_defaults').insert({ id: 1, rate_overrides: '{}' }).onConflict('id').ignore();
  if (!await db.schema.hasTable('project_billing')) {
    await db.schema.createTable('project_billing', table => {
      table.integer('project_id').unsigned().primary().references('id').inTable('projects').onDelete('CASCADE');
      table.boolean('disabled').notNullable().defaultTo(false);
      table.integer('discount_bps').unsigned().notNullable().defaultTo(0);
      table.integer('discount_remainder').unsigned().notNullable().defaultTo(0);
      table.bigInteger('service_credit_sats').unsigned().notNullable().defaultTo(0);
      table.json('rate_overrides').notNullable();
    });
  }
  if (!await db.schema.hasTable('billing_sponsors')) {
    await db.schema.createTable('billing_sponsors', table => {
      table.string('identity_key', 66).primary();
      table.boolean('enabled').notNullable();
    });
  }
  // Audit and replay protection survive tenant deletion.
  if (!await db.schema.hasTable('billing_actions')) {
    await db.schema.createTable('billing_actions', table => {
      table.string('request_id', 128).primary();
      table.string('project_uuid', 32).nullable().index();
      table.json('request').notNullable();
      table.json('result').notNullable();
      table.timestamp('created_at').notNullable().defaultTo(db.fn.now());
    });
  }
}

export async function down(db: Knex): Promise<void> {
  if (await db('billing_actions').first() || await db('project_billing').first() ||
      await db('billing_sponsors').first()) {
    throw new Error('Cannot discard billing controls, credits or audit history');
  }
  for (const table of ['billing_actions', 'billing_sponsors', 'project_billing', 'billing_defaults']) {
    await db.schema.dropTableIfExists(table);
  }
}
