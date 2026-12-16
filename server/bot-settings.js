import { existsSync, readFileSync } from 'node:fs';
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

export class BotSettings {
    constructor(pool, { legacySettingsPath = null } = {}) {
        this.pool = requirePool(pool, 'bot settings');
        this.legacySettingsPath = legacySettingsPath;
    }

    async importLegacyProfiles(configs) {
        const autoStart = parseLegacyAutoStart(this.legacySettingsPath);
        return withTransaction(this.pool, async client => {
            const marked = await client.query(
                'INSERT INTO app_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
                [legacyImportedKey, 'true']
            );
            if (!marked.rowCount) return false;
            for (const config of configs) {
                await client.query(
                    'INSERT INTO bot_profiles (id, profile, auto_start) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
                    [config.id, storedProfile(config), autoStart[config.id] !== false]
                );
            }
            return true;
        });
    }

    async needsLegacyImport() {
        const { rowCount } = await this.pool.query('SELECT 1 FROM app_metadata WHERE key = $1', [legacyImportedKey]);
        return rowCount === 0;
    }

    async listProfiles(authDir) {
        const { rows } = await this.pool.query(
            'SELECT id, profile, auto_start AS "autoStart" FROM bot_profiles ORDER BY lower(id), id'
        );
        return rows.map(row => ({
            ...parseConfig(row.id, JSON.stringify(row.profile), authDir),
            autoStart: row.autoStart
        }));
    }

    async getAutoStart(id) {
        const { rows } = await this.pool.query('SELECT auto_start AS "autoStart" FROM bot_profiles WHERE id = $1', [id]);
        if (!rows.length) throw new Error(`Unknown bot: ${id}`);
        return rows[0].autoStart;
    }

    async createProfile(id, profile, autoStart, authDir) {
        const newProfile = profile?.quickCommands === undefined
            ? { ...profile, quickCommands: DEFAULT_QUICK_COMMANDS }
            : profile;
        const config = parseConfig(id, JSON.stringify(newProfile), authDir);
        if (typeof autoStart !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        try {
            await this.pool.query(
                'INSERT INTO bot_profiles (id, profile, auto_start) VALUES ($1, $2, $3)',
                [id, storedProfile(config), autoStart]
            );
        } catch (error) {
            if (error.code === '23505') throw new Error(`Bot already exists: ${id}`);
            throw error;
        }
        return { ...config, autoStart };
    }

    async updateProfile(id, profile, autoStart, authDir) {
        const config = parseConfig(id, JSON.stringify(profile), authDir);
        if (typeof autoStart !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        const result = await this.pool.query(
            'UPDATE bot_profiles SET profile = $1, auto_start = $2 WHERE id = $3',
            [storedProfile(config), autoStart, id]
        );
        if (!result.rowCount) throw new Error(`Unknown bot: ${id}`);
        return { ...config, autoStart };
    }

    async setAutoStart(id, enabled) {
        if (typeof enabled !== 'boolean') throw new Error('Auto-start setting must be a boolean');
        const result = await this.pool.query('UPDATE bot_profiles SET auto_start = $1 WHERE id = $2', [enabled, id]);
        if (!result.rowCount) throw new Error(`Unknown bot: ${id}`);
    }

    async deleteProfile(id) {
        const result = await this.pool.query('DELETE FROM bot_profiles WHERE id = $1', [id]);
        if (!result.rowCount) throw new Error(`Unknown bot: ${id}`);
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
