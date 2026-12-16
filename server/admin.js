import { withTransaction } from './database.js';
import { BOT_NOT_FOUND } from './ws-actions.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateReason(reason) {
    if (reason === undefined || reason === null) return null;
    if (typeof reason !== 'string') throw new Error('Reason must be text');
    const trimmed = reason.trim();
    if (trimmed.length > 200 || /[\r\n]/.test(trimmed)) throw new Error('Reason must be a single line of at most 200 characters');
    return trimmed || null;
}

function requireUuid(id, message) {
    if (typeof id !== 'string' || !uuidPattern.test(id)) throw new Error(message);
    return id;
}

// Admin actions. Each change is saved together with its audit entry in one transaction and only then
// applied to running bots and sessions, so nothing happens that the audit log does not show.
export class Admin {
    constructor({ pool, manager, users, botSettings, auditLog, auth, botEvents = null }) {
        Object.assign(this, { pool, manager, users, botSettings, auditLog, auth, botEvents });
    }

    audit(context, entry, client) {
        return this.auditLog.record({
            actorId: context.actorId,
            actorEmail: context.actorEmail ?? null,
            impersonatedUserId: context.impersonating ? context.userId : null,
            ip: context.ip ?? null,
            ...entry
        }, client);
    }

    requireBot(id) {
        const bot = typeof id === 'string' && uuidPattern.test(id) ? this.manager.getBot(id) : null;
        if (!bot) throw new Error(BOT_NOT_FOUND);
        return bot;
    }

    async setBotState(context, id, state, action, reason) {
        const bot = this.requireBot(id);
        const validReason = validateReason(reason);
        const adminState = await withTransaction(this.pool, async client => {
            const saved = await this.botSettings.setAdminState(id, state, { reason: validReason, actorId: context.actorId }, client);
            await this.audit(context, {
                action,
                targetType: 'bot',
                targetId: id,
                metadata: { slug: bot.slug, ownerId: this.manager.ownerOf(id), username: bot.username, reason: validReason }
            }, client);
            return saved;
        });
        return this.manager.applyAdminState(id, adminState);
    }

    killBot(context, id, reason) {
        return this.setBotState(context, id, 'killed', 'bot.kill', reason);
    }

    blockBot(context, id, reason) {
        return this.setBotState(context, id, 'blocked', 'bot.block', reason);
    }

    unblockBot(context, id) {
        return this.setBotState(context, id, 'none', 'bot.unblock', null);
    }

    async setUserStatus(context, userId, status, reason) {
        requireUuid(userId, 'User was not found');
        if (status === 'blocked' && userId === context.actorId) throw new Error('You cannot block yourself');
        const validReason = validateReason(reason);
        const user = await withTransaction(this.pool, async client => {
            const updated = await this.users.setStatus(userId, status, client);
            await this.audit(context, {
                action: status === 'blocked' ? 'user.block' : 'user.unblock',
                targetType: 'user',
                targetId: userId,
                metadata: { email: updated.email, reason: validReason }
            }, client);
            return updated;
        });
        const bots = await this.manager.setOwnerBlocked(userId, status === 'blocked');
        const sessionsRevoked = status === 'blocked' ? await this.auth.revokeUser(userId) : 0;
        return { user, bots, sessionsRevoked };
    }

    blockUser(context, userId, reason) {
        return this.setUserStatus(context, userId, 'blocked', reason);
    }

    unblockUser(context, userId) {
        return this.setUserStatus(context, userId, 'active', null);
    }

    // Read-only viewing as another user, for this admin session only. The user is not told; the audit log is.
    async startImpersonation(context, userId) {
        requireUuid(userId, 'User was not found');
        if (userId === context.actorId) throw new Error('You cannot view as yourself');
        const target = await withTransaction(this.pool, async client => {
            const user = await this.users.getById(userId, client);
            if (!user) throw new Error('User was not found');
            const impersonated = { userId: user.id, email: user.email, displayName: user.displayName ?? null, role: user.role };
            await this.auth.saveImpersonation(context, impersonated, client);
            await this.audit(context, {
                action: 'impersonation.start',
                targetType: 'user',
                targetId: user.id,
                metadata: { email: user.email }
            }, client);
            return impersonated;
        });
        this.auth.applyImpersonation(context, target);
        return { impersonating: { id: target.userId, email: target.email, displayName: target.displayName } };
    }

    async stopImpersonation(context) {
        if (!context.impersonating) return { impersonating: null };
        await withTransaction(this.pool, async client => {
            await this.auth.saveImpersonation(context, null, client);
            const user = await this.users.getById(context.userId, client);
            await this.audit(context, {
                action: 'impersonation.stop',
                targetType: 'user',
                targetId: context.userId,
                metadata: { email: user?.email ?? null }
            }, client);
        });
        this.auth.applyImpersonation(context, null);
        return { impersonating: null };
    }

    listUsers() {
        return this.users.list();
    }

    // Every bot with its owner, without logs, chats or inventories.
    async listBots() {
        const owners = new Map((await this.users.list()).map(user => [user.id, user.email]));
        return this.manager.getSnapshot().map(bot => {
            const ownerId = this.manager.ownerOf(bot.id);
            return {
                id: bot.id,
                slug: bot.slug,
                username: bot.username,
                host: bot.host,
                port: bot.port,
                status: bot.status,
                autoStart: bot.autoStart,
                adminState: bot.adminState,
                ownerId,
                ownerEmail: ownerId ? owners.get(ownerId) ?? null : null
            };
        });
    }

    // Everything the admin dashboard charts: users and bots now, plus recorded bot activity over `days`.
    async stats({ days } = {}) {
        if (!this.botEvents) throw new Error('Stats are unavailable');
        const activity = await this.botEvents.stats({ days });
        const { rows: [users] } = await this.pool.query(`
            SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
                count(*) FILTER (WHERE last_login_at >= $1
                    OR EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = users.id AND s.last_seen_at >= $1))::int AS active
            FROM users
        `, [activity.since]);
        const bots = this.manager.getSnapshot();
        const owners = await this.users.list();
        return {
            ...activity,
            users,
            bots: {
                total: bots.length,
                online: bots.filter(bot => bot.status === 'online').length,
                blocked: bots.filter(bot => bot.adminState?.state === 'blocked').length
            },
            botsPerUser: owners.filter(user => user.botCount > 0)
                .map(user => ({ userId: user.id, email: user.email, count: user.botCount }))
                .sort((a, b) => b.count - a.count || a.email.localeCompare(b.email))
                .slice(0, 15)
        };
    }

    listAudit({ limit, before } = {}) {
        return this.auditLog.list({ limit, before });
    }
}
