import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { BotEvents, commandEvent, retentionDaysFrom } from '../server/bot-events.js';
import { Admin } from '../server/admin.js';
import { Users } from '../server/users.js';
import { createTestPool, databaseTest, insertUser } from './helpers/postgres.js';

const BOT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '11111111-1111-4111-8111-111111111111';

test('keeps full command lines but never sign-in arguments or plain chat', () => {
    assert.deepEqual(commandEvent('/tp Ana 10 64 -3'), { label: '/tp', detail: { text: '/tp Ana 10 64 -3' } });
    assert.deepEqual(commandEvent('/Pay Bob 100'), { label: '/pay', detail: { text: '/Pay Bob 100' } });
    assert.deepEqual(commandEvent('/login hunter2'), { label: '/login', detail: { text: '/login [redacted]', redacted: true } });
    assert.deepEqual(commandEvent('/register pw pw'), { label: '/register', detail: { text: '/register [redacted]', redacted: true } });
    assert.deepEqual(commandEvent('/authme:login pw').detail.text, '/authme:login [redacted]');
    assert.deepEqual(commandEvent('/login'), { label: '/login', detail: { text: '/login' } });
    assert.equal(commandEvent('hello everyone'), null);
    assert.equal(commandEvent(''), null);
    assert.equal(retentionDaysFrom(undefined), 365);
    assert.equal(retentionDaysFrom('0'), 0);
    assert.equal(retentionDaysFrom('30'), 30);
    assert.throws(() => retentionDaysFrom('-1'), /whole number/);
    assert.throws(() => retentionDaysFrom('1.5'), /whole number/);
});

function fakeManager() {
    const manager = new EventEmitter();
    manager.getBot = id => (id === BOT ? { id, host: 'play.example.net', port: 25565 } : null);
    manager.ownerOf = id => (id === BOT ? OWNER : null);
    manager.getSnapshot = () => [{ id: BOT, status: 'online', adminState: null }, { id: 'b2', status: 'stopped', adminState: { state: 'blocked' } }];
    return manager;
}

databaseTest('records connects, kicks, deaths, commands and sign-in failures from manager events', async t => {
    const pool = await createTestPool(t);
    const events = new BotEvents(pool, { flushMs: 5 });
    const manager = fakeManager();
    const detach = events.attach(manager);
    manager.emit('bot-state', { id: BOT, status: 'connecting' });
    manager.emit('bot-state', { id: BOT, status: 'online' });
    manager.emit('bot-state', { id: BOT, status: 'online' });
    manager.emit('bot-command', { id: BOT, command: '/home base' });
    manager.emit('bot-command', { id: BOT, command: 'hi all' });
    manager.emit('bot-command', { id: BOT, command: '/login secret' });
    manager.emit('bot-death', { id: BOT });
    manager.emit('bot-disconnected', { id: BOT, kicked: true, reason: 'Flying is not enabled' });
    manager.emit('bot-authentication', { id: BOT, authentication: { status: 'required' } });
    manager.emit('bot-authentication', { id: BOT, authentication: { status: 'failed', error: 'Device code expired' } });
    detach();
    manager.emit('bot-death', { id: BOT });
    await events.close();

    const { rows } = await pool.query('SELECT bot_id, owner_id, type, host, port, label, detail FROM bot_events ORDER BY id');
    assert.deepEqual(rows.map(row => [row.type, row.label, row.detail.text ?? null]), [
        ['connect', null, null],
        ['command', '/home', '/home base'],
        ['command', '/login', '/login [redacted]'],
        ['death', null, null],
        ['kick', 'Flying is not enabled', null],
        ['auth_failure', 'Device code expired', null]
    ]);
    assert.deepEqual([rows[0].bot_id, rows[0].owner_id, rows[0].host, rows[0].port], [BOT, OWNER, 'play.example.net', 25565]);
    assert.equal(JSON.stringify(rows).includes('secret'), false);
});

databaseTest('aggregates activity per day and drops events past the retention period', async t => {
    const pool = await createTestPool(t);
    const insert = (type, ageDays, label = null, detail = {}) => pool.query(
        `INSERT INTO bot_events (at, bot_id, owner_id, type, host, port, label, detail)
         VALUES (now() - make_interval(days => $1), $2, $3, $4, 'play.example.net', 25565, $5, $6)`,
        [ageDays, BOT, OWNER, type, label, detail]
    );
    await insert('connect', 0);
    await insert('connect', 0);
    await insert('connect', 2);
    await insert('kick', 2, 'Flying is not enabled');
    await insert('disconnect', 1, 'Server closed');
    await insert('command', 0, '/tp', { text: '/tp Ana' });
    await insert('command', 1, '/tp', { text: '/tp Ana' });
    await insert('command', 1, '/home', { text: '/home' });
    await insert('auth_failure', 1, 'Device code expired');
    await insert('connect', 40);

    const events = new BotEvents(pool, { retentionDays: 30 });
    const stats = await events.stats({ days: 7 });
    assert.equal(stats.days, 7);
    assert.equal(stats.daily.length, 8, 'every day of the window, empty ones included');
    assert.equal(stats.daily.reduce((sum, day) => sum + day.connects, 0), 3, 'the 40-day-old connect is outside the window');
    assert.equal(stats.daily.at(-1).connects, 2);
    assert.deepEqual(stats.totals, { connect: 3, disconnect: 1, kick: 1, death: 0, command: 3, auth_failure: 1 });
    assert.deepEqual(stats.servers, [{ host: 'play.example.net', port: 25565, count: 3 }]);
    assert.deepEqual(stats.commands, [{ name: '/tp', count: 2 }, { name: '/home', count: 1 }]);
    assert.deepEqual(stats.commandLines, [{ text: '/tp Ana', count: 2 }, { text: '/home', count: 1 }]);
    assert.deepEqual(stats.disconnectReasons.map(row => [row.type, row.reason]).sort(), [['disconnect', 'Server closed'], ['kick', 'Flying is not enabled']]);
    assert.deepEqual(stats.authFailures, [{ error: 'Device code expired', count: 1 }]);
    assert.equal((await events.stats({ days: 9999 })).days, 365);

    assert.equal(await new BotEvents(pool, { retentionDays: 0 }).purge(), 0, '0 keeps everything');
    assert.equal(await events.purge(), 1);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM bot_events')).rows[0].count, 9);
});

databaseTest('admin stats add users, bots and bots per user', async t => {
    const pool = await createTestPool(t);
    const ana = await insertUser(pool, 'ana@example.test');
    await insertUser(pool, 'ben@example.test');
    await pool.query("UPDATE users SET last_login_at = now() WHERE id = $1", [ana]);
    await pool.query("INSERT INTO bots (owner_id, slug, profile) VALUES ($1, 'a', '{}'), ($1, 'b', '{}')", [ana]);
    const admin = new Admin({ pool, manager: fakeManager(), users: new Users(pool), botEvents: new BotEvents(pool) });
    const stats = await admin.stats({ days: 30 });
    assert.deepEqual(stats.users, { total: 2, blocked: 0, active: 1 });
    assert.deepEqual(stats.bots, { total: 2, online: 1, blocked: 1 });
    assert.deepEqual(stats.botsPerUser, [{ userId: ana, email: 'ana@example.test', count: 2 }]);
});
