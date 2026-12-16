import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { createPool, runMigrations } from '../../server/database.js';

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
// CI must always run database tests; locally they are skipped when no database is configured.
const skip = !databaseUrl && !process.env.CI ? 'Set TEST_DATABASE_URL to run PostgreSQL tests' : false;

export function databaseTest(name, fn) {
    return test(name, { skip }, fn);
}

// Extensions are per database, so they live in public rather than in a test schema that is dropped later.
// Test files run in parallel, hence the lock.
async function ensureSharedExtensions(client) {
    await client.query('SELECT pg_advisory_lock(724311906)');
    try {
        await client.query('CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public');
    } finally {
        await client.query('SELECT pg_advisory_unlock(724311906)');
    }
}

// Each test gets its own schema with migrations applied, dropped again when the test ends.
export async function createTestPool(t) {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL or DATABASE_URL must be set for PostgreSQL tests');
    const schema = `test_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await ensureSharedExtensions(admin);
    await admin.query(`CREATE SCHEMA ${schema}`);
    // public stays on the path so shared extension types such as citext resolve.
    const pool = createPool(databaseUrl, { max: 4, options: `-c search_path=${schema},public` });
    t.after(async () => {
        await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
    });
    await runMigrations(pool, { logger: {} });
    return pool;
}

export async function insertUser(pool, email = `user-${randomBytes(4).toString('hex')}@example.test`, id = randomUUID()) {
    const { rows } = await pool.query('INSERT INTO users (id, email) VALUES ($1, $2) RETURNING id', [id, email]);
    return rows[0].id;
}

export async function insertBot(pool, { id = randomUUID(), ownerId = null, slug = `bot-${randomBytes(3).toString('hex')}` } = {}) {
    const profile = { username: slug, host: 'server.test', port: 25565, auth: 'offline', physicsEnabled: true, onJoin: [], quickCommands: [] };
    const { rows } = await pool.query('INSERT INTO bots (id, owner_id, slug, profile) VALUES ($1, $2, $3, $4) RETURNING id', [id, ownerId, slug, profile]);
    return rows[0].id;
}
