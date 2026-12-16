import assert from 'node:assert/strict';
import { SavedMessages, savedMessageVariables } from '../server/saved-messages.js';
import { createTestPool, databaseTest } from './helpers/postgres.js';

databaseTest('stores, updates, and persists saved messages in PostgreSQL', async t => {
    const pool = await createTestPool(t);
    let store = new SavedMessages(pool);

    const created = await store.create({
        title: 'Chest shop setup',
        category: 'Guides',
        message: 'To sell {{item}}, create a chest shop.'
    });
    assert.equal(created.title, 'Chest shop setup');
    assert.match(created.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(savedMessageVariables(created.message), ['item']);
    assert.deepEqual(await store.list(), [created]);

    const updated = await store.update(created.id, {
        title: 'Chest shop help',
        category: 'Guides',
        message: 'Create a chest shop for {{item}} at {{price}}.'
    });
    assert.equal(updated.title, 'Chest shop help');
    assert.equal(updated.createdAt, created.createdAt);
    assert.deepEqual(savedMessageVariables(updated.message), ['item', 'price']);

    store = new SavedMessages(pool);
    assert.deepEqual(await store.list(), [updated]);
    assert.equal(await store.has(created.id), true);
    assert.deepEqual(await store.delete(created.id), { id: created.id });
    assert.deepEqual(await store.list(), []);
});

databaseTest('lists saved messages by category and title ignoring case', async t => {
    const store = new SavedMessages(await createTestPool(t));
    await store.create({ title: 'beta', category: 'b', message: 'one' });
    await store.create({ title: 'Alpha', category: 'B', message: 'two' });
    await store.create({ title: 'zeta', category: 'a', message: 'three' });
    assert.deepEqual((await store.list()).map(message => message.title), ['zeta', 'Alpha', 'beta']);
});

databaseTest('rejects invalid saved messages and unknown records', async t => {
    const store = new SavedMessages(await createTestPool(t));

    await assert.rejects(store.create({ title: '', category: '', message: 'hello' }), /Title cannot be empty/);
    await assert.rejects(store.create({ title: 'Multiline', category: '', message: 'hello\nthere' }), /single line/);
    await assert.rejects(store.create({ title: 'Invalid variable', category: '', message: 'Hi {{bad-name}}' }), /Placeholders/);
    await assert.rejects(store.create({ title: 'Too long', category: '', message: 'x'.repeat(257) }), /256 characters/);
    await assert.rejects(store.update('missing', { title: 'Title', category: '', message: 'text' }), /not found/);
    await assert.rejects(store.delete('missing'), /not found/);
});
