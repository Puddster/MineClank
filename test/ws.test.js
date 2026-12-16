import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createControlServer } from '../server/ws.js';
import { PinBoards } from '../server/pin-boards.js';
import { NotificationSettings, defaultNotificationSettings } from '../server/notification-settings.js';
import { PushNotifications } from '../server/push-notifications.js';
import { BOT_NOT_FOUND, createActionHandlers, dispatchAction, PERMISSIONS, ROLE_PERMISSIONS, SCOPES } from '../server/ws-actions.js';
import { createTestPool, databaseTest, insertBot, insertUser } from './helpers/postgres.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BETA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

class FakeManager extends EventEmitter {
    constructor() {
        super();
        this.bots = [{ id: ALPHA, slug: 'alpha', username: 'Alpha', status: 'online', autoStart: true, logs: [] }];
        this.owners = new Map([[ALPHA, USER_ID]]);
        this.commands = [];
    }

    getSnapshot(ownerId) {
        return ownerId === undefined ? this.bots : this.bots.filter(bot => this.owners.get(bot.id) === ownerId);
    }

    ownerOf(id) {
        return this.owners.get(id) ?? null;
    }

    async start(id) {
        return { id, status: 'online' };
    }

    async stop(id) {
        return { id, status: 'stopped' };
    }

    async resetMicrosoftAuthentication(id) {
        return { id, status: 'stopped', authenticationReset: true };
    }

    async startMicrosoftAuthentication(id) {
        return { id, status: 'connecting', authenticationStarted: true };
    }

    async refreshMinecraftSkin(id) {
        return { id, skinFound: true };
    }

    setAutoStart(id, enabled) {
        return { id, autoStart: enabled };
    }

    createBotProfile(ownerId, slug, profile, autoStart) {
        this.owners.set(BETA, ownerId);
        return { id: BETA, slug, username: profile.username, autoStart };
    }

    async updateBotProfile(id, profile, autoStart) {
        return { id, username: profile.username, autoStart, updated: true };
    }

    async deleteBotProfile(id) {
        return { id, deleted: true };
    }

    sendCommand(id, command) {
        this.commands.push({ id, command });
        return { id, sent: command };
    }

    async completeCommand(id, command) {
        return command === '/lem' ? ['lemons'] : [];
    }

    async moveInventoryItem(id, sourceSlot, destinationSlot) {
        return { id, sourceSlot, destinationSlot, moved: 2 };
    }

    async clickInventorySlot(id, slot, mouseButton, mode) {
        return { id, slot, mouseButton, mode, clicked: null };
    }

    async dropInventoryItem(id, slot) {
        return { id, slot, dropped: 1 };
    }

    async dropInventoryStack(id, slot) {
        return { id, slot, dropped: 4 };
    }

    async clickOpenWindowSlot(id, windowId, slot, mouseButton, mode) {
        return { id, windowId, slot, mouseButton, mode, clicked: 'Diamond' };
    }

    async closeOpenWindow(id, windowId) {
        return { id, windowId, closed: true };
    }
}

class FakeSavedMessages {
    constructor() {
        this.messages = [];
    }

    list(ownerId) {
        assert.ok(ownerId);
        return this.messages;
    }

    has(ownerId, messageId) {
        return this.messages.some(message => message.id === messageId);
    }

    create(ownerId, entry) {
        const saved = { id: 'saved-1', ...entry };
        this.messages.push(saved);
        return saved;
    }

    update(ownerId, messageId, entry) {
        const index = this.messages.findIndex(message => message.id === messageId);
        if (index < 0) throw new Error('Saved message was not found');
        this.messages[index] = { id: messageId, ...entry };
        return this.messages[index];
    }

    delete(ownerId, messageId) {
        this.messages = this.messages.filter(message => message.id !== messageId);
        return { id: messageId };
    }
}

const testIdentity = { userId: USER_ID, email: 'player@example.com', role: 'user', tokenHash: 'session-1' };

const otherIdentity = { userId: OTHER_USER_ID, email: 'other@example.com', role: 'user', tokenHash: 'session-2' };
// An admin (the other user, promoted) viewing as the first user.
const viewerIdentity = {
    userId: OTHER_USER_ID, email: 'admin@example.com', role: 'admin', tokenHash: 'session-3',
    impersonating: { userId: USER_ID, email: 'player@example.com', displayName: null, role: 'user' }
};

// The x-test-user header picks the other user, so one server can hold sockets of two users.
function fakeAuth({ identity = testIdentity, provider = 'google', checkSessions } = {}) {
    const listeners = new Map();
    return {
        provider,
        checkSessions,
        authenticate: async request => ({ other: otherIdentity, viewer: viewerIdentity }[request.headers['x-test-user']] ?? identity),
        createRouter: () => (_request, _response, next) => next(),
        on: (event, listener) => listeners.set(event, listener),
        emit: (event, value) => listeners.get(event)?.(value)
    };
}

function upgradeStatus(url, origin = 'http://localhost:5173') {
    return new Promise(resolveStatus => {
        const socket = new WebSocket(url, { headers: { origin } });
        socket.once('unexpected-response', (_request, response) => {
            resolveStatus(response.statusCode);
            response.resume();
        });
        socket.once('error', () => {});
    });
}

async function openServer(t, options = {}) {
    const manager = new FakeManager();
    const app = createControlServer({
        manager,
        auth: fakeAuth(),
        staticDir: 'missing-dist-for-test',
        allowedOrigins: ['http://localhost:5173'],
        ...options
    });
    const address = await app.listen(0, '127.0.0.1');
    t.after(() => app.close());
    return {
        manager,
        app,
        origin: `http://127.0.0.1:${address.port}`,
        url: `ws://127.0.0.1:${address.port}/ws`
    };
}

function nextSocketMessage(socket, expectedType) {
    return new Promise((resolve, reject) => {
        const handleMessage = data => {
            const message = JSON.parse(data.toString());
            if (expectedType && message.type !== expectedType) return;
            socket.off('message', handleMessage);
            socket.off('error', handleError);
            resolve(message);
        };
        const handleError = error => {
            socket.off('message', handleMessage);
            reject(error);
        };
        socket.on('message', handleMessage);
        socket.on('error', handleError);
    });
}

test('streams a snapshot and dispatches validated bot commands', async t => {
    const { manager, url } = await openServer(t);
    const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const firstMessage = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    await once(socket, 'open');
    assert.deepEqual(await firstMessage, { type: 'snapshot', bots: manager.getSnapshot() });

    const updatedSnapshot = nextSocketMessage(socket, 'snapshot');
    manager.bots[0].username = 'Alpha Updated';
    manager.emit('snapshot', manager.getSnapshot());
    assert.equal((await updatedSnapshot).bots[0].username, 'Alpha Updated');

    const actionResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: '/survival', requestId: 'hop-1' }));
    assert.deepEqual(await actionResult, {
        type: 'action:result',
        requestId: 'hop-1',
        ok: true,
        result: { id: ALPHA, sent: '/survival' }
    });
    assert.deepEqual(manager.commands, [{ id: ALPHA, command: '/survival' }]);

    const chatResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: 'Hello server', requestId: 'chat-1' }));
    assert.deepEqual(await chatResult, {
        type: 'action:result',
        requestId: 'chat-1',
        ok: true,
        result: { id: ALPHA, sent: 'Hello server' }
    });
    assert.deepEqual(manager.commands, [
        { id: ALPHA, command: '/survival' },
        { id: ALPHA, command: 'Hello server' }
    ]);

    const autoStartResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:auto-start',
        id: ALPHA,
        enabled: false,
        requestId: 'auto-start-1'
    }));
    assert.deepEqual(await autoStartResult, {
        type: 'action:result',
        requestId: 'auto-start-1',
        ok: true,
        result: { id: ALPHA, autoStart: false }
    });

    const authResetResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:auth-reset',
        id: ALPHA,
        requestId: 'auth-reset-1'
    }));
    assert.deepEqual(await authResetResult, {
        type: 'action:result',
        requestId: 'auth-reset-1',
        ok: true,
        result: { id: ALPHA, status: 'stopped', authenticationReset: true }
    });

    const authStartResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:auth-start',
        id: ALPHA,
        requestId: 'auth-start-1'
    }));
    assert.deepEqual(await authStartResult, {
        type: 'action:result',
        requestId: 'auth-start-1',
        ok: true,
        result: { id: ALPHA, status: 'connecting', authenticationStarted: true }
    });

    const skinRefreshResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:skin-refresh',
        id: ALPHA,
        requestId: 'skin-refresh-1'
    }));
    assert.deepEqual(await skinRefreshResult, {
        type: 'action:result',
        requestId: 'skin-refresh-1',
        ok: true,
        result: { id: ALPHA, skinFound: true }
    });

    const authEvent = nextSocketMessage(socket, 'bot:authentication');
    manager.emit('bot-authentication', {
        id: ALPHA,
        authentication: {
            status: 'required',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://microsoft.com/devicelogin'
        },
        device_code: 'must-not-be-sent'
    });
    const authenticationMessage = await authEvent;
    assert.deepEqual(authenticationMessage, {
        type: 'bot:authentication',
        id: ALPHA,
        authentication: {
            status: 'required',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://microsoft.com/devicelogin'
        }
    });
    assert.equal(JSON.stringify(authenticationMessage).includes('must-not-be-sent'), false);

    const createProfileResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:profile-create',
        slug: 'beta',
        profile: { username: 'Beta', host: 'server.test' },
        autoStart: true,
        requestId: 'profile-create-1'
    }));
    assert.deepEqual(await createProfileResult, {
        type: 'action:result',
        requestId: 'profile-create-1',
        ok: true,
        result: { id: BETA, slug: 'beta', username: 'Beta', autoStart: true }
    });

    const updateProfileResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:profile-update',
        id: BETA,
        profile: { username: 'Beta Updated', host: 'new.server.test' },
        autoStart: false,
        requestId: 'profile-update-1'
    }));
    assert.deepEqual(await updateProfileResult, {
        type: 'action:result',
        requestId: 'profile-update-1',
        ok: true,
        result: { id: BETA, username: 'Beta Updated', autoStart: false, updated: true }
    });

    const deleteProfileResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:profile-delete',
        id: BETA,
        requestId: 'profile-delete-1'
    }));
    assert.deepEqual(await deleteProfileResult, {
        type: 'action:result',
        requestId: 'profile-delete-1',
        ok: true,
        result: { id: BETA, deleted: true }
    });

    const inventoryClickResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'bot:inventory-click',
        id: ALPHA,
        slot: 10,
        mouseButton: 1,
        mode: 1,
        requestId: 'inventory-click-1'
    }));
    assert.deepEqual(await inventoryClickResult, {
        type: 'action:result',
        requestId: 'inventory-click-1',
        ok: true,
        result: { id: ALPHA, slot: 10, mouseButton: 1, mode: 1, clicked: null }
    });

    const completionResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:complete', id: ALPHA, command: '/lem', requestId: 'complete-1' }));
    assert.deepEqual(await completionResult, {
        type: 'bot:completion', requestId: 'complete-1', suggestions: ['lemons']
    });

    const inventoryResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:inventory-move', id: ALPHA, sourceSlot: 36, destinationSlot: 37, requestId: 'move-1' }));
    assert.deepEqual(await inventoryResult, {
        type: 'action:result', requestId: 'move-1', ok: true,
        result: { id: ALPHA, sourceSlot: 36, destinationSlot: 37, moved: 2 }
    });

    const dropOneResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:inventory-drop-one', id: ALPHA, slot: 37, requestId: 'drop-1' }));
    assert.equal((await dropOneResult).result.dropped, 1);

    const dropStackResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:inventory-drop-stack', id: ALPHA, slot: 37, requestId: 'drop-stack' }));
    assert.equal((await dropStackResult).result.dropped, 4);

    const menuClickResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({
        type: 'bot:window-click',
        id: ALPHA,
        windowId: 7,
        slot: 13,
        mouseButton: 1,
        mode: 1,
        requestId: 'menu-click'
    }));
    assert.deepEqual(await menuClickResult, {
        type: 'action:result', requestId: 'menu-click', ok: true,
        result: { id: ALPHA, windowId: 7, slot: 13, mouseButton: 1, mode: 1, clicked: 'Diamond' }
    });

    const menuCloseResult = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'bot:window-close', id: ALPHA, windowId: 7, requestId: 'menu-close' }));
    assert.deepEqual(await menuCloseResult, {
        type: 'action:result', requestId: 'menu-close', ok: true,
        result: { id: ALPHA, windowId: 7, closed: true }
    });
    socket.close();
});

test('sends direct messages to all of the owner\'s clients and includes history in new snapshots', async t => {
    const { manager, url } = await openServer(t);
    manager.bots[0].directMessages = [];
    const first = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const second = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const snapshots = [nextSocketMessage(first, 'snapshot'), nextSocketMessage(second, 'snapshot')];
    await Promise.all(snapshots);
    const entry = { at: '2026-01-01T00:00:00.000Z', player: 'Puddster', direction: 'incoming', text: 'TEST' };
    const messages = [nextSocketMessage(first, 'bot:direct-message'), nextSocketMessage(second, 'bot:direct-message')];
    manager.bots[0].directMessages.push(entry);
    manager.emit('bot-direct-message', { id: ALPHA, entry });
    assert.deepEqual(await Promise.all(messages), [
        { type: 'bot:direct-message', id: ALPHA, entry },
        { type: 'bot:direct-message', id: ALPHA, entry }
    ]);
    first.close();
    second.close();
    const reconnected = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const snapshot = await nextSocketMessage(reconnected, 'snapshot');
    assert.deepEqual(snapshot.bots[0].directMessages, [entry]);
    reconnected.close();
});

test('streams and updates the user\'s saved-message library', async t => {
    const savedMessages = new FakeSavedMessages();
    const { url } = await openServer(t, { savedMessages });
    const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const snapshotPromise = nextSocketMessage(socket, 'snapshot');
    const savedSnapshotPromise = nextSocketMessage(socket, 'saved-messages:snapshot');
    await once(socket, 'open');
    assert.equal((await snapshotPromise).type, 'snapshot');
    assert.deepEqual(await savedSnapshotPromise, {
        type: 'saved-messages:snapshot',
        messages: []
    });

    const createUpdate = nextSocketMessage(socket, 'saved-messages:update');
    const createResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'saved-message:create',
        entry: { title: 'Welcome', category: 'Chat', message: 'Hello {{player}}' },
        requestId: 'saved-create'
    }));
    assert.deepEqual(await createUpdate, {
        type: 'saved-messages:update',
        messages: [{ id: 'saved-1', title: 'Welcome', category: 'Chat', message: 'Hello {{player}}' }]
    });
    assert.deepEqual(await createResult, {
        type: 'action:result',
        requestId: 'saved-create',
        ok: true,
        result: { id: 'saved-1', title: 'Welcome', category: 'Chat', message: 'Hello {{player}}' }
    });

    const deleteUpdate = nextSocketMessage(socket, 'saved-messages:update');
    const deleteResult = nextSocketMessage(socket, 'action:result');
    socket.send(JSON.stringify({
        type: 'saved-message:delete',
        messageId: 'saved-1',
        requestId: 'saved-delete'
    }));
    assert.deepEqual(await deleteUpdate, { type: 'saved-messages:update', messages: [] });
    assert.deepEqual(await deleteResult, {
        type: 'action:result',
        requestId: 'saved-delete',
        ok: true,
        result: { id: 'saved-1' }
    });
    socket.close();
});

async function ownedBotPool(t) {
    const pool = await createTestPool(t);
    await insertUser(pool, 'player@example.com', USER_ID);
    await insertBot(pool, { id: ALPHA, ownerId: USER_ID, slug: 'alpha' });
    return pool;
}

databaseTest('synchronizes pin boards and removes deleted message references', async t => {
    const pinBoards = new PinBoards(await ownedBotPool(t));
    const savedMessages = new FakeSavedMessages();
    savedMessages.create({ title: 'Welcome', category: '', message: 'Hello' });
    const { url } = await openServer(t, { savedMessages, pinBoards });
    const first = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const second = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const snapshots = [nextSocketMessage(first, 'pin-boards:snapshot'), nextSocketMessage(second, 'pin-boards:snapshot')];
    assert.deepEqual(await Promise.all(snapshots), [
        { type: 'pin-boards:snapshot', boards: {} }, { type: 'pin-boards:snapshot', boards: {} }
    ]);
    const pin = { type: 'message', ref: 'saved-1' };
    const updates = [nextSocketMessage(first, 'pin-board:update'), nextSocketMessage(second, 'pin-board:update')];
    const result = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'pin-board:set', id: ALPHA, pin, enabled: true, requestId: 'pin' }));
    assert.deepEqual(await Promise.all(updates), [
        { type: 'pin-board:update', id: ALPHA, pins: [pin] },
        { type: 'pin-board:update', id: ALPHA, pins: [pin] }
    ]);
    assert.equal((await result).ok, true);
    const removed = nextSocketMessage(second, 'pin-board:update');
    const deletion = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'saved-message:delete', messageId: 'saved-1', requestId: 'delete' }));
    assert.deepEqual(await removed, { type: 'pin-board:update', id: ALPHA, pins: [] });
    assert.equal((await deletion).ok, true);
    const invalid = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'pin-board:set', id: ALPHA, pin, enabled: true, requestId: 'missing' }));
    assert.match((await invalid).error, /not found/);
    const statusPin = { type: 'status', ref: 'health' };
    const statusUpdate = nextSocketMessage(second, 'pin-board:update');
    const statusResult = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'pin-board:set', id: ALPHA, pin: statusPin, enabled: true, requestId: 'status' }));
    assert.deepEqual((await statusUpdate).pins, [statusPin]);
    assert.equal((await statusResult).ok, true);
    const reconnected = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    assert.deepEqual(await nextSocketMessage(reconnected, 'pin-boards:snapshot'), {
        type: 'pin-boards:snapshot', boards: { [ALPHA]: [statusPin] }
    });
    const stale = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'pin-board:move', id: ALPHA, source: statusPin,
        target: { type: 'status', ref: 'air' }, after: true, requestId: 'stale' }));
    assert.match((await stale).error, /changed/);
    const removedBot = nextSocketMessage(second, 'pin-board:update');
    const deletedBot = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'bot:profile-delete', id: ALPHA, requestId: 'delete-bot' }));
    assert.deepEqual(await removedBot, { type: 'pin-board:update', id: ALPHA, pins: [] });
    assert.equal((await deletedBot).ok, true);
    reconnected.close();
    first.close();
    second.close();
});

databaseTest('shares notification settings and validates device actions', async t => {
    const notificationSettings = new NotificationSettings(await ownedBotPool(t));
    await notificationSettings.load();
    const sent = [];
    const pushNotifications = await new PushNotifications(notificationSettings, { send: async (...args) => { sent.push(args); } }).initialize();
    const { url } = await openServer(t, { notificationSettings, pushNotifications });
    const first = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const second = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const snapshots = await Promise.all([nextSocketMessage(first, 'notification-settings:snapshot'), nextSocketMessage(second, 'notification-settings:snapshot')]);
    assert.equal(snapshots[0].publicKey, pushNotifications.publicKey);
    assert.deepEqual(snapshots[0].settings, {});
    const settings = { ...defaultNotificationSettings, death: true };
    const update = nextSocketMessage(second, 'notification-settings:update');
    const result = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'notifications:settings', id: ALPHA, settings, requestId: 'save' }));
    assert.deepEqual(await update, { type: 'notification-settings:update', id: ALPHA, settings });
    assert.equal((await result).ok, true);
    const invalid = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'notifications:settings', id: 'missing', settings, requestId: 'invalid' }));
    assert.match((await invalid).error, /not found/);
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: {
        p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url')
    } };
    const subscribed = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'notifications:subscribe', subscription, requestId: 'subscribe' }));
    assert.equal((await subscribed).ok, true);
    const tested = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'notifications:test', endpoint: subscription.endpoint, requestId: 'test' }));
    assert.equal((await tested).ok, true);
    assert.equal(sent.length, 1);
    const removed = nextSocketMessage(first, 'action:result');
    first.send(JSON.stringify({ type: 'notifications:unsubscribe', endpoint: subscription.endpoint, requestId: 'remove' }));
    assert.equal((await removed).ok, true);
    assert.equal((await notificationSettings.listSubscriptions(USER_ID)).length, 0);
    first.close();
    second.close();
});

test('rejects websocket and API access without a signed-in user', async t => {
    const { url, origin } = await openServer(t, { auth: fakeAuth({ identity: null }) });
    assert.equal(await upgradeStatus(url), 401);
    assert.equal((await fetch(`${origin}/api/bots`)).status, 401);
});

test('accepts only configured origins when the proxy provides sign-in', async t => {
    const { url, origin } = await openServer(t, { auth: fakeAuth({ provider: 'proxy' }) });
    assert.equal(await upgradeStatus(url, origin), 403);
});

test('closes sockets whose session was signed out', async t => {
    const auth = fakeAuth();
    const { url } = await openServer(t, { auth });
    const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    await nextSocketMessage(socket, 'snapshot');
    const closed = once(socket, 'close');
    auth.emit('session-revoked', 'another-session');
    auth.emit('session-revoked', testIdentity.tokenHash);
    const [code] = await closed;
    assert.equal(code, 4001);
});

test('allows same-origin websocket access in production with Google sign-in', async t => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    let server;
    try {
        server = await openServer(t);
    } finally {
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previousNodeEnv;
    }

    const socket = new WebSocket(server.url, { headers: { origin: server.origin } });
    const snapshot = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    await once(socket, 'open');
    assert.deepEqual(await snapshot, { type: 'snapshot', bots: server.manager.getSnapshot() });
    socket.close();
});

test('rejects invalid browser origins', async t => {
    const { url } = await openServer(t);
    const responseStatus = await new Promise(resolveStatus => {
        const socket = new WebSocket(url, { headers: { origin: 'https://untrusted.example' } });
        socket.once('unexpected-response', (_request, response) => {
            resolveStatus(response.statusCode);
            response.resume();
        });
        socket.once('error', () => {});
    });
    assert.equal(responseStatus, 403);
});

test('allows same-origin websocket access for local non-production use', async t => {
    const { manager, origin, url } = await openServer(t);
    const socket = new WebSocket(url, { headers: { origin } });
    const snapshot = new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())));
        socket.once('error', reject);
    });
    await once(socket, 'open');
    assert.deepEqual(await snapshot, { type: 'snapshot', bots: manager.getSnapshot() });
    socket.close();
});

test('serves locally generated item sprite maps', async t => {
    const iconDirectory = await mkdtemp(join(tmpdir(), 'mineclank-item-icons-'));
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await writeFile(join(iconDirectory, 'food-sprites.svg'), svg);
    t.after(() => rm(iconDirectory, { recursive: true, force: true }));

    const { origin } = await openServer(t, { localItemIconsDir: iconDirectory });
    const response = await fetch(`${origin}/item-icons/food-sprites.svg`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), svg);
});
// A manager whose every method except ownerOf records the call, so a refused request is provably never handled.
function spyManager() {
    const calls = [];
    const manager = new Proxy({}, {
        get: (_target, name) => {
            if (name === 'ownerOf') return id => (id === ALPHA ? USER_ID : null);
            if (name === 'then') return undefined;
            return (...args) => { calls.push([name, ...args]); return {}; };
        }
    });
    return { manager, calls };
}

function spyStore(calls, label) {
    return new Proxy({}, {
        get: (_target, name) => (name === 'then' ? undefined : (...args) => { calls.push([`${label}.${String(name)}`, ...args]); return {}; })
    });
}

function allActions() {
    const { manager, calls } = spyManager();
    const actions = createActionHandlers({
        manager,
        savedMessages: spyStore(calls, 'savedMessages'),
        pinBoards: spyStore(calls, 'pinBoards'),
        notificationSettings: spyStore(calls, 'notificationSettings'),
        pushNotifications: spyStore(calls, 'pushNotifications'),
        notificationMonitor: spyStore(calls, 'notificationMonitor'),
        broadcastSavedMessages: (...args) => calls.push(['broadcastSavedMessages', ...args]),
        broadcastPinBoard: (...args) => calls.push(['broadcastPinBoard', ...args]),
        broadcastNotificationSettings: (...args) => calls.push(['broadcastNotificationSettings', ...args])
    });
    return { actions, manager, calls };
}

const ownerContext = { actorId: USER_ID, userId: USER_ID, role: 'user', impersonating: false, readOnly: false };
const otherContext = { actorId: OTHER_USER_ID, userId: OTHER_USER_ID, role: 'user', impersonating: false, readOnly: false };

test('every action declares a known scope and permission', () => {
    const { actions } = allActions();
    assert.ok(actions.size > 20);
    for (const [type, action] of actions) {
        assert.ok(SCOPES.includes(action.scope), `${type} declares a scope`);
        assert.ok(PERMISSIONS[action.permission], `${type} declares a permission`);
        assert.equal(typeof action.handler, 'function', `${type} has a handler`);
    }
});

test('every bot action refuses a bot of another user, an unknown bot and a malformed id without running', async () => {
    const { actions, manager, calls } = allActions();
    const botActions = [...actions].filter(([, action]) => action.scope === 'bot').map(([type]) => type);
    assert.ok(botActions.includes('bot:command') && botActions.includes('pin-board:set') && botActions.includes('notifications:settings'));
    for (const type of botActions) {
        for (const [context, id] of [[otherContext, ALPHA], [ownerContext, BETA], [ownerContext, 'alpha'], [ownerContext, undefined], [ownerContext, { id: ALPHA }]]) {
            await assert.rejects(
                dispatchAction(actions, manager, context, { type, id, command: '/x', enabled: true, pin: { type: 'status', ref: 'health' } }),
                error => error.message === BOT_NOT_FOUND,
                `${type} with ${JSON.stringify(id)} as ${context.userId}`
            );
        }
    }
    assert.deepEqual(calls, [], 'no handler ran');
    await dispatchAction(actions, manager, ownerContext, { type: 'bot:command', id: ALPHA, command: '/x' });
    assert.deepEqual(calls, [['sendCommand', ALPHA, '/x']]);
});

test('user actions act on the caller and the dispatcher refuses undeclared, unpermitted and read-only requests', async () => {
    const { actions, manager, calls } = allActions();
    await dispatchAction(actions, manager, otherContext, { type: 'saved-message:create', entry: {} });
    await dispatchAction(actions, manager, otherContext, { type: 'bot:profile-create', slug: 'mine', profile: {}, autoStart: true });
    assert.deepEqual(calls.map(call => call.slice(0, 2)), [
        ['savedMessages.create', OTHER_USER_ID],
        ['broadcastSavedMessages', OTHER_USER_ID],
        ['createBotProfile', OTHER_USER_ID]
    ]);
    calls.length = 0;

    const undeclared = new Map([['legacy:action', async () => calls.push('ran')]]);
    await assert.rejects(dispatchAction(undeclared, manager, ownerContext, { type: 'legacy:action' }), /Unsupported action/);
    await assert.rejects(dispatchAction(actions, manager, ownerContext, { type: 'nope' }), /Unsupported action/);
    await assert.rejects(dispatchAction(actions, manager, { ...ownerContext, role: 'guest' }, { type: 'bot:command', id: ALPHA }), /permission/);
    await assert.rejects(dispatchAction(actions, manager, { ...ownerContext, userId: null }, { type: 'saved-message:create' }), /permission/);
    const mutating = [...actions].filter(([, action]) => PERMISSIONS[action.permission].mutates).map(([type]) => type);
    assert.ok(mutating.includes('admin:bot-block') && mutating.includes('bot:command'));
    for (const type of mutating) {
        await assert.rejects(dispatchAction(actions, manager, { ...ownerContext, role: 'admin', readOnly: true }, { type, id: ALPHA }), /read-only/, type);
    }
    assert.deepEqual(calls, []);
});

test('sends bot events, snapshots and API results only to the bot owner', async t => {
    const { manager, url, origin } = await openServer(t);
    const connect = async other => {
        const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173', ...(other ? { 'x-test-user': 'other' } : {}) } });
        const snapshot = await nextSocketMessage(socket, 'snapshot');
        return { socket, snapshot, received: [] };
    };
    const owner = await connect(false);
    const other = await connect(true);
    assert.deepEqual(owner.snapshot.bots.map(bot => bot.id), [ALPHA]);
    assert.deepEqual(other.snapshot.bots, []);
    other.socket.on('message', data => other.received.push(JSON.parse(data.toString()).type));

    const ownerEvents = Promise.all(['bot:state', 'bot:log', 'bot:direct-message', 'bot:authentication', 'snapshot']
        .map(type => nextSocketMessage(owner.socket, type)));
    manager.emit('bot-state', manager.bots[0]);
    manager.emit('bot-log', { id: ALPHA, entry: { text: 'secret coordinates' } });
    manager.emit('bot-direct-message', { id: ALPHA, entry: { text: 'private' } });
    manager.emit('bot-authentication', { id: ALPHA, authentication: { status: 'required', userCode: 'CODE' } });
    manager.emit('snapshot', manager.getSnapshot());
    await ownerEvents;

    const refused = nextSocketMessage(other.socket, 'action:result');
    other.socket.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: '/pay other 1000', requestId: 'steal' }));
    assert.deepEqual(await refused, { type: 'action:result', requestId: 'steal', ok: false, error: BOT_NOT_FOUND });
    assert.deepEqual(manager.commands, []);
    assert.deepEqual(other.received, ['snapshot', 'action:result'], 'the other user saw only their own empty snapshot');

    const asOther = await fetch(`${origin}/api/bots`, { headers: { 'x-test-user': 'other' } });
    assert.deepEqual(await asOther.json(), { bots: [] });
    assert.deepEqual((await (await fetch(`${origin}/api/bots`)).json()).bots.map(bot => bot.id), [ALPHA]);
    owner.socket.close();
    other.socket.close();
});

test('admin actions are admin-only and use the same dispatcher over HTTP', async t => {
    const calls = [];
    const admin = {
        listUsers: async () => [{ id: USER_ID }],
        blockBot: async (context, id, reason) => { calls.push(['blockBot', context.actorId, context.ip, id, reason]); return { id }; }
    };
    const adminIdentity = { ...testIdentity, role: 'admin' };
    const auth = fakeAuth({ identity: adminIdentity });
    const { origin, url, manager } = await openServer(t, { auth, admin, allowedOrigins: [] });
    const post = (body, headers = {}) => fetch(`${origin}/api/admin/actions`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body)
    });

    const listed = await post({ type: 'admin:users' });
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { ok: true, result: { users: [{ id: USER_ID }] } });
    assert.deepEqual(await (await post({ type: 'admin:bot-block', id: ALPHA, reason: 'r' })).json(), { ok: true, result: { id: ALPHA } });
    assert.equal(calls[0][0], 'blockBot');
    assert.equal(calls[0][1], USER_ID);
    assert.match(calls[0][2], /127\.0\.0\.1/, 'the audit context carries the client address');

    const asUser = await post({ type: 'admin:users' }, { 'x-test-user': 'other' });
    assert.equal(asUser.status, 403);
    assert.equal((await asUser.json()).error, 'You do not have permission to do that');
    assert.equal((await post({ type: 'bot:command', id: ALPHA, command: '/x' })).status, 400, 'only admin actions are accepted here');
    assert.equal((await post({ type: 'admin:users' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ type: 'admin:nope' })).status, 400);

    const userSocket = new WebSocket(url, { headers: { origin, 'x-test-user': 'other' } });
    await nextSocketMessage(userSocket, 'snapshot');
    const refused = nextSocketMessage(userSocket, 'action:result');
    userSocket.send(JSON.stringify({ type: 'admin:bot-block', id: ALPHA, requestId: 'sneaky' }));
    assert.equal((await refused).error, 'You do not have permission to do that');
    assert.equal(calls.length, 1);
    assert.deepEqual(manager.commands, []);
    userSocket.close();
});

test('admin-scope actions all need admin permissions, which only admins have', () => {
    const { actions } = allActions();
    const adminActions = [...actions].filter(([, action]) => action.scope === 'admin');
    assert.ok(adminActions.length >= 8);
    for (const [type, action] of adminActions) {
        assert.ok(action.permission.startsWith('admin.'), type);
        assert.equal(ROLE_PERMISSIONS.user.has(action.permission), false, type);
        assert.equal(ROLE_PERMISSIONS.admin.has(action.permission), true, type);
    }
    for (const [type, action] of actions) {
        if (action.scope !== 'admin') assert.ok(!action.permission.startsWith('admin.'), type);
    }
});

test('closes every socket of a blocked user', async t => {
    const auth = fakeAuth();
    const { url } = await openServer(t, { auth });
    const blocked = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
    const other = new WebSocket(url, { headers: { origin: 'http://localhost:5173', 'x-test-user': 'other' } });
    await Promise.all([nextSocketMessage(blocked, 'snapshot'), nextSocketMessage(other, 'snapshot')]);
    const closed = once(blocked, 'close');
    auth.emit('user-revoked', USER_ID);
    const [code] = await closed;
    assert.equal(code, 4003);
    assert.equal(other.readyState, WebSocket.OPEN);
    other.close();
});

test('an admin viewing as a user sees their bots, chat and DMs but cannot change anything', async t => {
    const calls = [];
    const admin = { stopImpersonation: async context => { calls.push(['stop', context.actorId, context.userId]); return { impersonating: null }; } };
    const auth = fakeAuth();
    const { manager, url, origin } = await openServer(t, { auth, admin });
    const connect = async user => {
        const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173', ...(user ? { 'x-test-user': user } : {}) } });
        const received = [];
        socket.on('message', data => received.push(JSON.parse(data.toString())));
        await nextSocketMessage(socket, 'snapshot');
        return { socket, received };
    };
    const owner = await connect(null);
    const viewer = await connect('viewer');
    assert.deepEqual(viewer.received[0].bots.map(bot => bot.id), [ALPHA], "the viewer gets the user's bots");

    const seen = Promise.all([nextSocketMessage(viewer.socket, 'bot:log'), nextSocketMessage(viewer.socket, 'bot:direct-message')]);
    manager.emit('bot-log', { id: ALPHA, entry: { text: '<Bob> hi' } });
    manager.emit('bot-direct-message', { id: ALPHA, entry: { player: 'Bob', text: 'psst' } });
    const [log, dm] = await seen;
    assert.equal(log.entry.text, '<Bob> hi');
    assert.equal(dm.entry.text, 'psst');

    for (const request of [
        { type: 'bot:command', id: ALPHA, command: '/pay x 1' },
        { type: 'bot:stop', id: ALPHA },
        { type: 'saved-message:create', entry: {} },
        { type: 'notifications:subscribe', subscription: {} },
        { type: 'admin:bot-block', id: ALPHA }
    ]) {
        const result = nextSocketMessage(viewer.socket, 'action:result');
        viewer.socket.send(JSON.stringify({ ...request, requestId: request.type }));
        assert.deepEqual(await result, { type: 'action:result', requestId: request.type, ok: false, error: 'This session is read-only' });
    }
    assert.deepEqual(manager.commands, []);

    const stopped = nextSocketMessage(viewer.socket, 'action:result');
    viewer.socket.send(JSON.stringify({ type: 'admin:impersonate-stop', requestId: 'stop' }));
    assert.equal((await stopped).ok, true, 'stopping the view stays allowed');
    assert.deepEqual(calls, [['stop', OTHER_USER_ID, USER_ID]]);

    const bots = await fetch(`${origin}/api/bots`, { headers: { 'x-test-user': 'viewer' } });
    assert.deepEqual((await bots.json()).bots.map(bot => bot.id), [ALPHA]);
    assert.deepEqual(owner.received.map(message => message.type).filter(type => type.startsWith('action') || type.startsWith('admin')), [],
        'nothing about the viewer reaches the user');

    const closed = once(viewer.socket, 'close');
    auth.emit('impersonation-changed', { actorId: OTHER_USER_ID, tokenHash: 'session-3' });
    assert.equal((await closed)[0], 4002);
    assert.equal(owner.socket.readyState, WebSocket.OPEN, "the user's own socket stays open");
    owner.socket.close();
});

test('caps open sockets per person and rate-limits their actions', async t => {
    const { createRateLimiter } = await import('../server/rate-limit.js');
    const { manager, url } = await openServer(t, { maxSocketsPerUser: 2, actionLimiter: createRateLimiter({ rate: 0.001, burst: 2 }) });
    const connect = async (headers = {}) => {
        const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173', ...headers } });
        const snapshot = nextSocketMessage(socket, 'snapshot');
        await once(socket, 'open');
        await snapshot;
        t.after(() => socket.terminate());
        return socket;
    };
    const first = await connect();
    const second = await connect();
    assert.equal(await upgradeStatus(url), 429, 'a third socket of the same person is refused');
    // The admin viewing as this user counts as themselves, not as the user.
    await connect({ 'x-test-user': 'viewer' });

    const results = [];
    for (const requestId of ['a', 'b', 'c']) {
        const result = nextSocketMessage(first, 'action:result');
        first.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: '/spawn', requestId }));
        results.push(await result);
    }
    assert.deepEqual(results.map(result => [result.requestId, result.ok, result.error]), [
        ['a', true, undefined], ['b', true, undefined], ['c', false, 'Too many requests; try again in a moment']
    ]);
    const shared = nextSocketMessage(second, 'action:result');
    second.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: '/spawn', requestId: 'd' }));
    assert.equal((await shared).ok, false, 'the limit is per person, across their sockets');
    assert.equal(manager.commands.length, 2);

    second.close();
    await once(second, 'close');
    await new Promise(resolveSoon => setTimeout(resolveSoon, 20));
    await connect();
});

test('sends security headers, and HSTS only over HTTPS', async t => {
    const { origin } = await openServer(t);
    const plain = await fetch(`${origin}/api/health`);
    assert.match(plain.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/);
    assert.equal(plain.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(plain.headers.get('x-frame-options'), 'DENY');
    assert.equal(plain.headers.get('strict-transport-security'), null);
    const proxied = await fetch(`${origin}/api/health`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(proxied.headers.get('strict-transport-security'), 'max-age=15552000', 'a trusted local proxy terminated TLS');
});

test('signs out sockets whose session ended and reconnects those whose role or view changed', async t => {
    const checks = [];
    let live;
    const auth = fakeAuth({ checkSessions: async (hashes, options) => {
        checks.push({ hashes: [...hashes].sort(), renew: options.renew });
        return live;
    } });
    const { app, url } = await openServer(t, { auth, sessionCheckMs: 0 });
    const connect = async user => {
        const socket = new WebSocket(url, { headers: { origin: 'http://localhost:5173', 'x-test-user': user } });
        const snapshot = nextSocketMessage(socket, 'snapshot');
        await once(socket, 'open');
        await snapshot;
        t.after(() => socket.terminate());
        return socket;
    };
    const [player, other, viewer] = [await connect('player'), await connect('other'), await connect('viewer')];
    const result = nextSocketMessage(player, 'action:result');
    player.send(JSON.stringify({ type: 'bot:command', id: ALPHA, command: '/spawn', requestId: 'x' }));
    await result;

    live = new Map([
        ['session-1', { userId: USER_ID, role: 'user', impersonatingUserId: null }],
        ['session-3', { userId: OTHER_USER_ID, role: 'admin', impersonatingUserId: USER_ID }]
    ]);
    const otherClosed = once(other, 'close');
    await app.checkSocketSessions();
    assert.deepEqual(checks.at(-1), { hashes: ['session-1', 'session-2', 'session-3'], renew: ['session-1'] }, 'only sockets that acted renew');
    const [otherClose] = await otherClosed;
    assert.equal(otherClose, 4001);
    assert.equal(player.readyState, WebSocket.OPEN);
    assert.equal(viewer.readyState, WebSocket.OPEN);

    live.set('session-1', { userId: USER_ID, role: 'admin', impersonatingUserId: null });
    live.set('session-3', { userId: OTHER_USER_ID, role: 'admin', impersonatingUserId: null });
    const closes = Promise.all([once(player, 'close'), once(viewer, 'close')]);
    await app.checkSocketSessions();
    assert.deepEqual(checks.at(-1).renew, [], 'activity is counted once per check');
    assert.deepEqual((await closes).map(([code]) => code), [4002, 4002]);
});
