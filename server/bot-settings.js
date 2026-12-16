import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseConfig } from './config-loader.js';
import { requirePool, withTransaction } from './database.js';
import { DEFAULT_QUICK_COMMANDS } from '../shared/quick-commands.js';

const legacyImportedKey = 'legacy_profiles_imported';

function storedProfile(config) {
    return {
        username: config.username,
        host: config.host,
        port: config.port,
        auth: config.auth,
        ...(config.version ? { version: config.version } : {}),
        physicsEnabled: config.physicsEnabled,
        onJoin: config.onJoin,
        quickCommands: config.quickCommands
    };
}

function parseLegacyAutoStart(filePath) {
    if (!filePath || !existsSync(filePath)) return {};
    const settings = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
        !settings.autoStart || typeof settings.autoStart !== 'object' || Array.isArray(settings.autoStart) ||
        Object.values(settings.autoStart).some(value => typeof value !== 'boolean')) {
        throw new Error('Legacy bot settings file must contain an autoStart object with boolean values');
    }
    return settings.autoStart;
}

const botColumns = `id, slug, owner_id AS "ownerId", profile, auto_start AS "autoStart", legacy_auth_dir AS "legacyAuthDir",
    admin_state AS "adminState", admin_reason AS "adminReason", admin_at AS "adminAt",
    COALESCE((SELECT u.status = 'blocked' FROM users u WHERE u.id = bots.owner_id), false) AS "ownerBlocked"`;

export const ADMIN_STATES = Object.freeze(['none', 'killed', 'blocked']);

export function adminStateOf(row) {
    if (!row.adminState || row.adminState === 'none') return null;
    return { state: row.adminState, reason: row.adminReason ?? null, at: row.adminAt ? new Date(row.adminAt).toISOString() : null };
}

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Profiles are validated under their slug; the bot's UUID names its Microsoft token folder.
function toConfig(row, authDir) {
    return {
        ...parseConfig(row.slug, JSON.stringify(row.profile), authDir),
        id: row.id,
        slug: row.slug,
        ownerId: row.ownerId ?? null,
        legacyAuthDir: row.legacyAuthDir ?? null,
        adminState: adminStateOf(row),
        ownerBlocked: row.ownerBlocked === true,
        profilesFolder: resolve(authDir, row.id),
        autoStart: row.autoStart
    };
}

function requireBotId(id) {
    if (typeof id !== 'string' || !uuidPattern.test(id)) throw new Error(`Unknown bot: ${id}`);
    return id;
}

export class BotSettings {
    constructor(pool, { legacySettingsPath = null, maxBotsPerUser = 10 } = {}) {
        this.pool = requirePool(pool, 'bot settings');
        this.legacySettingsPath = legacySettingsPath;
        this.maxBotsPerUser = maxBotsPerUser;
    }

    // Imported profiles have no owner until the legacy owner signs in (see Users.claimLegacy).
    async importLegacyProfiles(configs) {
        const autoStart = parseLegacyAutoStart(this.legacySettingsPath);
        return withTransaction(this.pool, async client => {
            const marked = await client.query(
                'INSERT INTO app_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
                [legacyImportedKey, 'true']
            );
            if (!marked.rowCount) return false;
            for (const config of configs) {
                await client.query(`
                    INSERT INTO bots (slug, profile, auto_start, legacy_auth_dir)
                    SELECT $1, $2, $3, $1
                    WHERE NOT EXISTS (SELECT 1 FROM bots WHERE owner_id IS NULL AND lower(slug) = lower($1))
                `, [config.id, storedProfile(config), autoStart[config.id] !== false]);
            }
            return true;
        });
    }

    async needsLegacyImport() {
        const { rowCount } = await this.pool.query('SELECT 1 FROM app_metadata WHERE key = $1', [legacyImportedKey]);
        return rowCount === 0;
    }

    async listProfiles(authDir) {
        const { rows } = await this.pool.query(`SELECT ${botColumns} FROM bots ORDER BY lower(slug), created_at, id`);
        return rows.map(row => toConfig(row, authDir));
    }

    async getAutoStart(id) {
        const { rows } = await this.pool.query('SELECT auto_start AS "autoStart" FROM bots WHERE id = $1', [requireBotId(id)]);
        if (!rows.length) throw new Error(`Unknown bot: ${id}`);
        return rows[0].autoStart;
    }

    async createProfile(ownerId, slug, profile, autoStart, authDir) {
        const newProfile = profile?.quickCommands === undefined
            ? { ...profile, quickCommands: DEFAULT_QUICK_COMMANDS }
            : profile;
        const config = parseConfig(slug, JSON.stringify(newProfile), authDir);
        if (typeof autoStart !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        if (typeof ownerId !== 'string' || !uuidPattern.test(ownerId)) throw new Error('A bot owner is required');
        return withTransaction(this.pool, async client => {
            // Serialises creates per owner so the limit cannot be raced past.
            await client.query("SELECT pg_advisory_xact_lock(hashtext('bots:' || $1))", [ownerId]);
            const { rows: [{ count }] } = await client.query('SELECT count(*)::int AS count FROM bots WHERE owner_id = $1', [ownerId]);
            if (this.maxBotsPerUser > 0 && count >= this.maxBotsPerUser) {
                throw new Error(`You can have at most ${this.maxBotsPerUser} bots`);
            }
            try {
                const { rows } = await client.query(
                    `INSERT INTO bots (owner_id, slug, profile, auto_start) VALUES ($1, $2, $3, $4) RETURNING ${botColumns}`,
                    [ownerId, slug, storedProfile(config), autoStart]
                );
                return toConfig(rows[0], authDir);
            } catch (error) {
                if (error.code === '23505') throw new Error(`Bot already exists: ${slug}`);
                throw error;
            }
        });
    }

    async updateProfile(id, profile, autoStart, authDir) {
        if (typeof autoStart !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        const { rows: [current] } = await this.pool.query('SELECT slug FROM bots WHERE id = $1', [requireBotId(id)]);
        if (!current) throw new Error(`Unknown bot: ${id}`);
        const config = parseConfig(current.slug, JSON.stringify(profile), authDir);
        const { rows } = await this.pool.query(
            `UPDATE bots SET profile = $1, auto_start = $2 WHERE id = $3 RETURNING ${botColumns}`,
            [storedProfile(config), autoStart, id]
        );
        if (!rows.length) throw new Error(`Unknown bot: ${id}`);
        return toConfig(rows[0], authDir);
    }

    async setAutoStart(id, enabled) {
        if (typeof enabled !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        const result = await this.pool.query('UPDATE bots SET auto_start = $1 WHERE id = $2', [enabled, requireBotId(id)]);
        if (!result.rowCount) throw new Error(`Unknown bot: ${id}`);
    }

    async deleteProfile(id) {
        const result = await this.pool.query('DELETE FROM bots WHERE id = $1', [requireBotId(id)]);
        if (!result.rowCount) throw new Error(`Unknown bot: ${id}`);
    }

    // Pass a transaction client to commit the change together with its audit entry.
    async setAdminState(id, state, { reason = null, actorId = null } = {}, client = this.pool) {
        if (!ADMIN_STATES.includes(state)) throw new Error('Invalid admin state');
        const { rows } = await client.query(`
            UPDATE bots SET admin_state = $2,
                admin_reason = CASE WHEN $2 = 'none' THEN NULL ELSE $3 END,
                admin_by = CASE WHEN $2 = 'none' THEN NULL ELSE $4::uuid END,
                admin_at = CASE WHEN $2 = 'none' THEN NULL ELSE now() END
            WHERE id = $1
            RETURNING admin_state AS "adminState", admin_reason AS "adminReason", admin_at AS "adminAt"
        `, [requireBotId(id), state, reason, actorId]);
        if (!rows.length) throw new Error(`Unknown bot: ${id}`);
        return adminStateOf(rows[0]);
    }

    async clearLegacyAuthDir(id) {
        await this.pool.query('UPDATE bots SET legacy_auth_dir = NULL WHERE id = $1', [requireBotId(id)]);
    }

    async getCachedSkin(username) {
        const { rows } = await this.pool.query(
            'SELECT skin_url AS "skinUrl", fetched_at AS "fetchedAt", lookup_version AS "lookupVersion" FROM bot_skin_cache WHERE username_key = $1',
            [String(username).toLowerCase()]
        );
        if (!rows.length) return null;
        return { ...rows[0], fetchedAt: Number(rows[0].fetchedAt) };
    }

    async cacheSkin(username, skinUrl, fetchedAt = Date.now()) {
        if (typeof username !== 'string' || !username) throw new Error('A username is required for skin caching');
        if (skinUrl !== null && typeof skinUrl !== 'string') throw new Error('Skin URL must be a string or null');
        if (!Number.isFinite(fetchedAt)) throw new Error('Skin cache timestamp must be a number');
        await this.pool.query(`
            INSERT INTO bot_skin_cache (username_key, skin_url, fetched_at, lookup_version)
            VALUES ($1, $2, $3, 2)
            ON CONFLICT (username_key) DO UPDATE SET
                skin_url = excluded.skin_url,
                fetched_at = excluded.fetched_at,
                lookup_version = excluded.lookup_version
        `, [username.toLowerCase(), skinUrl, Math.trunc(fetchedAt)]);
    }
}
