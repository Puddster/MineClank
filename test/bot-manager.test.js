import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import itemLoader from 'prismarine-item';
import windowLoader from 'prismarine-windows';
import minecraftData from 'minecraft-data';
import { BotManager } from '../server/bot-manager.js';
import { BotSettings } from '../server/bot-settings.js';
import { createTestPool, databaseTest, insertUser } from './helpers/postgres.js';
import { getItemCategory } from '../server/item-category.js';
import { parseIncomingDirectMessage, parseOutgoingDirectMessage } from '../server/bot-manager-event-methods.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

class FakeBot extends EventEmitter {
    constructor() {
        super();
        this.sent = [];
        this.completionRequests = [];
        this.activeCompletions = 0;
        this.maxConcurrentCompletions = 0;
        this.entity = { position: { x: 1.24, y: 64, z: -8.86 } };
        this.inventory = { slots: Array(46).fill(null) };
        this.players = {};
        this.registry = { blocksByName: { tripwire_hook: {} }, foodsByName: {}, enchantments: [{ name: 'sharpness' }] };
        this.inventory.slots[9] = {
            name: 'diamond',
            displayName: 'Diamond',
            count: 3,
            customName: '{"text":"Prismatic Diamond"}',
            enchants: [{ name: 'sharpness', lvl: 3 }],
            customLore: ['{"text":"Forged in light"}', 'Second line'],
            nbt: { privateValue: 'must not be exposed' }
        };
        this.inventory.slots[36] = {
            name: 'tripwire_hook',
            displayName: 'Tripwire Hook',
            count: 1,
            customName: null,
            componentMap: new Map([
                ['item_name', {
                    data: {
                        type: 'compound',
                        value: { text: { type: 'string', value: 'Common Crate Key' } }
                    }
                }],
                ['enchantments', { data: { enchantments: [{ id: 0, level: 2 }] } }],
                ['enchantment_glint_override', { data: true }]
            ])
        };
        this.inventory.slots[37] = {
            name: 'diamond',
            displayName: 'Diamond',
            count: 1,
            componentMap: new Map([['enchantments', { data: { enchantments: [{ id: 999, level: 1 }] } }]])
        };
        this.game = { dimension: 'overworld', gameMode: 'survival' };
        this.health = 18;
        this.food = 17;
        this.foodSaturation = 4.5;
        this.oxygenLevel = 14;
        this.experience = { level: 12, points: 100, progress: 0.42 };
        this.isAlive = true;
        this.isSleeping = false;
        this.currentWindow = null;
        this.windowClicks = [];
        this.inventoryClicks = [];
        this._client = {
            state: 'play',
            profileKeys: {},
            _session: {},
            serverFeatures: { enforcesSecureChat: true },
            end: () => this.emit('end', 'closed')
        };
    }

    chat(message) {
        this.sent.push(message);
    }

    async moveSlotItem(sourceSlot, destinationSlot) {
        const window = windowLoader('1.21.1').createWindow(0, 'minecraft:inventory', 'Inventory');
        window.slots = this.inventory.slots;
        for (const slot of [sourceSlot, destinationSlot]) {
            window.acceptClick({ slot, mouseButton: 0, mode: 0, item: window.slots[slot] });
        }
        if (window.selectedItem) {
            window.acceptClick({ slot: sourceSlot, mouseButton: 0, mode: 0, item: window.slots[sourceSlot] });
        }
        this.inventory.selectedItem = window.selectedItem;
    }

    async clickWindow(slot, mouseButton, mode) {
        if ([0, 1].includes(mode) && [0, 1].includes(mouseButton)) {
            const click = { slot, mouseButton, mode };
            if (this.currentWindow) this.windowClicks.push(click);
            else this.inventoryClicks.push(click);
            return;
        }
        if (mode !== 4 || mouseButton !== 0) throw new Error('Unexpected click');
        const item = this.inventory.slots[slot];
        if (!item) throw new Error('Empty slot');
        if (item.count > 1) item.count -= 1;
        else this.inventory.slots[slot] = null;
    }

    async tossStack(item) {
        this.inventory.slots[item.slot] = null;
    }

    async closeWindow(window) {
        if (this.currentWindow !== window) throw new Error('Window is not open');
        this.currentWindow = null;
        this.emit('windowClose', window);
    }

    async tabComplete(command, assumeCommand, sendBlockInSight, timeout) {
        this.completionRequests.push({ command, assumeCommand, sendBlockInSight, timeout });
        this.activeCompletions += 1;
        this.maxConcurrentCompletions = Math.max(this.maxConcurrentCompletions, this.activeCompletions);
        try {
            if (command === '/slow') await new Promise(resolve => setTimeout(resolve, 20));
            return [{ match: command === '/new' ? 'new-result' : 'lemons', tooltip: null }, 'lemonade'];
        } finally {
            this.activeCompletions -= 1;
        }
    }

    quit(reason) {
        this.emit('end', reason);
    }
}

async function setupManager(t, {
    connectTimeoutMs = 100,
    botSettings = null,
    targetPolicy = undefined,
    fetchImpl = async () => ({ status: 404, ok: false })
} = {}) {
    const root = await mkdtemp(join(os.tmpdir(), 'mf-fe-manager-'));
    const configDir = join(root, 'configs');
    const authDir = join(root, 'auth');
    await mkdir(configDir);
    await writeFile(join(configDir, 'alpha.json'), JSON.stringify({
        username: 'Alpha',
        host: 'server.test',
        auth: 'microsoft',
        onJoin: ['/survival'],
        physicsEnabled: false
    }));
    await writeFile(join(configDir, 'beta.json'), JSON.stringify({
        username: 'Beta',
        host: 'server.test',
        auth: 'offline'
    }));

    const bots = [];
    const manager = new BotManager({
        configDir,
        authDir,
        botSettings,
        targetPolicy,
        fetchImpl,
        logger: { warn() {} },
        connectTimeoutMs,
        joinCommandDelayMs: 0,
        reconnectBaseMs: 10_000,
        createBot: options => {
            const bot = new FakeBot();
            bot.options = options;
            bots.push(bot);
            return bot;
        }
    });
    await manager.initialize();
    t.after(async () => {
        await manager.close();
        await rm(root, { recursive: true, force: true });
    });
    return { manager, bots };
}

test('parses only supported direct message formats', () => {
    assert.deepEqual(parseIncomingDirectMessage('[survival] [Puddster -> me] TEST'), { player: 'Puddster', direction: 'incoming', text: 'TEST' });
    assert.deepEqual(parseIncomingDirectMessage('[Player_1 -> ME] hello'), { player: 'Player_1', direction: 'incoming', text: 'hello' });
    assert.equal(parseIncomingDirectMessage('[me -> Puddster] TEST'), null);
    assert.equal(parseIncomingDirectMessage('Public chat [Puddster -> me] TEST'), null);
    assert.equal(parseIncomingDirectMessage('[name-with-dashes -> me] TEST'), null);
    assert.deepEqual(parseOutgoingDirectMessage('/w Puddster hello there'), { player: 'Puddster', direction: 'outgoing', text: 'hello there' });
    assert.deepEqual(parseOutgoingDirectMessage('/msg puddster hello'), { player: 'puddster', direction: 'outgoing', text: 'hello' });
    assert.equal(parseOutgoingDirectMessage('/msg Puddster'), null);
    assert.equal(parseOutgoingDirectMessage('/msg invalid-name hello'), null);
    assert.equal(parseOutgoingDirectMessage('/r hello'), null);
});

test('retains and emits direct messages independently of live feed and bot connections', async t => {
    const { manager, bots } = await setupManager(t);
    manager.requireRecord('alpha').config.onJoin = ['/w Puddster welcome'];
    const events = [];
    manager.on('bot-direct-message', event => events.push(event));
    const joinMessage = once(manager, 'bot-direct-message');
    const connection = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await connection;
    await joinMessage;
    bots[0].emit('message', { toString: () => '[survival] [Puddster -> me] TEST' });
    bots[0].emit('message', { toString: () => '[survival] [me -> Puddster] welcome' });
    manager.sendCommand('alpha', '/msg puddster eyJabc.def.ghi');
    for (let index = 0; index < 205; index++) manager.appendLog(manager.requireRecord('alpha'), 'other');

    const alpha = manager.getSnapshot()[0];
    assert.equal(alpha.logs.length, 200);
    assert.deepEqual(alpha.directMessages.map(({ player, direction, text }) => ({ player, direction, text })), [
        { player: 'Puddster', direction: 'outgoing', text: 'welcome' },
        { player: 'Puddster', direction: 'incoming', text: 'TEST' },
        { player: 'puddster', direction: 'outgoing', text: '[REDACTED TOKEN]' }
    ]);
    assert.equal(events.length, 3);
    assert.deepEqual(manager.getSnapshot()[1].directMessages, []);
    assert.equal(Object.hasOwn(manager.publicState(manager.requireRecord('alpha')), 'directMessages'), false);
    await manager.stop('alpha');
    assert.equal(manager.getSnapshot()[0].directMessages.length, 3);
    assert.throws(() => manager.sendCommand('alpha', '/w Puddster fail'));
    assert.equal(manager.getSnapshot()[0].directMessages.length, 3);
    manager.requireRecord('alpha').config.onJoin = [];
    const restarted = manager.start('alpha');
    await tick();
    bots[1].emit('spawn');
    await restarted;
    assert.equal(manager.getSnapshot()[0].directMessages.length, 3);
});

test('categorizes blocks by realm and other items into their inventory groups', () => {
    const registry = {
        blocksByName: {
            stone: {}, netherrack: {}, polished_blackstone_bricks: {}, red_nether_bricks: {},
            end_stone: {}, purpur_block: {}, crafting_table: {}
        },
        foodsByName: { apple: {} }
    };

    assert.equal(getItemCategory({ name: 'stone' }, registry), 'blocks-overworld');
    assert.equal(getItemCategory({ name: 'netherrack' }, registry), 'blocks-nether');
    assert.equal(getItemCategory({ name: 'polished_blackstone_bricks' }, registry), 'blocks-nether');
    assert.equal(getItemCategory({ name: 'red_nether_bricks' }, registry), 'blocks-nether');
    assert.equal(getItemCategory({ name: 'end_stone' }, registry), 'blocks-end');
    assert.equal(getItemCategory({ name: 'purpur_block' }, registry), 'blocks-end');
    assert.equal(getItemCategory({ name: 'crafting_table' }, registry), 'blocks-other');
    assert.equal(getItemCategory({ name: 'diamond' }, registry), 'materials');
    assert.equal(getItemCategory({ name: 'iron_pickaxe' }, registry), 'equipment');
    assert.equal(getItemCategory({ name: 'zombie_spawn_egg' }, registry), 'spawn-eggs');
    assert.equal(getItemCategory({ name: 'apple' }, registry), 'food');
    assert.equal(getItemCategory({ name: 'oak_boat' }, registry), 'transport');
});

test('loads Minecraft heads for every profile, including offline bots', async t => {
    const skinUrl = `http://textures.minecraft.net/texture/${'a'.repeat(64)}`;
    const textureData = Buffer.from(JSON.stringify({ textures: { SKIN: { url: skinUrl } } })).toString('base64');
    const fetchImpl = async url => {
        if (url.startsWith('https://api.mojang.com/users/profiles/minecraft/')) {
            return { status: 200, ok: true, json: async () => ({ id: '0123456789abcdef0123456789abcdef' }) };
        }
        return {
            status: 200,
            ok: true,
            json: async () => ({ properties: [{ name: 'textures', value: textureData }] })
        };
    };
    const { manager } = await setupManager(t, { fetchImpl });
    await manager.skinLookupQueue;

    const expectedSkinUrl = skinUrl.replace('http:', 'https:');
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'alpha').skinUrl, expectedSkinUrl);
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'beta').skinUrl, expectedSkinUrl);
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'beta').status, 'stopped');
});

test('refreshes a bot skin from Mojang even when its cache is still fresh', async t => {
    const skinUrl = `https://textures.minecraft.net/texture/${'c'.repeat(64)}`;
    const textureData = Buffer.from(JSON.stringify({ textures: { SKIN: { url: skinUrl } } })).toString('base64');
    let profileRequests = 0;
    const botSettings = {
        getCachedSkin: () => ({
            skinUrl: `https://textures.minecraft.net/texture/${'d'.repeat(64)}`,
            fetchedAt: Date.now(),
            lookupVersion: 2
        }),
        cacheSkin() {}
    };
    const fetchImpl = async url => {
        if (url.startsWith('https://api.mojang.com/users/profiles/minecraft/')) {
            profileRequests += 1;
            return { status: 200, ok: true, json: async () => ({ id: '0123456789abcdef0123456789abcdef' }) };
        }
        return {
            status: 200,
            ok: true,
            json: async () => ({ properties: [{ name: 'textures', value: textureData }] })
        };
    };
    const { manager } = await setupManager(t, { botSettings, fetchImpl });
    const result = await manager.refreshMinecraftSkin('alpha');

    assert.deepEqual(result, { id: 'alpha', skinFound: true });
    assert.equal(profileRequests, 1);
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'alpha').skinUrl, skinUrl);
});

test('Microsoft device-code callback exposes only user-facing sign-in details', async t => {
    const { manager, bots } = await setupManager(t);
    const connection = manager.start('alpha');
    await tick();
    const bot = bots[0];
    const authenticationEvents = [];
    manager.on('bot-authentication', event => authenticationEvents.push(event));

    bot.options.onMsaCode({
        device_code: 'private-device-credential',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://microsoft.com/devicelogin',
        expires_in: 900,
        interval: 5,
        message: 'Sensitive provider message'
    });

    assert.deepEqual(manager.getSnapshot()[0].authentication.status, 'required');
    assert.equal(manager.getSnapshot()[0].authentication.userCode, 'ABCD-EFGH');
    assert.equal(manager.getSnapshot()[0].authentication.verificationUri, 'https://microsoft.com/devicelogin');
    assert.equal(JSON.stringify(authenticationEvents).includes('private-device-credential'), false);
    assert.equal(JSON.stringify(manager.getSnapshot()).includes('private-device-credential'), false);
    assert.equal(JSON.stringify(authenticationEvents).includes('Sensitive provider message'), false);
    bot.emit('spawn');
    await connection;
    assert.deepEqual(manager.getSnapshot()[0].authentication, { status: 'authenticated' });
});

test('starts configured bots sequentially and sends chat and commands', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.startAllSequential();
    const stateUpdates = [];
    manager.on('bot-state', state => stateUpdates.push(state));

    await tick();
    assert.equal(bots.length, 1);
    bots[0].players.GraysonOakes = {
        username: 'GraysonOakes',
        displayName: { toString: () => '[October] [Hero] sophia' },
        uuid: 'private-player-uuid'
    };
    bots[0].emit('spawn');
    bots[0].emit('message', {
        toString: () => 'Welcome',
        toAnsi: () => '\u001b[38;2;80;220;140mWelcome\u001b[0m'
    }, 'system');
    await tick();
    assert.equal(bots.length, 2);
    bots[1].emit('spawn');

    const outcomes = await starting;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(outcomes.map(outcome => outcome.status), ['online', 'online']);
    assert.deepEqual(manager.getSnapshot().map(bot => bot.id), ['alpha', 'beta']);
    assert.ok(stateUpdates.length > 0);
    assert.ok(stateUpdates.every(state => !Object.hasOwn(state, 'logs')));
    assert.ok(Array.isArray(manager.getSnapshot()[0].logs));
    assert.equal(bots[0].options.physicsEnabled, false);
    assert.equal(bots[1].options.physicsEnabled, true);
    assert.deepEqual(manager.getSnapshot()[0].position, { x: 1.2, y: 64, z: -8.9 });
    assert.equal(manager.getSnapshot()[0].dimension, 'overworld');
    assert.deepEqual(manager.getSnapshot()[0].onlinePlayers, [{
        username: 'GraysonOakes',
        displayName: '[October] [Hero] sophia',
        isSelf: false,
        distance: null
    }]);
    assert.equal(JSON.stringify(manager.getSnapshot()[0].onlinePlayers).includes('private-player-uuid'), false);
    assert.deepEqual(manager.getSnapshot()[0].playerStats, {
        health: 18,
        food: 17,
        foodSaturation: 4.5,
        oxygenLevel: 14,
        experienceLevel: 12,
        experienceProgress: 0.42,
        gameMode: 'survival',
        isAlive: true,
        isSleeping: false
    });
    bots[0].oxygenLevel = undefined;
    assert.equal(manager.getSnapshot()[0].playerStats.oxygenLevel, 20);
    assert.deepEqual(manager.getSnapshot()[0].inventory[9], {
        slot: 9,
        name: 'diamond',
        category: 'materials',
        displayName: 'Diamond',
        count: 3,
        customName: 'Prismatic Diamond',
        enchantments: [{ name: 'sharpness', level: 3 }],
        hasEnchantmentGlint: true,
        lore: ['Forged in light', 'Second line'],
        containerItems: []
    });
    assert.equal(manager.getSnapshot()[0].inventory[36].category, 'blocks-other');
    assert.deepEqual(manager.getSnapshot()[0].inventory[36].enchantments, [{ name: 'sharpness', level: 2 }]);
    assert.equal(manager.getSnapshot()[0].inventory[36].hasEnchantmentGlint, true);
    assert.deepEqual(manager.getSnapshot()[0].inventory[37].enchantments, []);
    assert.equal(manager.getSnapshot()[0].inventory[37].hasEnchantmentGlint, true);
    assert.equal(JSON.stringify(manager.getSnapshot()[0].inventory).includes('privateValue'), false);
    assert.equal(manager.getSnapshot()[0].inventory[36].customName, 'Common Crate Key');
    assert.deepEqual(await manager.moveInventoryItem('alpha', 36, 39), {
        id: 'alpha', sourceSlot: 36, destinationSlot: 39, moved: 1
    });
    assert.equal(manager.getSnapshot()[0].inventory[36], null);
    assert.equal(manager.getSnapshot()[0].inventory[39].customName, 'Common Crate Key');
    assert.deepEqual(await manager.clickInventorySlot('alpha', 9), {
        id: 'alpha', slot: 9, mouseButton: 0, mode: 0, clicked: 'Prismatic Diamond'
    });
    assert.deepEqual(await manager.clickInventorySlot('alpha', 10, 1), {
        id: 'alpha', slot: 10, mouseButton: 1, mode: 0, clicked: null
    });
    assert.deepEqual(await manager.clickInventorySlot('alpha', 39, 0, 1), {
        id: 'alpha', slot: 39, mouseButton: 0, mode: 1, clicked: 'Common Crate Key'
    });
    assert.deepEqual(bots[0].inventoryClicks, [
        { slot: 9, mouseButton: 0, mode: 0 },
        { slot: 10, mouseButton: 1, mode: 0 },
        { slot: 39, mouseButton: 0, mode: 1 }
    ]);
    await assert.rejects(manager.clickInventorySlot('alpha', 9, 2, 0), /Unsupported inventory click/);
    await assert.rejects(manager.clickInventorySlot('alpha', 2), /out of range/);
    bots[0].currentWindow = { id: 1 };
    await assert.rejects(manager.clickInventorySlot('alpha', 9), /Close the open server menu/);
    bots[0].currentWindow = null;
    await assert.rejects(manager.moveInventoryItem('alpha', 9, 9), /different destination/);
    assert.deepEqual(await manager.dropInventoryItem('alpha', 9), { id: 'alpha', slot: 9, dropped: 1 });
    assert.equal(manager.getSnapshot()[0].inventory[9].count, 2);
    assert.deepEqual(await manager.dropInventoryStack('alpha', 39), { id: 'alpha', slot: 39, dropped: 1 });
    assert.equal(manager.getSnapshot()[0].inventory[39], null);
    assert.ok(manager.getSnapshot()[0].logs.some(entry => (
        entry.text === 'Chat security: required; profile key available; chat session available'
    )));
    const welcomeLog = manager.getSnapshot()[0].logs.find(entry => entry.text === 'Welcome');
    assert.equal(welcomeLog.colorRuns[0].color, '#50dc8c');

    assert.deepEqual(bots[0].sent, ['/survival']);
    assert.deepEqual(await manager.completeCommand('alpha', '/lem'), ['lemons', 'lemonade']);
    assert.deepEqual(bots[0].completionRequests, [{
        command: '/lem', assumeCommand: true, sendBlockInSight: false, timeout: 3000
    }]);
    await manager.completeCommand('alpha', '/warp ');
    assert.equal(bots[0].completionRequests[1].command, '/warp ');
    assert.deepEqual(manager.sendCommand('alpha', '/hub1'), { id: 'alpha', sent: '/hub1' });
    assert.deepEqual(manager.sendCommand('alpha', 'Hello server'), { id: 'alpha', sent: 'Hello server' });
    assert.deepEqual(bots[0].sent, ['/survival', '/hub1', 'Hello server']);
    assert.throws(() => manager.sendCommand('alpha', '/help\n/tpaccept'), /single line/);
    assert.throws(() => manager.sendCommand('alpha', '   '), /cannot be empty/);
    assert.throws(() => manager.sendCommand('alpha', '/'), /Command cannot be empty/);
    assert.throws(() => manager.sendCommand('missing', '/survival'), /Unknown bot/);
});

test('inventory moves merge, swap and reject unsafe operations without losing items', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    const bot = bots[0];
    bot.emit('spawn');
    await starting;
    const data = minecraftData('1.21.1');
    const Item = itemLoader('1.21.1');
    const diamond = count => new Item(data.itemsByName.diamond.id, count);
    const slots = bot.inventory.slots;
    slots.fill(null);
    slots[9] = diamond(12);
    slots[10] = diamond(60);
    assert.equal((await manager.moveInventoryItem('alpha', 9, 10)).moved, 4);
    assert.equal(slots[9].count, 8);
    assert.equal(slots[10].count, 64);
    assert.equal(bot.inventory.selectedItem, null);
    await assert.rejects(manager.moveInventoryItem('alpha', 9, 10), /full or cannot accept/);
    assert.equal(slots[9].count, 8);
    assert.equal(slots[10].count, 64);
    slots[11] = diamond(3);
    assert.equal((await manager.moveInventoryItem('alpha', 9, 11)).moved, 8);
    assert.equal(slots[9], null);
    assert.equal(slots[11].count, 11);
    const stone = new Item(data.itemsByName.stone.id, 5);
    slots[12] = stone;
    await manager.moveInventoryItem('alpha', 11, 12);
    assert.equal(slots[11], stone);
    assert.equal(slots[12].name, 'diamond');
    assert.equal(slots[12].count, 11);
    const named = new Item(data.itemsByName.diamond.id, 2, 0, { type: 'compound', value: { marker: { type: 'string', value: 'special' } } });
    slots[13] = named;
    await manager.moveInventoryItem('alpha', 12, 13);
    assert.equal(slots[12], named);
    assert.equal(slots[13].count, 11);
    bot.inventory.selectedItem = diamond(1);
    await assert.rejects(manager.moveInventoryItem('alpha', 13, 14), /cursor-held/);
    assert.equal(slots[13].count, 11);
    bot.inventory.selectedItem = null;
    await assert.rejects(manager.moveInventoryItem('alpha', 13, 13), /different destination/);
    await assert.rejects(manager.moveInventoryItem('alpha', 13, 4), /out of range/);
    await assert.rejects(manager.moveInventoryItem('alpha', 14, 15), /empty/);
    bot.currentWindow = { id: 1 };
    await assert.rejects(manager.moveInventoryItem('alpha', 13, 14), /Close the open container/);
    bot.currentWindow = null;
    await Promise.all([
        manager.moveInventoryItem('alpha', 13, 14),
        manager.moveInventoryItem('alpha', 14, 15)
    ]);
    assert.equal(slots[13], null);
    assert.equal(slots[14], null);
    assert.equal(slots[15].count, 11);
    assert.equal(bot.inventory.selectedItem, null);
    await assert.rejects(manager.moveInventoryItem('alpha', 15, 5), /compatible equipment/);
    assert.equal(slots[15].count, 11);
    slots[16] = new Item(data.itemsByName.diamond_helmet.id, 1);
    await manager.moveInventoryItem('alpha', 16, 5);
    assert.equal(slots[5].name, 'diamond_helmet');
    await assert.rejects(manager.moveInventoryItem('alpha', 5, 15), /compatible equipment/);
    assert.equal(slots[5].name, 'diamond_helmet');
    await manager.moveInventoryItem('alpha', 5, 16);
    await manager.moveInventoryItem('alpha', 15, 45);
    assert.equal(slots[45].count, 11);
    assert.equal(bot.inventory.selectedItem, null);
});

test('auto-start preferences filter startup while allowing manual starts', async t => {
    const values = new Map();
    const botSettings = {
        setAutoStart: async (id, enabled) => { values.set(id, enabled); }
    };
    const { manager, bots } = await setupManager(t, { botSettings });
    assert.deepEqual(await manager.setAutoStart('beta', false), { id: 'beta', autoStart: false });
    assert.equal(values.get('beta'), false);
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'beta').autoStart, false);

    const starting = manager.startAllSequential();
    await tick();
    assert.equal(bots.length, 1);
    bots[0].emit('spawn');
    assert.deepEqual((await starting).map(result => result.status), ['online', 'disabled']);
    assert.equal(manager.getSnapshot().find(bot => bot.id === 'beta').status, 'stopped');

    const manualStart = manager.start('beta');
    await tick();
    assert.equal(bots.length, 2);
    bots[1].emit('spawn');
    assert.equal((await manualStart).status, 'online');
});

databaseTest('creates, updates, and deletes database-backed bot profiles safely', async t => {
    const pool = await createTestPool(t);
    const owner = await insertUser(pool);
    const botSettings = new BotSettings(pool);
    const { manager, bots } = await setupManager(t, { botSettings });
    const bySlug = slug => manager.getSnapshot().find(bot => bot.slug === slug);

    const created = await manager.createBotProfile(owner, 'gamma', {
        username: 'Gamma',
        host: 'server.test',
        auth: 'offline',
        onJoin: []
    }, false);
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(created, { id: created.id, slug: 'gamma', autoStart: false });
    const gamma = created.id;
    assert.equal(manager.ownerOf(gamma), owner);
    assert.deepEqual(manager.getSnapshot(owner).map(bot => bot.slug), ['gamma'], 'a user sees only their own bots');
    assert.equal(bySlug('gamma').profile.auth, 'offline');
    assert.deepEqual(bySlug('gamma').profile.quickCommands, ['/bal', '/spawn']);
    assert.deepEqual(bySlug('alpha').profile.quickCommands, []);
    assert.equal(manager.ownerOf(bySlug('alpha').id), null, 'imported bots start unowned');

    const starting = manager.start(gamma);
    await tick();
    bots[0].emit('spawn');
    assert.equal((await starting).status, 'online');
    assert.deepEqual(await manager.updateBotProfile(gamma, {
        username: 'GammaUpdated',
        host: 'new.server.test',
        port: 25566,
        auth: 'offline',
        physicsEnabled: false,
        onJoin: ['/lobby'],
        quickCommands: ['/home']
    }, true), { id: gamma, autoStart: true });
    const updated = manager.getBot(gamma);
    assert.equal(updated.status, 'stopped');
    assert.equal(updated.slug, 'gamma');
    assert.equal(updated.username, 'GammaUpdated');
    assert.equal(updated.host, 'new.server.test');
    assert.equal(updated.autoStart, true);
    assert.deepEqual(updated.profile.quickCommands, ['/home']);

    const restart = manager.start(gamma);
    await tick();
    bots[1].emit('spawn');
    assert.equal((await restart).status, 'online');
    assert.deepEqual(await manager.deleteBotProfile(gamma), { id: gamma, deleted: true });
    assert.equal(manager.getBot(gamma), null);
    assert.throws(() => manager.start(gamma), /Unknown bot/);

    const alpha = bySlug('alpha').id;
    manager.assignOwner([alpha], owner);
    assert.equal(manager.ownerOf(alpha), owner);
});

databaseTest('moves a legacy token folder to the bot UUID once', async t => {
    const pool = await createTestPool(t);
    const root = await mkdtemp(join(os.tmpdir(), 'mf-fe-auth-move-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const authDir = join(root, 'auth');
    await mkdir(join(authDir, 'alpha'), { recursive: true });
    await writeFile(join(authDir, 'alpha', 'token.json'), '{}');
    const botSettings = new BotSettings(pool);
    await botSettings.importLegacyProfiles([{ id: 'alpha', username: 'Alpha', host: 'server.test', port: 25565, auth: 'microsoft', physicsEnabled: true, onJoin: [] }]);
    const manager = new BotManager({ configDir: join(root, 'configs'), authDir, botSettings, logger: { warn() {} }, fetchImpl: async () => ({ status: 404, ok: false }) });
    t.after(() => manager.stopAll?.());
    await manager.initialize();
    const [bot] = manager.getSnapshot();
    await access(join(authDir, bot.id, 'token.json'));
    await assert.rejects(access(join(authDir, 'alpha')));
    assert.equal((await botSettings.listProfiles(authDir))[0].legacyAuthDir, null);
});

test('continues the startup queue after a bot fails before spawn', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.startAllSequential();

    await tick();
    assert.equal(bots.length, 1);
    bots[0].emit('error', new Error('login failed'));
    await tick();
    assert.equal(bots.length, 2);
    bots[1].emit('spawn');

    const outcomes = await starting;
    assert.equal(outcomes[0].status, 'reconnecting');
    assert.equal(manager.getSnapshot()[1].status, 'online');
});

test('emits sanitized unexpected disconnects and deaths but not intentional stops', async t => {
    const { manager, bots } = await setupManager(t);
    const events = [];
    manager.on('bot-disconnected', event => events.push(event));
    manager.on('bot-death', event => events.push({ ...event, death: true }));
    const start = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await start;
    const stats = [];
    manager.on('bot-state', state => { if (state.id === 'alpha') stats.push(state.playerStats); });
    bots[0].health = 5;
    bots[0].emit('health');
    bots[0].oxygenLevel = 4;
    bots[0].emit('breath');
    assert.equal(stats[0].health, 5);
    assert.equal(stats[1].oxygenLevel, 4);
    bots[0].emit('death');
    bots[0].emit('kicked', 'reason eyJabc.def.ghi');
    bots[0].emit('end', 'lost');
    assert.deepEqual(events, [
        { id: 'alpha', death: true },
        { id: 'alpha', kicked: true, reason: 'reason [REDACTED TOKEN]' },
        { id: 'alpha', kicked: false, reason: 'lost' }
    ]);
    const restart = manager.start('beta');
    await tick();
    bots[1].emit('spawn');
    await restart;
    await manager.stop('beta');
    assert.equal(events.length, 3);
});

test('backs off longer for login throttles and Mojang session service failures', async t => {
    const { manager, bots } = await setupManager(t);

    const rateLimitedStart = manager.start('alpha').catch(error => error);
    await tick();
    bots[0].emit('kicked', { text: 'You are logging in too fast, try again later.' });
    assert.match((await rateLimitedStart).message, /logging in too fast/);
    assert.ok(manager.getSnapshot()[0].logs.some(entry => (
        entry.text === 'Retrying in 60s (login rate-limit cooldown)'
    )));

    const sessionFailureStart = manager.start('beta').catch(error => error);
    await tick();
    bots[1].emit('error', new Error(
        'Invalid response body while trying to fetch https://sessionserver.mojang.com/session/minecraft/join: Premature close'
    ));
    assert.match((await sessionFailureStart).message, /sessionserver\.mojang\.com/);
    assert.ok(manager.getSnapshot()[1].logs.some(entry => (
        entry.text === 'Retrying in 60s (session service cooldown)'
    )));
});

test('stops an in-flight connection and cancels a scheduled reconnect', async t => {
    const { manager, bots } = await setupManager(t);

    const connecting = manager.start('alpha').catch(error => error);
    await tick();
    assert.equal(bots.length, 1);
    assert.equal((await manager.stop('alpha')).status, 'stopped');
    assert.match((await connecting).message, /Connection ended before spawn/);
    assert.equal(manager.getSnapshot()[0].status, 'stopped');
    assert.equal(manager.records.get('alpha').reconnectTimer, null);
    assert.equal(manager.records.get('alpha').desired, false);

    const throttled = manager.start('beta').catch(error => error);
    await tick();
    bots[1].emit('kicked', { text: 'You are logging in too fast, try again later.' });
    await throttled;
    assert.ok(manager.records.get('beta').reconnectTimer);
    assert.equal((await manager.stop('beta')).status, 'stopped');
    assert.equal(manager.records.get('beta').reconnectTimer, null);
    assert.equal(manager.records.get('beta').desired, false);
    await tick();
    assert.equal(bots.length, 2);
});

test('clears only a Microsoft bot auth cache and leaves the bot stopped for manual sign-in', async t => {
    const { manager, bots } = await setupManager(t);
    const authPath = join(manager.authDir, 'alpha');
    await mkdir(authPath, { recursive: true });
    await writeFile(join(authPath, 'tokens.json'), '{"refreshToken":"secret"}');

    const connecting = manager.start('alpha').catch(error => error);
    await tick();
    bots[0].emit('spawn');
    await connecting;
    const result = await manager.resetMicrosoftAuthentication('alpha');

    assert.deepEqual(result, { id: 'alpha', status: 'stopped', authenticationReset: true });
    await assert.rejects(access(authPath));
    assert.equal(manager.getSnapshot()[0].status, 'stopped');
    assert.equal(manager.records.get('alpha').desired, false);
    assert.ok(manager.getSnapshot()[0].logs.some(entry => (
        entry.text === 'Microsoft authentication cache cleared; start the bot to sign in again'
    )));

    manager.records.get('beta').config.auth = 'offline';
    await assert.rejects(
        manager.resetMicrosoftAuthentication('beta'),
        /only available for Microsoft accounts/
    );
});

test('starts a fresh Microsoft sign-in after clearing only that bot cache', async t => {
    const { manager, bots } = await setupManager(t);
    const authPath = join(manager.authDir, 'alpha');
    await mkdir(authPath, { recursive: true });
    await writeFile(join(authPath, 'tokens.json'), '{"refreshToken":"secret"}');

    const result = await manager.startMicrosoftAuthentication('alpha');
    assert.deepEqual(result, { id: 'alpha', status: 'connecting', authenticationStarted: true });
    await tick();
    await assert.rejects(access(authPath));
    assert.equal(bots.length, 1);
    assert.equal(typeof bots[0].options.onMsaCode, 'function');
    bots[0].emit('spawn');
    await tick();
    assert.equal(manager.getSnapshot()[0].status, 'online');
});

test('publishes online player list changes', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await starting;

    const states = [];
    manager.on('bot-state', state => states.push(state));
    bots[0].entity.position = { x: 0, y: 64, z: 0 };
    const player = {
        username: 'GraysonOakes',
        displayName: { toString: () => '[October] [Hero] sophia' },
        ping: 38,
        uuid: 'private-player-uuid',
        entity: { position: { x: 3, y: 68, z: 0 } },
        skinData: {
            url: `http://textures.minecraft.net/texture/${'a'.repeat(64)}`,
            model: 'slim',
            capeUrl: 'https://textures.minecraft.net/texture/private-cape'
        }
    };
    bots[0].players.GraysonOakes = player;
    bots[0].emit('playerJoined', player);

    assert.deepEqual(states.at(-1).onlinePlayers, [{
        username: 'GraysonOakes',
        displayName: '[October] [Hero] sophia',
        skinUrl: `https://textures.minecraft.net/texture/${'a'.repeat(64)}`,
        isSelf: false,
        distance: 5
    }]);

    player.displayName = { toString: () => '[October] [Hero] Sophie' };
    bots[0].emit('playerUpdated', player);
    assert.deepEqual(states.at(-1).onlinePlayers, [{
        username: 'GraysonOakes',
        displayName: '[October] [Hero] Sophie',
        skinUrl: `https://textures.minecraft.net/texture/${'a'.repeat(64)}`,
        isSelf: false,
        distance: 5
    }]);

    bots[0].players.Unsafe = {
        username: 'Unsafe',
        displayName: { toString: () => 'Unsafe' },
        skinData: { url: 'https://tracker.example/skin.png' }
    };
    bots[0].emit('playerJoined', bots[0].players.Unsafe);
    assert.deepEqual(states.at(-1).onlinePlayers.find(entry => entry.username === 'Unsafe'), {
        username: 'Unsafe',
        displayName: 'Unsafe',
        isSelf: false,
        distance: null
    });
});

test('preserves clickable player usernames in chat log entries', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await starting;

    bots[0].players = {
        Jessica_42: {
            username: 'Jessica_42',
            displayName: { toString: () => 'Jess' }
        }
    };
    bots[0].emit('message', {
        toString: () => '[VIP] Jess: hello',
        toAnsi: () => '[VIP] Jess: hello'
    });

    const chatLog = manager.getSnapshot()[0].logs.find(entry => entry.text === '[VIP] Jess: hello');
    assert.deepEqual(chatLog.playerLinks, [
        { start: 6, end: 10, username: 'Jessica_42' }
    ]);
});

test('exposes and safely dispatches clicks to open server menus', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await starting;

    const window = {
        id: 7,
        type: 'minecraft:generic_9x3',
        title: { toString: () => 'Auction House' },
        inventoryStart: 27,
        slots: Array(63).fill(null)
    };
    window.slots[13] = {
        name: 'diamond',
        displayName: 'Diamond',
        count: 2,
        customLore: ['Top listing']
    };
    bots[0].currentWindow = window;
    bots[0].emit('windowOpen', window);

    assert.deepEqual(manager.getSnapshot()[0].openWindow, {
        id: 7,
        type: 'minecraft:generic_9x3',
        title: 'Auction House',
        inventoryStart: 27,
        slots: [
            ...Array(13).fill(null),
            {
                slot: 13,
                name: 'diamond',
                category: 'materials',
                displayName: 'Diamond',
                count: 2,
                customName: null,
                enchantments: [],
                hasEnchantmentGlint: false,
                lore: ['Top listing'],
                containerItems: []
            },
            ...Array(49).fill(null)
        ],
        selectedItem: null
    });

    await assert.rejects(manager.clickOpenWindowSlot('alpha', 7, 63), /out of range/);
    await assert.rejects(manager.clickOpenWindowSlot('alpha', 6, 13), /changed or closed/);
    assert.deepEqual(await manager.clickOpenWindowSlot('alpha', 7, 13), {
        id: 'alpha',
        slot: 13,
        mouseButton: 0,
        mode: 0,
        clicked: 'Diamond'
    });
    assert.deepEqual(await manager.clickOpenWindowSlot('alpha', 7, 27, 1, 0), {
        id: 'alpha',
        slot: 27,
        mouseButton: 1,
        mode: 0,
        clicked: null
    });
    assert.deepEqual(await manager.clickOpenWindowSlot('alpha', 7, 36, 0, 1), {
        id: 'alpha',
        slot: 36,
        mouseButton: 0,
        mode: 1,
        clicked: null
    });
    await assert.rejects(manager.clickOpenWindowSlot('alpha', 7, 13, 3, 0), /Unsupported window click/);
    assert.deepEqual(bots[0].windowClicks, [
        { slot: 13, mouseButton: 0, mode: 0 },
        { slot: 27, mouseButton: 1, mode: 0 },
        { slot: 36, mouseButton: 0, mode: 1 }
    ]);
    assert.deepEqual(await manager.closeOpenWindow('alpha', 7), { id: 'alpha', closed: true });
    assert.equal(manager.getSnapshot()[0].openWindow, null);
});

test('serializes completion requests and drops stale queued prefixes', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await starting;

    const stale = manager.completeCommand('alpha', '/slow');
    await tick();
    const latest = manager.completeCommand('alpha', '/new');
    const [staleMatches, latestMatches] = await Promise.all([stale, latest]);

    assert.deepEqual(staleMatches, []);
    assert.deepEqual(latestMatches, ['new-result', 'lemonade']);
    assert.deepEqual(bots[0].completionRequests.map(request => request.command), ['/slow', '/new']);
    assert.equal(bots[0].maxConcurrentCompletions, 1);
});
test('admin blocks keep a bot from starting and a kill lasts until the next start', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    assert.equal((await starting).status, 'online');

    const killed = await manager.applyAdminState('alpha', { state: 'killed', reason: 'too loud', at: null });
    assert.equal(killed.status, 'stopped');
    assert.deepEqual(killed.adminState, { state: 'killed', reason: 'too loud', at: null });
    assert.match(manager.records.get('alpha').logs.at(-1).text, /Stopped by admin: too loud/);
    assert.deepEqual((await manager.startAllSequential()).find(outcome => outcome.id === 'alpha'), { id: 'alpha', status: 'held-by-admin' });

    const restart = manager.start('alpha');
    assert.equal(manager.getBot('alpha').adminState, null, 'starting again clears a kill');
    await tick();
    bots.at(-1).emit('spawn');
    assert.equal((await restart).status, 'online');

    const blocked = await manager.applyAdminState('alpha', { state: 'blocked', reason: null, at: null });
    assert.equal(blocked.status, 'stopped');
    assert.throws(() => manager.start('alpha'), /Blocked by admin/);
    await assert.rejects(manager.startMicrosoftAuthentication('alpha'), /Blocked by admin/);
    await manager.applyAdminState('alpha', null);
    const unblocked = manager.start('alpha');
    await tick();
    bots.at(-1).emit('spawn');
    assert.equal((await unblocked).status, 'online');
});

test('blocking an owner stops all of their bots until unblocked', async t => {
    const { manager, bots } = await setupManager(t);
    manager.assignOwner(['alpha', 'beta'], 'owner-1');
    const starting = manager.start('alpha');
    await tick();
    bots[0].emit('spawn');
    await starting;

    assert.deepEqual(await manager.setOwnerBlocked('owner-1', true), { bots: 2, stopped: 1 });
    assert.equal(manager.getBot('alpha').status, 'stopped');
    assert.throws(() => manager.start('beta'), /account has been blocked/);
    assert.equal((await manager.startAllSequential()).every(outcome => ['held-by-admin', 'disabled'].includes(outcome.status)), true);
    await manager.setOwnerBlocked('owner-1', false);
    const restart = manager.start('beta');
    await tick();
    bots.at(-1).emit('spawn');
    assert.equal((await restart).status, 'online');
});

test('sending chat or a command emits it for stats', async t => {
    const { manager, bots } = await setupManager(t);
    const starting = manager.start('alpha');
    await tick();
    bots.at(-1).emit('spawn');
    await starting;
    const sent = [];
    manager.on('bot-command', event => sent.push(event));
    manager.sendCommand('alpha', '  /home base ');
    manager.sendCommand('alpha', 'hello');
    assert.deepEqual(sent, [{ id: 'alpha', command: '/home base' }, { id: 'alpha', command: 'hello' }]);
});

databaseTest('a denied target server stops the bot before connecting and cannot be saved', async t => {
    const { createTargetPolicy } = await import('../server/target-policy.js');
    const targetPolicy = createTargetPolicy({ denylist: 'server.test', lookup: async () => [], resolveSrv: async () => [] });
    const botSettings = new BotSettings(await createTestPool(t));
    const { manager, bots } = await setupManager(t, { botSettings, targetPolicy });
    const alpha = manager.getSnapshot().find(bot => bot.slug === 'alpha').id;
    await assert.rejects(manager.start(alpha), /not allowed/);
    const state = manager.getBot(alpha);
    assert.equal(state.status, 'stopped');
    assert.equal(state.lastError, 'Connecting to this server is not allowed');
    assert.equal(bots.length, 0, 'no connection was opened');
    await assert.rejects(manager.createBotProfile(await insertUser(botSettings.pool), 'nope', { username: 'N', host: 'SERVER.test', auth: 'offline', onJoin: [] }, false), /not allowed/);
    await assert.rejects(manager.updateBotProfile(alpha, { username: 'A', host: 'server.test', auth: 'offline', onJoin: [] }, false), /not allowed/);
});
