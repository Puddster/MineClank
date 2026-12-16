import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { BotSettings } from '../server/bot-settings.js';
import { listMigrations, runMigrations } from '../server/database.js';
import { createTestPool, databaseTest } from './helpers/postgres.js';

const profile = (username, host = 'server.test') => ({
    username,
    host,
    port: 25565,
    auth: 'microsoft',
    physicsEnabled: true,
    onJoin: []
});

databaseTest('imports legacy profiles once and persists profile and auto-start changes in PostgreSQL', async t => {
    const pool = await createTestPool(t);
    const root = await mkdtemp(join(os.tmpdir(), 'mineclank-bot-settings-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const legacySettingsPath = join(root, 'data', 'bot-settings.json');
    const authDir = join(root, 'auth');
    await mkdir(join(root, 'data'));
    await writeFile(legacySettingsPath, JSON.stringify({ autoStart: { alpha: false } }));
    let settings = new BotSettings(pool, { legacySettingsPath });

    assert.equal(await settings.needsLegacyImport(), true);
    assert.equal(await settings.importLegacyProfiles([
        { id: 'alpha', ...profile('Alpha'), profilesFolder: join(authDir, 'alpha') }
    ]), true);
    assert.equal(await settings.needsLegacyImport(), false);
    assert.equal(await settings.importLegacyProfiles([{ id: 'later', ...profile('Later') }]), false);
    assert.deepEqual((await settings.listProfiles(authDir)).map(({ id, autoStart }) => ({ id, autoStart })), [
        { id: 'alpha', autoStart: false }
    ]);
    assert.deepEqual(await settings.createProfile('beta', profile('Beta'), true, authDir), {
        id: 'beta',
        ...profile('Beta'),
        quickCommands: ['/bal', '/spawn'],
        profilesFolder: join(authDir, 'beta'),
        autoStart: true
    });
    await assert.rejects(settings.createProfile('beta', profile('Beta'), true, authDir), /Bot already exists/);
    await settings.setAutoStart('beta', false);
    assert.equal(await settings.getAutoStart('beta'), false);
    await settings.updateProfile('beta', profile('Beta Updated', 'new.server.test'), true, authDir);
    const skinUrl = `https://textures.minecraft.net/texture/${'b'.repeat(64)}`;
    await settings.cacheSkin('Beta Updated', skinUrl, 1234);
    assert.equal((await settings.listProfiles(authDir)).find(bot => bot.id === 'beta').host, 'new.server.test');
    assert.equal(await settings.getAutoStart('beta'), true);
    assert.deepEqual(await settings.getCachedSkin('beta updated'), { skinUrl, fetchedAt: 1234, lookupVersion: 2 });

    settings = new BotSettings(pool, { legacySettingsPath });
    assert.deepEqual((await settings.listProfiles(authDir)).map(bot => bot.id), ['alpha', 'beta']);
    assert.equal(await settings.getAutoStart('alpha'), false);
    assert.deepEqual(await settings.getCachedSkin('BETA UPDATED'), { skinUrl, fetchedAt: 1234, lookupVersion: 2 });
    await settings.deleteProfile('beta');
    assert.deepEqual((await settings.listProfiles(authDir)).map(bot => bot.id), ['alpha']);
});

databaseTest('quick commands default only on creation and preserve empty and legacy profiles', async t => {
    const pool = await createTestPool(t);
    const root = os.tmpdir();
    const settings = new BotSettings(pool);
    await pool.query('INSERT INTO bot_profiles (id, profile, auto_start) VALUES ($1, $2, true)', ['legacy', profile('Legacy')]);
    assert.deepEqual((await settings.listProfiles(root)).find(bot => bot.id === 'legacy').quickCommands, []);
    assert.deepEqual((await settings.createProfile('defaults', profile('Defaults'), true, root)).quickCommands, ['/bal', '/spawn']);
    assert.deepEqual((await settings.createProfile('empty', { ...profile('Empty'), quickCommands: [] }, true, root)).quickCommands, []);
    await settings.updateProfile('defaults', { ...profile('Defaults'), quickCommands: [] }, true, root);
    await settings.updateProfile('legacy', { ...profile('Legacy'), quickCommands: [' /home '] }, true, root);
    const profiles = await settings.listProfiles(root);
    assert.deepEqual(profiles.find(bot => bot.id === 'defaults').quickCommands, []);
    assert.deepEqual(profiles.find(bot => bot.id === 'empty').quickCommands, []);
    assert.deepEqual(profiles.find(bot => bot.id === 'legacy').quickCommands, ['/home']);
    await settings.updateProfile('legacy', profile('Legacy'), true, root);
    assert.deepEqual((await settings.listProfiles(root)).find(bot => bot.id === 'legacy').quickCommands, []);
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
    const settings = new BotSettings(await createTestPool(t));
    const root = os.tmpdir();

    await assert.rejects(settings.createProfile('bad id', profile('Bot'), true, root), /Invalid bot config filename/);
    await assert.rejects(settings.createProfile('bad', { ...profile('Bot'), port: 70000 }, true, root), /port must be an integer/);
    await assert.rejects(settings.createProfile('bad', profile('Bot'), 'false', root), /Auto-start setting must be a boolean/);
    await assert.rejects(settings.setAutoStart('missing', false), /Unknown bot/);
    await assert.rejects(settings.getAutoStart('missing'), /Unknown bot/);
});
