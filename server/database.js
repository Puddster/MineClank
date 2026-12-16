import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));
const migrationPattern = /^(\d+)_[a-z0-9_-]+\.sql$/;
// Arbitrary constant so concurrent server starts apply migrations one at a time.
const migrationLockKey = 724_311_905;

export function createPool(connectionString = process.env.DATABASE_URL, options = {}) {
    if (typeof connectionString !== 'string' || !connectionString) {
        throw new Error('DATABASE_URL must be set to a PostgreSQL connection string');
    }
    const pool = new pg.Pool({ connectionString, max: 10, ...options });
    pool.on('error', error => console.error(`[database] Idle client error: ${error.message}`));
    return pool;
}

export function requirePool(pool, label) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
        throw new Error(`A PostgreSQL pool is required for ${label}`);
    }
    return pool;
}

export async function withTransaction(pool, callback) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

export async function listMigrations(directory = migrationsDir) {
    const files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort();
    return files.map(file => {
        const match = migrationPattern.exec(file);
        if (!match) throw new Error(`Invalid migration filename: ${file}`);
        return { version: Number(match[1]), name: file, path: resolve(directory, file) };
    });
}

export async function runMigrations(pool, { directory = migrationsDir, logger = console } = {}) {
    const migrations = await listMigrations(directory);
    const versions = new Set();
    for (const migration of migrations) {
        if (versions.has(migration.version)) throw new Error(`Duplicate migration version: ${migration.version}`);
        versions.add(migration.version);
    }

    const client = await pool.connect();
    try {
        await client.query('SELECT pg_advisory_lock($1)', [migrationLockKey]);
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        `);
        const { rows } = await client.query('SELECT version FROM schema_migrations');
        const applied = new Set(rows.map(row => row.version));
        const pending = migrations.filter(migration => !applied.has(migration.version));
        for (const migration of pending) {
            const sql = await readFile(migration.path, 'utf8');
            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [migration.version, migration.name]);
                await client.query('COMMIT');
            } catch (error) {
                await client.query('ROLLBACK').catch(() => {});
                throw new Error(`Migration ${migration.name} failed: ${error.message}`);
            }
            logger.info?.(`[database] Applied migration ${migration.name}`);
        }
        return pending.map(migration => migration.name);
    } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [migrationLockKey]).catch(() => {});
        client.release();
    }
}
