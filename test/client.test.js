import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestId, pushNotificationsAvailable } from '../src/client.js';
import { inventoryKeyboardCoordinates } from '../src/inventory-drag.js';
import { createDashboardMessageHandler } from '../src/dashboard-socket-messages.js';
import { availableTabOrFirst, DEFAULT_TAB_ORDER, firstAvailableTab, moveTab, normalizeTabOrder, readTabOrder, saveTabOrder, TAB_ORDER_STORAGE_KEY } from '../src/tab-order.js';

test('resetting tab order persists the default and reports storage failures', () => {
    let saved = JSON.stringify(['menu', 'inventory']);
    const storage = {
        getItem: () => saved,
        setItem: (key, value) => { assert.equal(key, TAB_ORDER_STORAGE_KEY); saved = value; }
    };
    const result = saveTabOrder([...DEFAULT_TAB_ORDER], () => storage);
    assert.equal(result.error, '');
    assert.deepEqual(readTabOrder(() => storage).order, DEFAULT_TAB_ORDER);
    const failed = saveTabOrder([...DEFAULT_TAB_ORDER], () => { throw new Error('denied'); });
    assert.deepEqual(failed.order, DEFAULT_TAB_ORDER);
    assert.match(failed.error, /could not be saved/);
});

test('tab order restores known unique tabs and appends missing tabs in default order', () => {
    const restored = normalizeTabOrder(['menu', 'inventory', 'menu', 'removed', null]);
    assert.deepEqual(restored, ['menu', 'inventory', ...DEFAULT_TAB_ORDER.filter(id => id !== 'menu' && id !== 'inventory')]);
    assert.deepEqual(normalizeTabOrder(null), DEFAULT_TAB_ORDER);
    const storage = { getItem: key => {
        assert.equal(key, TAB_ORDER_STORAGE_KEY);
        return JSON.stringify(['inventory', 'status']);
    } };
    assert.equal(readTabOrder(() => storage).order[0], 'inventory');
    assert.match(readTabOrder(() => ({ getItem: () => '{' })).error, /invalid/);
    assert.match(readTabOrder(() => { throw new Error('denied'); }).error, /could not be read/);
});

test('moving tabs preserves all entries and respects boundaries', () => {
    const initial = ['status', 'stream', 'menu'];
    assert.deepEqual(moveTab(initial, 'stream', -1), ['stream', 'status', 'menu']);
    assert.deepEqual(moveTab(initial, 'stream', 1), ['status', 'menu', 'stream']);
    assert.strictEqual(moveTab(initial, 'status', -1), initial);
    assert.strictEqual(moveTab(initial, 'menu', 1), initial);
});

test('default and bot switching skip unavailable conditional tabs without changing the order', () => {
    const order = normalizeTabOrder(['menu', 'notifications', 'inventory']);
    const noMenu = { openWindow: null };
    const menu = { openWindow: { id: 1 } };
    assert.equal(firstAvailableTab(order, noMenu, false), 'inventory');
    assert.equal(firstAvailableTab(order, noMenu, true), 'notifications');
    assert.equal(firstAvailableTab(order, menu, false), 'menu');
    assert.equal(availableTabOrFirst('stream', order, noMenu, false), 'stream');
    assert.equal(availableTabOrFirst('menu', order, noMenu, false), 'inventory');
    assert.equal(order[0], 'menu');
});

test('snapshot selects an initial tab without overriding subsequent navigation on reconnect', () => {
    let activeView = null;
    const order = normalizeTabOrder(['menu', 'inventory']);
    const handler = createDashboardMessageHandler({
        setBots() {},
        setSelectedId() {},
        setInitialView: bot => { activeView ??= firstAvailableTab(order, bot, false); },
        openWindowsRef: { current: {} }
    });
    const snapshot = bot => handler({ data: JSON.stringify({ type: 'snapshot', bots: [bot] }) });
    snapshot({ id: 'alpha', openWindow: null });
    assert.equal(activeView, 'inventory');
    activeView = 'stream';
    snapshot({ id: 'alpha', openWindow: { id: 1 } });
    assert.equal(activeView, 'stream');
});

test('push availability requires a secure context and all browser APIs', () => {
    const browser = { isSecureContext: true, Notification: { permission: 'denied' }, PushManager: {} };
    const browserNavigator = { serviceWorker: {} };
    assert.equal(pushNotificationsAvailable(browser, browserNavigator), true);
    assert.equal(pushNotificationsAvailable({ ...browser, isSecureContext: false }, browserNavigator), false);
    assert.equal(pushNotificationsAvailable({ isSecureContext: true, PushManager: {} }, browserNavigator), false);
    assert.equal(pushNotificationsAvailable({ isSecureContext: true, Notification: {} }, browserNavigator), false);
    assert.equal(pushNotificationsAvailable(browser, {}), false);
    assert.equal(pushNotificationsAvailable(null, browserNavigator), false);
});

test('uses the browser UUID API when available', () => {
    assert.equal(createRequestId({ randomUUID: () => 'native-uuid' }), 'native-uuid');
});

test('generates a UUID with getRandomValues when randomUUID is unavailable', () => {
    const cryptoApi = {
        getRandomValues(bytes) {
            bytes.fill(0);
            return bytes;
        }
    };

    const requestId = createRequestId(cryptoApi);

    assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('keyboard inventory dragging chooses the adjacent slot in the requested direction', () => {
    const coordinates = {
        currentCoordinates: { x: 100, y: 200 },
        context: {
            collisionRect: { left: 100, top: 200 },
            droppableContainers: {
                getEnabled: () => [
                    { rect: { current: { left: 100, top: 200 } } },
                    { rect: { current: { left: 140, top: 200 } } },
                    { rect: { current: { left: 100, top: 240 } } },
                    { rect: { current: null } }
                ]
            }
        }
    };
    const event = code => ({ code, preventDefault() {} });
    assert.deepEqual(inventoryKeyboardCoordinates(event('ArrowRight'), coordinates), { x: 140, y: 200 });
    assert.deepEqual(inventoryKeyboardCoordinates(event('ArrowDown'), coordinates), { x: 100, y: 240 });
    assert.equal(inventoryKeyboardCoordinates(event('ArrowLeft'), coordinates), undefined);
    assert.equal(inventoryKeyboardCoordinates(event('Escape'), coordinates), undefined);
});

test('closing a server menu returns to status without overriding an explicitly chosen tab', () => {
    let activeView = 'menu';
    const handler = createDashboardMessageHandler({
        openWindowsRef: { current: { alpha: true } },
        selectedBotId: 'alpha',
        setActiveView: update => { activeView = typeof update === 'function' ? update(activeView) : update; },
        setBots() {},
        setSelectedId() {}
    });

    const state = openWindow => ({ data: JSON.stringify({
        type: 'bot:state', bot: { id: 'alpha', status: 'online', openWindow }
    }) });
    handler(state(null));
    assert.equal(activeView, 'status');
    handler(state({ id: 1 }));
    assert.equal(activeView, 'menu');
    activeView = 'inventory';
    handler(state(null));
    assert.equal(activeView, 'inventory');
});

test('closing another bot’s server menu does not change the selected view', () => {
    let activeView = 'menu';
    const handler = createDashboardMessageHandler({
        openWindowsRef: { current: { beta: true } },
        selectedBotId: 'alpha',
        setActiveView: update => { activeView = typeof update === 'function' ? update(activeView) : update; },
        setBots() {},
        setSelectedId() {}
    });
    handler({ data: JSON.stringify({ type: 'bot:state', bot: { id: 'beta', status: 'online', openWindow: null } }) });
    assert.equal(activeView, 'menu');
});

test('direct message events are retained through bot state updates', () => {
    let bots = [{ id: 'alpha', logs: [], directMessages: [] }, { id: 'beta', directMessages: [] }];
    const handler = createDashboardMessageHandler({
        openWindowsRef: { current: {} },
        setBots: update => { bots = typeof update === 'function' ? update(bots) : update; },
        setActiveView() {},
        setSelectedId() {}
    });
    const entry = { player: 'Puddster', text: 'hello', direction: 'incoming', at: '2026-01-01T00:00:00.000Z' };
    handler({ data: JSON.stringify({ type: 'bot:direct-message', id: 'alpha', entry }) });
    handler({ data: JSON.stringify({ type: 'bot:state', bot: { id: 'alpha', status: 'online', openWindow: null } }) });
    assert.deepEqual(bots[0].directMessages, [entry]);
    assert.deepEqual(bots[1].directMessages, []);
});

test('replaces pin boards on snapshot and updates only the affected bot', () => {
    let boards = {};
    let notice = '';
    let pending = { request: 'pin-board:set' };
    const handler = createDashboardMessageHandler({
        setPinBoards: update => { boards = typeof update === 'function' ? update(boards) : update; },
        setPinNotice: value => { notice = value; },
        pendingRef: { current: { ...pending } },
        setPending: update => { pending = update(pending); }
    });
    const receive = message => handler({ data: JSON.stringify(message) });
    receive({ type: 'pin-boards:snapshot', boards: { alpha: [{ type: 'status', ref: 'health' }], beta: [] } });
    receive({ type: 'pin-board:update', id: 'beta', pins: [{ type: 'inventory', ref: '9' }] });
    assert.deepEqual(boards, { alpha: [{ type: 'status', ref: 'health' }], beta: [{ type: 'inventory', ref: '9' }] });
    receive({ type: 'action:result', requestId: 'request', ok: false, error: 'Unsupported action' });
    assert.match(notice, /Restart the backend/);
    assert.deepEqual(pending, {});
});
test('admin requests post JSON and surface server errors', async () => {
    const { adminAction, describeAuditTarget } = await import('../src/admin-client.js');
    const requests = [];
    const respond = (status, body) => async (url, options) => {
        requests.push([url, options.method, JSON.parse(options.body)]);
        return { ok: status < 400, status, json: async () => body };
    };
    assert.deepEqual(await adminAction('admin:users', { limit: 5, type: 'ignored' }, respond(200, { ok: true, result: { users: [] } })), { users: [] });
    assert.deepEqual(requests[0], ['/api/admin/actions', 'POST', { limit: 5, type: 'admin:users' }]);
    await assert.rejects(adminAction('admin:users', {}, respond(403, { ok: false, error: 'You do not have permission to do that' })), /permission/);
    await assert.rejects(adminAction('admin:users', {}, respond(401, null)), /sign in again/);
    assert.equal(describeAuditTarget({ targetType: 'bot', targetId: 'x', metadata: { slug: 'miner', username: 'Ana' } }), 'miner (Ana)');
    assert.equal(describeAuditTarget({ targetType: 'user', targetId: 'x', metadata: { email: 'a@b.test' } }), 'a@b.test');
});

test('stats axes round up to clean maxima and label only a few days', async () => {
    const { axisDays, niceMax } = await import('../src/admin-stats.js');
    assert.deepEqual([0, 1, 3, 7, 12, 99, 101, 4500].map(niceMax), [1, 1, 5, 10, 20, 100, 200, 5000]);
    const days = Array.from({ length: 31 }, (_, index) => ({ day: `2026-12-${String(index + 1).padStart(2, '0')}` }));
    assert.deepEqual(axisDays(days), ['2026-12-01', '2026-12-16', '2026-12-31']);
    assert.deepEqual(axisDays(days.slice(0, 2)), ['2026-12-01', '2026-12-02']);
});

test('long stat ranges are summed by week', async () => {
    const { bucketDaily } = await import('../src/admin-stats.js');
    const daily = Array.from({ length: 366 }, (_, index) => ({ day: `d${index}`, connects: 1, disconnects: 0, authFailures: 0, commands: 2 }));
    const { unit, buckets } = bucketDaily(daily);
    assert.equal(unit, 'week');
    assert.equal(buckets.length, 53);
    assert.deepEqual(buckets[0], { day: 'd0', connects: 7, disconnects: 0, authFailures: 0, commands: 14 });
    assert.equal(buckets.at(-1).connects, 2, 'the last partial week holds the remaining days');
    assert.equal(bucketDaily(daily.slice(0, 91)).unit, 'day');
});
