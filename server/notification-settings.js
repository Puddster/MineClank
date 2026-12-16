import { requirePool } from './database.js';
import { defaultNotificationSettings } from '../shared/notification-defaults.js';

export { defaultNotificationSettings };

export function validateNotificationSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid notification settings');
    const result = {};
    for (const [key, defaultValue] of Object.entries(defaultNotificationSettings)) {
        const value = settings[key];
        if (typeof defaultValue === 'boolean') {
            if (typeof value !== 'boolean') throw new Error(`Invalid ${key} setting`);
        } else {
            const minimum = key === 'nearbyDistance' ? 1 : 0;
            const maximum = key === 'nearbyDistance' ? 256 : 20;
            if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(`Invalid ${key} setting`);
        }
        result[key] = value;
    }
    return result;
}

function validateId(id) {
    if (typeof id !== 'string' || !id || id.length > 80) throw new Error('Invalid bot id');
    return id;
}

// Settings are read on every bot state update, so they are cached in memory and written through to PostgreSQL.
export class NotificationSettings {
    constructor(pool) {
        this.pool = requirePool(pool, 'notification settings');
        this.cache = new Map();
    }

    async load() {
        const { rows } = await this.pool.query('SELECT bot_id AS id, settings FROM notification_settings');
        this.cache = new Map(rows.map(row => [row.id, validateNotificationSettings(row.settings)]));
    }

    get(id) {
        const settings = this.cache.get(validateId(id));
        return settings ? { ...settings } : { ...defaultNotificationSettings };
    }

    listAll() {
        return Object.fromEntries([...this.cache].map(([id, settings]) => [id, { ...settings }]));
    }

    async set(id, settings) {
        const botId = validateId(id);
        const validated = validateNotificationSettings(settings);
        await this.pool.query(
            'INSERT INTO notification_settings (bot_id, settings) VALUES ($1, $2) ON CONFLICT (bot_id) DO UPDATE SET settings = excluded.settings',
            [botId, validated]
        );
        this.cache.set(botId, validated);
        return { ...validated };
    }

    async deleteBot(id) {
        const botId = validateId(id);
        await this.pool.query('DELETE FROM notification_settings WHERE bot_id = $1', [botId]);
        this.cache.delete(botId);
    }

    async getMetadata(key) {
        const { rows } = await this.pool.query('SELECT value FROM app_metadata WHERE key = $1', [key]);
        return rows[0]?.value ?? null;
    }

    async setMetadata(key, value) {
        await this.pool.query(
            'INSERT INTO app_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            [key, value]
        );
    }

    async setMetadataIfMissing(key, value) {
        await this.pool.query('INSERT INTO app_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, value]);
        return this.getMetadata(key);
    }

    // A device belongs to whoever subscribed it last, so a shared browser follows the signed-in user.
    async saveSubscription(userId, subscription) {
        await this.pool.query(`
            INSERT INTO push_subscriptions (endpoint, subscription, user_id) VALUES ($1, $2, $3)
            ON CONFLICT (endpoint) DO UPDATE SET subscription = excluded.subscription, user_id = excluded.user_id
        `, [subscription.endpoint, subscription, userId]);
    }

    async getSubscription(userId, endpoint) {
        const { rows } = await this.pool.query('SELECT subscription FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, userId]);
        return rows[0]?.subscription ?? null;
    }

    async listSubscriptions(userId) {
        const { rows } = await this.pool.query('SELECT subscription FROM push_subscriptions WHERE user_id = $1 ORDER BY endpoint', [userId]);
        return rows.map(row => row.subscription);
    }

    async deleteSubscription(userId, endpoint) {
        await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, userId]);
    }

    async deleteExpiredSubscription(endpoint) {
        await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    }
}
