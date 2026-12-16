import assert from 'node:assert/strict';
import { SavedMessages, savedMessageVariables } from '../server/saved-messages.js';
import { createTestPool, databaseTest, insertUser } from './helpers/postgres.js';

databaseTest('stores, updates, and persists saved messages in PostgreSQL', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    let store = new SavedMessages(pool);

    const created = await store.create(owner, {
        title: 'Chest shop setup',
        category: 'Guides',
        message: 'To sell {{item}}, create a chest shop.'
    });
    assert.equal(created.title, 'Chest shop setup');
    assert.match(created.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(savedMessageVariables(created.message), ['item']);
    assert.deepEqual(await store.list(owner), [created]);

    const updated = await store.update(owner, created.id, {
        title: 'Chest shop help',
        category: 'Guides',
        message: 'Create a chest shop for {{item}} at {{price}}.'
    });
    assert.equal(updated.title, 'Chest shop help');
    assert.equal(updated.createdAt, created.createdAt);
    assert.deepEqual(savedMessageVariables(updated.message), ['item', 'price']);

    store = new SavedMessages(pool);
    assert.deepEqual(await store.list(owner), [updated]);
    assert.equal(await store.has(owner, created.id), true);
    assert.deepEqual(await store.delete(owner, created.id), { id: created.id });
    assert.deepEqual(await store.list(owner), []);
});

databaseTest('keeps each user\'s saved messages private', async t => {
    const pool = await createTestPool(t);
    const [ana, ben] = [await insertUser(pool), await insertUser(pool)];
    const store = new SavedMessages(pool);
    const message = await store.create(ana, { title: 'Mine', category: '', message: 'hello' });

    assert.deepEqual(await store.list(ben), []);
    assert.equal(await store.has(ben, message.id), false);
    await assert.rejects(store.update(ben, message.id, { title: 'Stolen', category: '', message: 'x' }), /not found/);
    await assert.rejects(store.delete(ben, message.id), /not found/);
    assert.deepEqual((await store.list(ana)).map(entry => entry.title), ['Mine']);
    await assert.rejects(store.list(undefined), /owner is required/);
});

databaseTest('lists saved messages by category and title ignoring case', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const store = new SavedMessages(pool);
    await store.create(owner, { title: 'beta', category: 'b', message: 'one' });
    await store.create(owner, { title: 'Alpha', category: 'B', message: 'two' });
    await store.create(owner, { title: 'zeta', category: 'a', message: 'three' });
    assert.deepEqual((await store.list(owner)).map(message => message.title), ['zeta', 'Alpha', 'beta']);
});

databaseTest('rejects invalid saved messages and unknown records', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const store = new SavedMessages(pool);

    await assert.rejects(store.create(owner, { title: '', category: '', message: 'hello' }), /Title cannot be empty/);
    await assert.rejects(store.create(owner, { title: 'Multiline', category: '', message: 'hello\nthere' }), /single line/);
    await assert.rejects(store.create(owner, { title: 'Invalid variable', category: '', message: 'Hi {{bad-name}}' }), /Placeholders/);
    await assert.rejects(store.create(owner, { title: 'Too long', category: '', message: 'x'.repeat(257) }), /256 characters/);
    await assert.rejects(store.update(owner, 'missing', { title: 'Title', category: '', message: 'text' }), /not found/);
    await assert.rejects(store.delete(owner, 'missing'), /not found/);
});
