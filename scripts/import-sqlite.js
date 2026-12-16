// One-off import of the pre-PostgreSQL SQLite databases. Run it once, before the first start on PostgreSQL:
//   DATABASE_URL=postgres://... node scripts/import-sqlite.js [data directory]
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import Database from 'better-sqlite3';
import { createPool, runMigrations, withTransaction } from '../server/database.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dataDir = resolve(projectRoot, process.argv[2] || process.env.MINECLANK_DATA_DIR || '.data');

function readTable(file, table, sql) {
    const path = resolve(dataDir, file);
    if (!existsSync(path)) return [];
    const database = new Database(path, { readonly: true, fileMustExist: true });
    try {
        const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        return exists ? database.prepare(sql).all() : [];
    } finally {
        database.close();
    }
}

function readSource() {
    const skinColumns = readTable('bots.sqlite', 'bot_skin_cache', 'PRAGMA table_info(bot_skin_cache)');
    const hasLookupVersion = skinColumns.some(column => column.name === 'lookup_version');
    return {
        metadata: [
            ...readTable('bots.sqlite', 'bot_settings_metadata', 'SELECT key, value FROM bot_settings_metadata'),
            ...readTable('notifications.sqlite', 'push_metadata', 'SELECT key, value FROM push_metadata')
        ],
        profiles: readTable('bots.sqlite', 'bot_profiles', 'SELECT id, profile, auto_start AS autoStart FROM bot_profiles'),
        skins: readTable('bots.sqlite', 'bot_skin_cache', `
            SELECT username, skin_url AS skinUrl, fetched_at AS fetchedAt,
                ${hasLookupVersion ? 'lookup_version' : '0'} AS lookupVersion
            FROM bot_skin_cache
        `),
        messages: readTable('saved-messages.sqlite', 'saved_messages', `
            SELECT id, title, category, message, created_at AS createdAt, updated_at AS updatedAt FROM saved_messages
        `),
        pins: readTable('pin-boards.sqlite', 'pin_board_items', 'SELECT bot_id AS botId, type, ref, position FROM pin_board_items'),
        notifications: readTable('notifications.sqlite', 'notification_settings', 'SELECT bot_id AS botId, settings FROM notification_settings'),
        subscriptions: readTable('notifications.sqlite', 'push_subscriptions', 'SELECT endpoint, subscription FROM push_subscriptions')
    };
}

async function assertEmpty(client) {
    const tables = ['app_metadata', 'bot_profiles', 'bot_skin_cache', 'saved_messages', 'pin_board_items', 'notification_settings', 'push_subscriptions'];
    for (const table of tables) {
        const { rowCount } = await client.query(`SELECT 1 FROM ${table} LIMIT 1`);
        if (rowCount) {
            throw new Error(`PostgreSQL table ${table} already has data; the import only runs into an empty database`);
        }
    }
}

async function importSource(client, source) {
    for (const row of source.metadata) {
        await client.query('INSERT INTO app_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [row.key, row.value]);
    }
    for (const row of source.profiles) {
        await client.query('INSERT INTO bot_profiles (id, profile, auto_start) VALUES ($1, $2::jsonb, $3)', [row.id, row.profile, Boolean(row.autoStart)]);
    }
    for (const row of source.skins) {
        await client.query(`
            INSERT INTO bot_skin_cache (username_key, skin_url, fetched_at, lookup_version) VALUES ($1, $2, $3, $4)
            ON CONFLICT (username_key) DO NOTHING
        `, [row.username.toLowerCase(), row.skinUrl, row.fetchedAt, row.lookupVersion]);
    }
    for (const row of source.messages) {
        await client.query(
            'INSERT INTO saved_messages (id, title, category, message, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [row.id, row.title, row.category, row.message, row.createdAt, row.updatedAt]
        );
    }
    for (const row of source.pins) {
        await client.query('INSERT INTO pin_board_items (bot_id, type, ref, position) VALUES ($1, $2, $3, $4)', [row.botId, row.type, row.ref, row.position]);
    }
    for (const row of source.notifications) {
        await client.query('INSERT INTO notification_settings (bot_id, settings) VALUES ($1, $2::jsonb)', [row.botId, row.settings]);
    }
    for (const row of source.subscriptions) {
        await client.query('INSERT INTO push_subscriptions (endpoint, subscription) VALUES ($1, $2::jsonb)', [row.endpoint, row.subscription]);
    }
}

const source = readSource();
const pool = createPool();
try {
    await runMigrations(pool);
    await withTransaction(pool, async client => {
        await assertEmpty(client);
        await importSource(client, source);
    });
    console.info(`[import] Imported from ${dataDir}:`);
    for (const [name, rows] of Object.entries(source)) console.info(`  ${name}: ${rows.length}`);
} catch (error) {
    console.error(`[import] ${error.message}`);
    process.exitCode = 1;
} finally {
    await pool.end();
}
