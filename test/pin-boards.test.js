import assert from 'node:assert/strict';
import { PinBoards } from '../server/pin-boards.js';
import { createTestPool, databaseTest, insertBot, insertUser } from './helpers/postgres.js';

databaseTest('persists ordered, unique pins and isolates bot boards', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const [alpha, beta] = [await insertBot(pool, { ownerId: owner }), await insertBot(pool, { ownerId: owner })];
    let store = new PinBoards(pool);
    const health = { type: 'status', ref: 'health' };
    const slot = { type: 'inventory', ref: '45' };
    const message = { type: 'message', ref: 'message-1' };
    await store.set(alpha, health, true);
    await store.set(alpha, slot, true);
    await store.set(alpha, message, true);
    await store.set(alpha, health, true);
    await store.set(beta, message, true);
    assert.deepEqual(await store.move(alpha, message, health, false), [message, health, slot]);
    await assert.rejects(store.move(alpha, slot, { type: 'status', ref: 'air' }, false), /changed/);
    store = new PinBoards(pool);
    assert.deepEqual(await store.list(alpha), [message, health, slot]);
    assert.deepEqual((await store.deleteMessage('message-1')).sort(), [alpha, beta].sort());
    assert.deepEqual(await store.list(alpha), [health, slot]);
    const air = { type: 'status', ref: 'air' };
    assert.deepEqual(await store.set(alpha, air, true), [health, slot, air]);
    await store.deleteBot(alpha);
    await store.deleteBot(beta);
    assert.deepEqual(await store.listAll(), {});
    await assert.rejects(store.set(alpha, { type: 'inventory', ref: '1' }, true), /Invalid/);
    await assert.rejects(store.set(alpha, { type: 'status', ref: 'bogus' }, true), /Invalid/);
});

databaseTest('lists only the owner\'s boards and removes pins with their bot', async t => {
    const pool = await createTestPool(t);
    const [ana, ben] = [await insertUser(pool), await insertUser(pool)];
    const [anaBot, benBot] = [await insertBot(pool, { ownerId: ana }), await insertBot(pool, { ownerId: ben })];
    const store = new PinBoards(pool);
    const health = { type: 'status', ref: 'health' };
    await store.set(anaBot, health, true);
    await store.set(benBot, health, true);
    assert.deepEqual(await store.listAll(ana), { [anaBot]: [health] });
    assert.deepEqual(Object.keys(await store.listAll()).sort(), [anaBot, benBot].sort());

    await pool.query('DELETE FROM bots WHERE id = $1', [anaBot]);
    assert.deepEqual(await store.list(anaBot), []);

    await store.set(benBot, { type: 'message', ref: 'gone' }, true);
    await store.deleteOrphanMessagePins();
    assert.deepEqual(await store.list(benBot), [health]);
});

databaseTest('keeps positions contiguous when pins are added concurrently', async t => {
    const pool = await createTestPool(t);
    const bot = await insertBot(pool, { ownerId: await insertUser(pool) });
    const store = new PinBoards(pool);
    const refs = ['health', 'hunger', 'air', 'experience', 'game-mode', 'player', 'session-time'];
    await Promise.all(refs.map(ref => store.set(bot, { type: 'status', ref }, true)));
    const pins = await store.list(bot);
    assert.equal(pins.length, refs.length);
    assert.deepEqual(new Set(pins.map(pin => pin.ref)), new Set(refs));
});
