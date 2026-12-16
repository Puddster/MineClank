import assert from 'node:assert/strict';
import { defaultNotificationSettings, NotificationSettings } from '../server/notification-settings.js';
import { PushNotifications, validatePushSubscription } from '../server/push-notifications.js';
import { createTestPool, databaseTest } from './helpers/postgres.js';

databaseTest('notification settings persist per bot and validate thresholds', async t => {
    const pool = await createTestPool(t);
    let store = new NotificationSettings(pool);
    await store.load();
    const settings = { ...defaultNotificationSettings, disconnect: true, nearbyDistance: 40 };
    assert.deepEqual(store.get('alpha'), defaultNotificationSettings);
    await store.set('alpha', settings);
    await assert.rejects(store.set('alpha', { ...settings, airThreshold: 21 }), /airThreshold/);
    await assert.rejects(store.set('alpha', { ...settings, nearbyDistance: 0 }), /nearbyDistance/);
    await assert.rejects(store.set('alpha', { ...settings, death: 'true' }), /death/);
    store = new NotificationSettings(pool);
    await store.load();
    assert.deepEqual(store.get('alpha'), settings);
    assert.deepEqual(store.get('beta'), defaultNotificationSettings);
    assert.deepEqual(store.listAll(), { alpha: settings });
    await store.deleteBot('alpha');
    assert.deepEqual(store.listAll(), {});
    store = new NotificationSettings(pool);
    await store.load();
    assert.deepEqual(store.listAll(), {});
});

databaseTest('push subscriptions and VAPID keys persist and expired subscriptions are removed', async t => {
    const pool = await createTestPool(t);
    let store = new NotificationSettings(pool);
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/example', keys: {
        p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url')
    } };
    const send = async () => { throw { statusCode: 410 }; };
    const push = await new PushNotifications(store, { send }).initialize();
    await push.subscribe(subscription);
    const publicKey = push.publicKey;
    assert.equal(typeof publicKey, 'string');
    store = new NotificationSettings(pool);
    const restored = await new PushNotifications(store, { send }).initialize();
    assert.equal(restored.publicKey, publicKey);
    assert.deepEqual(await store.listSubscriptions(), [subscription]);
    await assert.rejects(restored.test(subscription.endpoint), /delivery failed/);
    assert.deepEqual(await store.listSubscriptions(), []);
    assert.throws(() => validatePushSubscription({ ...subscription, endpoint: 'https://127.0.0.1/' }), /Unsupported/);
    assert.throws(() => validatePushSubscription({ ...subscription, endpoint: 'https://fcm.googleapis.com.evil.example/' }), /Unsupported/);
    assert.throws(() => validatePushSubscription({ ...subscription, keys: {} }), /keys/);
});
