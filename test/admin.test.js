import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { Admin, validateReason } from '../server/admin.js';
import { createAuth, readAuthConfig } from '../server/auth.js';
import { AuditLog } from '../server/audit-log.js';
import { BotSettings } from '../server/bot-settings.js';
import { Sessions } from '../server/sessions.js';
import { Users } from '../server/users.js';
import { createTestPool, databaseTest, insertBot, insertUser } from './helpers/postgres.js';

// The manager side of admin actions, recording what was applied to running bots.
function fakeManager(bots) {
    const applied = [];
    return {
        applied,
        getBot: id => {
            const bot = bots.find(entry => entry.id === id);
            return bot ? { id: bot.id, slug: bot.slug, username: bot.slug, host: 'server.test', port: 25565, status: 'online', autoStart: true, adminState: bot.adminState ?? null } : null;
        },
        getSnapshot: () => bots.map(bot => ({ id: bot.id, slug: bot.slug, username: bot.slug, host: 'server.test', port: 25565, status: 'online', autoStart: true, adminState: null })),
        ownerOf: id => bots.find(bot => bot.id === id)?.ownerId ?? null,
        applyAdminState: async (id, adminState) => {
            applied.push(['bot', id, adminState?.state ?? 'none']);
            return { id, adminState };
        },
        setOwnerBlocked: async (ownerId, blocked) => {
            applied.push(['owner', ownerId, blocked]);
            return { bots: bots.filter(bot => bot.ownerId === ownerId).length, stopped: 1 };
        }
    };
}

async function setup(t) {
    const pool = await createTestPool(t);
    const adminId = await insertUser(pool, 'admin@example.test');
    await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [adminId]);
    const ownerId = await insertUser(pool, 'owner@example.test');
    const botId = await insertBot(pool, { ownerId, slug: 'miner' });
    const manager = fakeManager([{ id: botId, slug: 'miner', ownerId }]);
    const sessions = new Sessions(pool);
    const revoked = [];
    const auth = { revokeUser: async userId => { revoked.push(userId); return (await sessions.revokeUser(userId)).length; } };
    const auditLog = new AuditLog(pool);
    const botSettings = new BotSettings(pool);
    const users = new Users(pool, { adminEmails: ['admin@example.test'] });
    const admin = new Admin({ pool, manager, users, botSettings, auditLog, auth });
    const context = { actorId: adminId, actorEmail: 'admin@example.test', userId: adminId, role: 'admin', impersonating: false, readOnly: false, ip: '203.0.113.9' };
    return { pool, admin, adminId, ownerId, botId, manager, sessions, revoked, auditLog, botSettings, context };
}

databaseTest('kills, blocks and unblocks bots, saving each with an audit entry', async t => {
    const { pool, admin, botId, ownerId, manager, auditLog, botSettings, context } = await setup(t);

    await admin.killBot(context, botId, '  spamming chat  ');
    let [config] = await botSettings.listProfiles(os.tmpdir());
    assert.equal(config.adminState.state, 'killed');
    assert.equal(config.adminState.reason, 'spamming chat');
    await admin.blockBot(context, botId, 'griefing');
    [config] = await botSettings.listProfiles(os.tmpdir());
    assert.deepEqual([config.adminState.state, config.adminState.reason], ['blocked', 'griefing']);
    assert.equal((await pool.query('SELECT admin_by FROM bots')).rows[0].admin_by, context.actorId);
    await admin.unblockBot(context, botId);
    [config] = await botSettings.listProfiles(os.tmpdir());
    assert.equal(config.adminState, null);
    assert.deepEqual(manager.applied, [['bot', botId, 'killed'], ['bot', botId, 'blocked'], ['bot', botId, 'none']]);

    const entries = await auditLog.list();
    assert.deepEqual(entries.map(entry => entry.action), ['bot.unblock', 'bot.block', 'bot.kill']);
    assert.deepEqual({ ...entries[2], id: undefined, at: undefined }, {
        id: undefined,
        at: undefined,
        actorId: context.actorId,
        actorEmail: 'admin@example.test',
        impersonatedUserId: null,
        action: 'bot.kill',
        targetType: 'bot',
        targetId: botId,
        metadata: { slug: 'miner', ownerId, username: 'miner', reason: 'spamming chat' },
        ip: '203.0.113.9'
    });
    assert.deepEqual((await auditLog.list({ limit: 1, before: entries[0].id })).map(entry => entry.action), ['bot.block']);

    await assert.rejects(admin.blockBot(context, '00000000-0000-4000-8000-000000000000'), /Bot was not found/);
    await assert.rejects(admin.blockBot(context, 'miner'), /Bot was not found/);
    await assert.rejects(admin.blockBot(context, botId, 'x'.repeat(201)), /at most 200/);
    assert.equal((await auditLog.list()).length, 3, 'refused actions are not recorded as done');
});

databaseTest('blocking a user signs them out, stops their bots and keeps them out', async t => {
    const { pool, admin, adminId, ownerId, manager, sessions, revoked, auditLog, context } = await setup(t);
    const token = await sessions.create(ownerId);
    assert.ok(await sessions.resolve(token));

    const result = await admin.blockUser(context, ownerId, 'abuse');
    assert.equal(result.user.status, 'blocked');
    assert.deepEqual(result.bots, { bots: 1, stopped: 1 });
    assert.equal(result.sessionsRevoked, 1);
    assert.deepEqual(revoked, [ownerId]);
    assert.equal(await sessions.resolve(token), null);
    const users = new Users(pool, { allowedEmails: ['*'] });
    await assert.rejects(users.signIn({ provider: 'google', subject: 'o', email: 'owner@example.test', emailVerified: true }), /blocked/);

    await admin.unblockUser(context, ownerId);
    assert.deepEqual(manager.applied, [['owner', ownerId, true], ['owner', ownerId, false]]);
    assert.deepEqual((await auditLog.list()).map(entry => [entry.action, entry.metadata.email]), [
        ['user.unblock', 'owner@example.test'], ['user.block', 'owner@example.test']
    ]);

    await assert.rejects(admin.blockUser(context, adminId), /cannot block yourself/);
    const otherAdmin = await insertUser(pool, 'admin2@example.test');
    await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [otherAdmin]);
    await assert.rejects(admin.blockUser(context, otherAdmin), /Admins cannot be blocked/);
    await assert.rejects(admin.blockUser(context, '00000000-0000-4000-8000-000000000000'), /User was not found/);
    assert.equal((await auditLog.list()).length, 2);

    const listed = await admin.listUsers();
    assert.deepEqual(listed.map(user => [user.email, user.botCount]), [
        ['admin2@example.test', 0], ['admin@example.test', 0], ['owner@example.test', 1]
    ]);
    assert.deepEqual((await admin.listBots()).map(bot => [bot.slug, bot.ownerEmail]), [['miner', 'owner@example.test']]);
});

databaseTest('an action whose audit entry cannot be written does not happen', async t => {
    const { admin, botId, ownerId, manager, botSettings, context } = await setup(t);
    admin.auditLog = { record: async () => { throw new Error('audit unavailable'); } };
    await assert.rejects(admin.blockBot(context, botId, 'x'), /audit unavailable/);
    await assert.rejects(admin.blockUser(context, ownerId, 'x'), /audit unavailable/);
    const [config] = await botSettings.listProfiles(os.tmpdir());
    assert.equal(config.adminState, null);
    assert.equal(config.ownerBlocked, false);
    assert.deepEqual(manager.applied, []);
});

databaseTest('the audit log cannot be changed or emptied', async t => {
    const { pool, auditLog, context } = await setup(t);
    await auditLog.record({ actorId: context.actorId, action: 'bot.kill', targetType: 'bot', targetId: 'x' });
    await assert.rejects(pool.query("UPDATE audit_log SET action = 'nothing'"), /append-only/);
    await assert.rejects(pool.query('DELETE FROM audit_log'), /append-only/);
    await assert.rejects(pool.query('TRUNCATE audit_log'), /append-only/);
    assert.equal((await auditLog.list()).length, 1);
    await assert.rejects(auditLog.list({ before: '1; DROP TABLE users' }), /Invalid audit cursor/);
});

databaseTest('blocked owners are marked on their bots', async t => {
    const { pool, ownerId, botSettings } = await setup(t);
    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [ownerId]);
    const [config] = await botSettings.listProfiles(os.tmpdir());
    assert.equal(config.ownerBlocked, true);
});

test('validates reasons', () => {
    assert.equal(validateReason(undefined), null);
    assert.equal(validateReason('   '), null);
    assert.equal(validateReason(' ok '), 'ok');
    assert.throws(() => validateReason('a\nb'), /single line/);
    assert.throws(() => validateReason(5), /text/);
});

async function impersonationSetup(t) {
    const base = await setup(t);
    const config = readAuthConfig({ AUTH_PROVIDER: 'proxy', ADMIN_EMAILS: 'admin@example.test', ALLOWED_EMAILS: '*' });
    const users = new Users(base.pool, config);
    const auth = createAuth({ config, users, sessions: base.sessions, pool: base.pool, logger: { warn() {} } });
    const events = [];
    auth.on('impersonation-changed', event => events.push(event));
    const admin = new Admin({ pool: base.pool, manager: base.manager, users, botSettings: base.botSettings, auditLog: base.auditLog, auth });
    return { ...base, auth, admin, events };
}

databaseTest('an admin session views as a user read-only until it stops, and both ends are audited', async t => {
    const { admin, adminId, ownerId, sessions, auditLog, events, pool, context } = await impersonationSetup(t);
    const token = await sessions.create(adminId);
    const ownerToken = await sessions.create(ownerId);
    const session = await sessions.resolve(token);
    assert.equal(session.impersonating, null);
    const sessionContext = { ...context, tokenHash: session.tokenHash };

    assert.deepEqual(await admin.startImpersonation(sessionContext, ownerId), {
        impersonating: { id: ownerId, email: 'owner@example.test', displayName: null }
    });
    assert.deepEqual((await sessions.resolve(token)).impersonating, { userId: ownerId, email: 'owner@example.test', displayName: null, role: 'user' });
    assert.equal((await sessions.resolve(ownerToken)).impersonating, null, "the user's own session is unchanged");
    assert.deepEqual(events, [{ actorId: adminId, tokenHash: session.tokenHash }]);

    const viewing = { ...sessionContext, userId: ownerId, impersonating: true, readOnly: true };
    await admin.stopImpersonation(viewing);
    assert.equal((await sessions.resolve(token)).impersonating, null);
    assert.deepEqual(await admin.stopImpersonation(sessionContext), { impersonating: null }, 'stopping when not viewing does nothing');

    const entries = await auditLog.list();
    assert.deepEqual(entries.map(entry => [entry.action, entry.targetId, entry.impersonatedUserId, entry.metadata.email]), [
        ['impersonation.stop', ownerId, ownerId, 'owner@example.test'],
        ['impersonation.start', ownerId, null, 'owner@example.test']
    ]);

    await admin.startImpersonation(sessionContext, ownerId);
    await pool.query("UPDATE users SET role = 'user' WHERE id = $1", [adminId]);
    assert.equal((await sessions.resolve(token)).impersonating, null, 'a demoted admin no longer sees as anyone');

    await assert.rejects(admin.startImpersonation(sessionContext, adminId), /as yourself/);
    await assert.rejects(admin.startImpersonation(sessionContext, '00000000-0000-4000-8000-000000000000'), /User was not found/);
    await assert.rejects(admin.startImpersonation({ ...sessionContext, tokenHash: 'gone' }, ownerId), /session has ended/);
    assert.equal((await auditLog.list()).length, 3, 'refused attempts leave no entry');
});

databaseTest('proxy sign-in keeps the view per admin and the audit entry is written first', async t => {
    const { admin, auth, ownerId, auditLog } = await impersonationSetup(t);
    const request = { headers: { 'x-auth-request-user': 'admin', 'x-auth-request-email': 'admin@example.test' } };
    const identity = await auth.authenticate(request);
    assert.equal(identity.impersonating, null);
    const context = { actorId: identity.userId, actorEmail: identity.email, userId: identity.userId, role: 'admin', impersonating: false, readOnly: false, tokenHash: null };

    const realAudit = admin.auditLog;
    admin.auditLog = { record: async () => { throw new Error('audit unavailable'); } };
    await assert.rejects(admin.startImpersonation(context, ownerId), /audit unavailable/);
    assert.equal((await auth.authenticate(request)).impersonating, null, 'nothing changes without its audit entry');
    admin.auditLog = realAudit;

    await admin.startImpersonation(context, ownerId);
    assert.equal((await auth.authenticate(request)).impersonating.userId, ownerId);
    await admin.stopImpersonation({ ...context, userId: ownerId, impersonating: true, readOnly: true });
    assert.equal((await auth.authenticate(request)).impersonating, null);
    assert.equal((await auditLog.list()).length, 2);
});
