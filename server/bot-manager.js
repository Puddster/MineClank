import { EventEmitter } from 'node:events';
import { access, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { allowAllTargets } from './target-policy.js';
import mineflayer from 'mineflayer';
import { loadBotConfigs } from './config-loader.js';
import { inventorySnapshot, openWindowSnapshot } from './item-snapshot.js';
import { botManagerProfileMethods } from './bot-manager-profile-methods.js';
import { botManagerInventoryMethods } from './bot-manager-inventory-methods.js';
import { botManagerCommandMethods } from './bot-manager-command-methods.js';
import { botManagerConnectionMethods } from './bot-manager-connection-methods.js';
import { botManagerRetryMethods } from './bot-manager-retry-methods.js';
import { onlinePlayersSnapshot, playerStatsSnapshot, positionSnapshot, profileSnapshot } from './bot-manager-state.js';
import { botManagerEventMethods } from './bot-manager-event-methods.js';
import { botManagerSkinMethods } from './bot-manager-skin-methods.js';

export class BotManager extends EventEmitter {
    constructor({
        configDir,
        authDir,
        createBot = mineflayer.createBot,
        connectTimeoutMs = 45_000,
        stopTimeoutMs = 3_000,
        reconnectBaseMs = 5_000,
        reconnectMaxMs = 120_000,
        loginRetryBaseMs = 60_000,
        loginRetryMaxMs = 600_000,
        maxLogs = 200,
        joinCommandDelayMs = 6_000,
        botSettings = null,
        targetPolicy = allowAllTargets,
        fetchImpl = globalThis.fetch,
        logger = console
    }) {
        super();
        if (!configDir || !authDir) throw new Error('configDir and authDir are required');

        this.configDir = configDir;
        this.authDir = authDir;
        this.createBot = createBot;
        this.targetPolicy = targetPolicy;
        this.connectTimeoutMs = connectTimeoutMs;
        this.stopTimeoutMs = stopTimeoutMs;
        this.reconnectBaseMs = reconnectBaseMs;
        this.reconnectMaxMs = reconnectMaxMs;
        this.loginRetryBaseMs = loginRetryBaseMs;
        this.loginRetryMaxMs = loginRetryMaxMs;
        this.maxLogs = maxLogs;
        this.joinCommandDelayMs = joinCommandDelayMs;
        this.botSettings = botSettings;
        this.fetchImpl = fetchImpl;
        this.logger = logger;
        this.records = new Map();
        this.skinLookupQueue = Promise.resolve();
        this.skinLookupPromises = new Map();
        this.connectionQueue = Promise.resolve();
        this.shuttingDown = false;
        this.stateTimer = setInterval(() => {
            for (const record of this.records.values()) {
                if (record.status === 'online') this.emitState(record);
            }
        }, 2000);
        this.stateTimer.unref?.();
    }

    async initialize() {
        await mkdir(this.authDir, { recursive: true });
        let configs;
        if (this.botSettings?.listProfiles) {
            if (await this.botSettings.needsLegacyImport()) {
                await this.botSettings.importLegacyProfiles(await loadBotConfigs(this.configDir, this.authDir));
            }
            configs = await this.botSettings.listProfiles(this.authDir);
        } else {
            configs = await loadBotConfigs(this.configDir, this.authDir);
        }
        for (const config of configs) await this.moveLegacyAuthDir(config);
        this.records = new Map(configs.map(config => [config.id, this.createRecord(config)]));
        await Promise.all([...this.records.values()].map(record => this.scheduleSkinLookup(record)));
        this.publishSnapshot();
        return this.getSnapshot();
    }

    // Token folders of bots from before ownership were named after the slug; move each once to its UUID.
    async moveLegacyAuthDir(config) {
        if (!config.legacyAuthDir || config.legacyAuthDir === config.id) return;
        const from = resolve(this.authDir, config.legacyAuthDir);
        const to = resolve(this.authDir, config.id);
        if (dirname(from) !== resolve(this.authDir) || dirname(to) !== resolve(this.authDir)) {
            throw new Error('Invalid authentication profile path');
        }
        const exists = path => access(path).then(() => true, () => false);
        if (await exists(from) && !await exists(to)) await rename(from, to);
        await this.botSettings?.clearLegacyAuthDir?.(config.id);
    }

    ownerOf(id) {
        return this.records.get(id)?.ownerId ?? null;
    }

    assignOwner(ids, ownerId) {
        let changed = false;
        for (const id of ids) {
            const record = this.records.get(id);
            if (record && record.ownerId !== ownerId) {
                record.ownerId = ownerId;
                changed = true;
            }
        }
        if (changed) this.publishSnapshot();
    }

    getBot(id) {
        const record = this.records.get(id);
        return record ? this.publicState(record) : null;
    }

    // With an owner, only that owner's bots; without, every bot (server-side use only).
    getSnapshot(ownerId) {
        const records = [...this.records.values()].filter(record => ownerId === undefined || record.ownerId === ownerId);
        return records.map(record => ({
            ...this.publicState(record),
            logs: [...record.logs],
            directMessages: [...record.directMessages]
        }));
    }

    publishSnapshot() {
        this.emit('snapshot', this.getSnapshot());
    }

    publicState(record) {
        const bot = record.status === 'online' ? record.bot : null;
        const entityPosition = bot?.entity?.position;
        const onlinePlayers = bot ? onlinePlayersSnapshot(bot) : [];
        return {
            id: record.id,
            slug: record.config.slug ?? record.id,
            username: record.config.username,
            host: record.config.host,
            port: record.config.port,
            profile: profileSnapshot(record.config),
            autoStart: record.autoStart,
            adminState: record.adminState ? { ...record.adminState } : null,
            authentication: { ...record.authentication },
            skinUrl: record.skinUrl || onlinePlayers.find(player => player.isSelf)?.skinUrl || null,
            status: record.status,
            uptimeSeconds: record.connectedAt ? Math.floor((Date.now() - record.connectedAt) / 1000) : 0,
            position: positionSnapshot(entityPosition),
            dimension: bot?.game?.dimension ?? null,
            playerStats: playerStatsSnapshot(bot),
            onlinePlayers,
            openWindow: bot ? openWindowSnapshot(bot.currentWindow, bot.registry) : null,
            lastError: record.lastError,
            inventory: bot ? inventorySnapshot(bot) : []
        };
    }

    // Blocks are checked here and again before each connection attempt.
    assertStartAllowed(record) {
        if (record.ownerBlocked) throw new Error('This account has been blocked');
        if (record.adminState?.state === 'blocked') throw new Error('Blocked by admin');
    }

    start(id) {
        const record = this.requireRecord(id);
        if (this.shuttingDown) throw new Error('Bot manager is shutting down');
        this.assertStartAllowed(record);
        // A kill lasts until someone starts the bot again.
        if (record.adminState?.state === 'killed') {
            record.adminState = null;
            void this.botSettings?.setAdminState?.(id, 'none')
                .catch(error => this.logger.warn(`[bots] Unable to clear admin stop for ${id}: ${error.message}`));
        }
        if (record.status === 'online') return Promise.resolve(this.publicState(record));
        if (record.connectPromise) return record.connectPromise;

        record.desired = true;
        clearTimeout(record.reconnectTimer);
        record.reconnectTimer = null;
        return this.queueConnection(record);
    }

    async stop(id, { message = 'Stopped from dashboard' } = {}) {
        const record = this.requireRecord(id);
        record.desired = false;
        clearTimeout(record.reconnectTimer);
        record.reconnectTimer = null;
        if (record.authentication.status === 'required') {
            record.authentication = { status: 'cancelled' };
            this.emitAuthenticationState(record);
        }

        const bot = record.bot;
        if (!bot) {
            record.status = 'stopped';
            record.connectedAt = null;
            this.emitState(record);
            return this.publicState(record);
        }

        record.status = 'stopping';
        this.emitState(record);
        return new Promise(resolveStop => {
            let finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                clearTimeout(timeout);
                if (record.bot === bot) record.bot = null;
                record.status = 'stopped';
                record.connectedAt = null;
                this.emitState(record);
                resolveStop(this.publicState(record));
            };
            const timeout = setTimeout(() => {
                try { bot._client?.end(); } catch {}
                finish();
            }, this.stopTimeoutMs);
            bot.once('end', finish);
            try {
                bot.quit(message);
            } catch {
                finish();
            }
        });
    }

    async stopAll() {
        await Promise.all([...this.records.keys()].map(id => this.stop(id)));
    }

    // Applies an admin kill, block or unblock that has already been saved.
    async applyAdminState(id, adminState) {
        const record = this.requireRecord(id);
        record.adminState = adminState;
        if (adminState) {
            const label = adminState.state === 'blocked' ? 'Blocked by admin' : 'Stopped by admin';
            this.appendLog(record, adminState.reason ? `${label}: ${adminState.reason}` : label);
            if (record.status !== 'stopped' || record.desired) await this.stop(id, { message: label });
        } else {
            this.appendLog(record, 'Unblocked by admin');
        }
        this.emitState(record);
        return this.publicState(record);
    }

    // Stops every bot of a blocked user and keeps them from starting until the user is unblocked.
    async setOwnerBlocked(ownerId, blocked) {
        const records = [...this.records.values()].filter(record => record.ownerId === ownerId);
        let stopped = 0;
        for (const record of records) {
            record.ownerBlocked = blocked;
            if (blocked && (record.status !== 'stopped' || record.desired)) {
                stopped += 1;
                await this.stop(record.id, { message: 'Stopped by admin' });
            }
        }
        return { bots: records.length, stopped };
    }

    createRecord(config) {
        return {
            id: config.id,
            ownerId: config.ownerId ?? null,
            adminState: config.adminState ?? null,
            ownerBlocked: config.ownerBlocked === true,
            config,
            autoStart: config.autoStart ?? true,
            status: 'stopped',
            desired: false,
            bot: null,
            logs: [],
            directMessages: [],
            lastError: null,
            connectedAt: null,
            reconnectTimer: null,
            retryClass: null,
            connectPromise: null,
            completionQueue: Promise.resolve(),
            completionSequence: 0,
            inventoryActionQueue: Promise.resolve(),
            windowActionQueue: Promise.resolve(),
            attempts: 0,
            authentication: { status: 'idle' },
            skinUrl: null
        };
    }

    requireRecord(id) {
        const record = this.records.get(id);
        if (!record) throw new Error(`Unknown bot: ${id}`);
        return record;
    }

    async close() {
        this.shuttingDown = true;
        clearInterval(this.stateTimer);
        for (const record of this.records.values()) {
            record.desired = false;
            clearTimeout(record.reconnectTimer);
            record.reconnectTimer = null;
        }
        await this.stopAll();
    }
}

Object.assign(BotManager.prototype, botManagerProfileMethods);
Object.assign(BotManager.prototype, botManagerSkinMethods);
Object.assign(BotManager.prototype, botManagerInventoryMethods, botManagerCommandMethods);
Object.assign(BotManager.prototype, botManagerConnectionMethods, botManagerRetryMethods);
Object.assign(BotManager.prototype, botManagerEventMethods);