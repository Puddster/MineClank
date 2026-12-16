import assert from 'node:assert/strict';
import { defaultNotificationSettings, NotificationSettings } from '../server/notification-settings.js';
import { PushNotifications, validatePushSubscription } from '../server/push-notifications.js';
import { createTestPool, databaseTest, insertBot, insertUser } from './helpers/postgres.js';

const subscriptionFor = name => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: {
    p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url')
} });

databaseTest('notification settings persist per bot and validate thresholds', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const [alpha, beta] = [await insertBot(pool, { ownerId: owner }), await insertBot(pool, { ownerId: owner })];
    let store = new NotificationSettings(pool);
    await store.load();
    const settings = { ...defaultNotificationSettings, disconnect: true, nearbyDistance: 40 };
    assert.deepEqual(store.get(alpha), defaultNotificationSettings);
    await store.set(alpha, settings);
    await assert.rejects(store.set(alpha, { ...settings, airThreshold: 21 }), /airThreshold/);
    await assert.rejects(store.set(alpha, { ...settings, nearbyDistance: 0 }), /nearbyDistance/);
    await assert.rejects(store.set(alpha, { ...settings, death: 'true' }), /death/);
    store = new NotificationSettings(pool);
    await store.load();
    assert.deepEqual(store.get(alpha), settings);
    assert.deepEqual(store.get(beta), defaultNotificationSettings);
    assert.deepEqual(store.listAll(), { [alpha]: settings });
    await store.deleteBot(alpha);
    assert.deepEqual(store.listAll(), {});

    await store.set(beta, settings);
    await pool.query('DELETE FROM bots WHERE id = $1', [beta]);
    store = new NotificationSettings(pool);
    await store.load();
    assert.deepEqual(store.listAll(), {}, 'settings go with their bot');
});

databaseTest('push subscriptions belong to a user and expired ones are removed', async t => {
    const pool = await createTestPool(t);
    const [ana, ben] = [await insertUser(pool), await insertUser(pool)];
    let store = new NotificationSettings(pool);
    const subscription = subscriptionFor('ana');
    const send = async () => { throw { statusCode: 410 }; };
    const push = await new PushNotifications(store, { send }).initialize();
    await push.subscribe(ana, subscription);
    const publicKey = push.publicKey;
    assert.equal(typeof publicKey, 'string');
    store = new NotificationSettings(pool);
    const restored = await new PushNotifications(store, { send }).initialize();
    assert.equal(restored.publicKey, publicKey);
    assert.deepEqual(await store.listSubscriptions(ana), [subscription]);
    assert.deepEqual(await store.listSubscriptions(ben), []);
    await assert.rejects(restored.test(ben, subscription.endpoint), /not subscribed/);
    await restored.unsubscribe(ben, subscription.endpoint);
    assert.equal((await store.listSubscriptions(ana)).length, 1, 'another user cannot remove the device');
    await assert.rejects(restored.test(ana, subscription.endpoint), /delivery failed/);
    assert.deepEqual(await store.listSubscriptions(ana), []);
    assert.throws(() => validatePushSubscription({ ...subscription, endpoint: 'https://127.0.0.1/' }), /Unsupported/);
    assert.throws(() => validatePushSubscription({ ...subscription, endpoint: 'https://fcm.googleapis.com.evil.example/' }), /Unsupported/);
    assert.throws(() => validatePushSubscription({ ...subscription, keys: {} }), /keys/);
});

databaseTest('notifications are delivered only to the user\'s own devices', async t => {
    const pool = await createTestPool(t);
    const [ana, ben] = [await insertUser(pool), await insertUser(pool)];
    const store = new NotificationSettings(pool);
    const sent = [];
    const push = await new PushNotifications(store, { send: async subscription => { sent.push(subscription.endpoint); } }).initialize();
    await push.subscribe(ana, subscriptionFor('ana-phone'));
    await push.subscribe(ben, subscriptionFor('ben-phone'));
    await push.sendToUser(ana, { title: 'Hi', body: 'There' });
    assert.deepEqual(sent, [subscriptionFor('ana-phone').endpoint]);
    await push.sendToUser(null, { title: 'Nobody', body: '' });
    assert.equal(sent.length, 1);

    await push.subscribe(ben, subscriptionFor('ana-phone'));
    assert.deepEqual(await store.listSubscriptions(ana), [], 'a re-subscribed device moves to the new user');
});
