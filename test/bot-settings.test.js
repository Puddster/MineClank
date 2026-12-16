import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { BotSettings } from '../server/bot-settings.js';
import { listMigrations, runMigrations } from '../server/database.js';
import { Users } from '../server/users.js';
import { createTestPool, databaseTest, insertUser } from './helpers/postgres.js';

const uuid = /^[0-9a-f-]{36}$/;
const profile = (username, host = 'server.test') => ({
    username,
    host,
    port: 25565,
    auth: 'microsoft',
    physicsEnabled: true,
    onJoin: []
});

databaseTest('imports legacy profiles once, unowned, and persists profile and auto-start changes', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const root = await mkdtemp(join(os.tmpdir(), 'mineclank-bot-settings-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const legacySettingsPath = join(root, 'data', 'bot-settings.json');
    const authDir = join(root, 'auth');
    await mkdir(join(root, 'data'));
    await writeFile(legacySettingsPath, JSON.stringify({ autoStart: { alpha: false } }));
    let settings = new BotSettings(pool, { legacySettingsPath });

    assert.equal(await settings.needsLegacyImport(), true);
    assert.equal(await settings.importLegacyProfiles([{ id: 'alpha', ...profile('Alpha') }]), true);
    assert.equal(await settings.needsLegacyImport(), false);
    assert.equal(await settings.importLegacyProfiles([{ id: 'later', ...profile('Later') }]), false);
    const [alpha] = await settings.listProfiles(authDir);
    assert.match(alpha.id, uuid);
    assert.equal(alpha.slug, 'alpha');
    assert.equal(alpha.ownerId, null);
    assert.equal(alpha.legacyAuthDir, 'alpha');
    assert.equal(alpha.autoStart, false);
    assert.equal(alpha.profilesFolder, join(authDir, alpha.id), 'token folders are named after the UUID');

    const beta = await settings.createProfile(owner, 'beta', profile('Beta'), true, authDir);
    assert.match(beta.id, uuid);
    assert.deepEqual({ ...beta, id: undefined }, {
        id: undefined,
        slug: 'beta',
        ownerId: owner,
        legacyAuthDir: null,
        adminState: null,
        ownerBlocked: false,
        ...profile('Beta'),
        quickCommands: ['/bal', '/spawn'],
        profilesFolder: join(authDir, beta.id),
        autoStart: true
    });
    await assert.rejects(settings.createProfile(owner, 'BETA', profile('Beta'), true, authDir), /Bot already exists/);
    await settings.setAutoStart(beta.id, false);
    assert.equal(await settings.getAutoStart(beta.id), false);
    const updated = await settings.updateProfile(beta.id, profile('Beta Updated', 'new.server.test'), true, authDir);
    assert.equal(updated.slug, 'beta');
    assert.equal(updated.ownerId, owner);
    const skinUrl = `https://textures.minecraft.net/texture/${'b'.repeat(64)}`;
    await settings.cacheSkin('Beta Updated', skinUrl, 1234);
    assert.equal(await settings.getAutoStart(beta.id), true);
    assert.deepEqual(await settings.getCachedSkin('beta updated'), { skinUrl, fetchedAt: 1234, lookupVersion: 2 });

    settings = new BotSettings(pool, { legacySettingsPath });
    assert.deepEqual((await settings.listProfiles(authDir)).map(bot => bot.slug), ['alpha', 'beta']);
    await settings.clearLegacyAuthDir(alpha.id);
    assert.equal((await settings.listProfiles(authDir))[0].legacyAuthDir, null);
    await settings.deleteProfile(beta.id);
    assert.deepEqual((await settings.listProfiles(authDir)).map(bot => bot.slug), ['alpha']);
    await assert.rejects(settings.getAutoStart('alpha'), /Unknown bot/, 'slugs are not ids');
});

databaseTest('slugs are unique per owner and each owner has a bot limit', async t => {
    const pool = await createTestPool(t);
    const [ana, ben] = [await insertUser(pool), await insertUser(pool)];
    const settings = new BotSettings(pool, { maxBotsPerUser: 2 });
    const root = os.tmpdir();
    const first = await settings.createProfile(ana, 'miner', profile('A'), true, root);
    const other = await settings.createProfile(ben, 'miner', profile('B'), true, root);
    assert.notEqual(first.id, other.id, 'two owners can use the same slug');
    await settings.createProfile(ana, 'second', profile('A2'), true, root);
    await assert.rejects(settings.createProfile(ana, 'third', profile('A3'), true, root), /at most 2 bots/);
    const racing = await Promise.allSettled(['x', 'y', 'z'].map(slug => settings.createProfile(ben, slug, profile(slug), true, root)));
    assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1, 'concurrent creates cannot pass the limit');
    await assert.rejects(settings.createProfile(null, 'nobody', profile('N'), true, root), /owner is required/);
    assert.equal((await new BotSettings(pool, { maxBotsPerUser: 0 }).createProfile(ana, 'unlimited', profile('U'), true, root)).slug, 'unlimited');
});

databaseTest('the first admin claims legacy bots, messages and devices at sign-in', async t => {
    const pool = await createTestPool(t);
    const settings = new BotSettings(pool);
    const root = os.tmpdir();
    await settings.importLegacyProfiles([{ id: 'alpha', ...profile('Alpha') }, { id: 'beta', ...profile('Beta') }]);
    await pool.query("INSERT INTO saved_messages (id, title, message, created_at, updated_at) VALUES ('m1', 'T', 'M', now(), now())");
    await pool.query(`INSERT INTO push_subscriptions (endpoint, subscription) VALUES ('https://fcm.googleapis.com/x', '{}')`);
    const users = new Users(pool, { adminEmails: ['first@example.test', 'second@example.test'] });

    assert.deepEqual(await users.claimLegacyForExistingOwner(), { userId: null, botIds: [] });
    const second = await users.signIn({ provider: 'google', subject: 's', email: 'second@example.test', emailVerified: true });
    assert.deepEqual(second.claimedBotIds, [], 'only the first listed admin claims legacy data');

    const firstId = await insertUser(pool, 'first@example.test');
    await settings.createProfile(firstId, 'alpha', profile('Clash'), true, root);
    const first = await users.signIn({ provider: 'google', subject: 'f', email: 'First@Example.test', emailVerified: true });
    assert.equal(first.id, firstId);
    assert.equal(first.claimedBotIds.length, 2);
    const slugs = (await settings.listProfiles(root)).filter(bot => bot.ownerId === firstId).map(bot => bot.slug).sort();
    assert.equal(slugs.length, 3);
    assert.ok(slugs.includes('beta'));
    assert.ok(slugs.some(slug => /^alpha-[0-9a-f]{8}$/.test(slug)), 'a clashing slug gets a suffix');
    assert.equal((await pool.query('SELECT owner_id FROM saved_messages')).rows[0].owner_id, firstId);
    assert.equal((await pool.query('SELECT user_id FROM push_subscriptions')).rows[0].user_id, firstId);
    assert.deepEqual((await users.signIn({ provider: 'google', subject: 'f', email: 'first@example.test', emailVerified: true })).claimedBotIds, []);
});

databaseTest('quick commands default only on creation and preserve empty and legacy profiles', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const root = os.tmpdir();
    const settings = new BotSettings(pool);
    await pool.query('INSERT INTO bots (slug, owner_id, profile, auto_start) VALUES ($1, $2, $3, true)', ['legacy', owner, profile('Legacy')]);
    const byslug = async slug => (await settings.listProfiles(root)).find(bot => bot.slug === slug);
    const legacy = await byslug('legacy');
    assert.deepEqual(legacy.quickCommands, []);
    const defaults = await settings.createProfile(owner, 'defaults', profile('Defaults'), true, root);
    assert.deepEqual(defaults.quickCommands, ['/bal', '/spawn']);
    assert.deepEqual((await settings.createProfile(owner, 'empty', { ...profile('Empty'), quickCommands: [] }, true, root)).quickCommands, []);
    await settings.updateProfile(defaults.id, { ...profile('Defaults'), quickCommands: [] }, true, root);
    await settings.updateProfile(legacy.id, { ...profile('Legacy'), quickCommands: [' /home '] }, true, root);
    assert.deepEqual((await byslug('defaults')).quickCommands, []);
    assert.deepEqual((await byslug('empty')).quickCommands, []);
    assert.deepEqual((await byslug('legacy')).quickCommands, ['/home']);
    await settings.updateProfile(legacy.id, profile('Legacy'), true, root);
    assert.deepEqual((await byslug('legacy')).quickCommands, []);
});

databaseTest('migrations are recorded and only applied once', async t => {
    const pool = await createTestPool(t);
    assert.deepEqual(await runMigrations(pool, { logger: {} }), []);
    const { rows } = await pool.query('SELECT version, name FROM schema_migrations ORDER BY version');
    const expected = (await listMigrations()).map(({ version, name }) => ({ version, name }));
    assert.equal(expected[0].name, '001_initial.sql');
    assert.deepEqual(rows, expected);
});

databaseTest('validates profiles and auto-start values before saving', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const settings = new BotSettings(pool);
    const root = os.tmpdir();

    await assert.rejects(settings.createProfile(owner, 'bad id', profile('Bot'), true, root), /Invalid bot config filename/);
    await assert.rejects(settings.createProfile(owner, 'bad', { ...profile('Bot'), port: 70000 }, true, root), /port must be an integer/);
    await assert.rejects(settings.createProfile(owner, 'bad', profile('Bot'), 'false', root), /Auto-start setting must be a boolean/);
    await assert.rejects(settings.setAutoStart('00000000-0000-4000-8000-000000000000', false), /Unknown bot/);
    await assert.rejects(settings.getAutoStart('missing'), /Unknown bot/);
});
