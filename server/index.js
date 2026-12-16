import { resolve } from 'node:path';
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { BotManager } from './bot-manager.js';
import { BotSettings } from './bot-settings.js';
import { createPool, runMigrations } from './database.js';
import { createAuth, createGoogleOidc, readAuthConfig } from './auth.js';
import { Users } from './users.js';
import { Sessions } from './sessions.js';
import { SavedMessages } from './saved-messages.js';
import { PinBoards } from './pin-boards.js';
import { createControlServer } from './ws.js';
import { NotificationSettings } from './notification-settings.js';
import { PushNotifications } from './push-notifications.js';
import { NotificationMonitor } from './notification-monitor.js';
import { AuditLog } from './audit-log.js';
import { Admin } from './admin.js';
import { BotEvents, retentionDaysFrom } from './bot-events.js';
import { createTargetPolicy } from './target-policy.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dataDir = resolve(projectRoot, process.env.MINECLANK_DATA_DIR || '.data');
const authConfig = readAuthConfig();
const pool = createPool();
await runMigrations(pool);
const users = new Users(pool, authConfig);
const sessions = new Sessions(pool);
const maxBotsPerUser = Number(process.env.MAX_BOTS_PER_USER ?? 10);
if (!Number.isInteger(maxBotsPerUser) || maxBotsPerUser < 0) throw new Error('MAX_BOTS_PER_USER must be a whole number (0 = no limit)');
let manager = null;
const auth = createAuth({
    config: authConfig,
    users,
    sessions,
    pool,
    oidc: authConfig.provider === 'google'
        ? await createGoogleOidc({
            clientId: authConfig.googleClientId,
            clientSecret: authConfig.googleClientSecret,
            redirectUri: `${authConfig.publicUrl}/auth/callback`
        })
        : null,
    // The legacy owner's first sign-in takes over bots that were created before user accounts.
    onSignIn: user => {
        if (user.claimedBotIds?.length) manager?.assignOwner(user.claimedBotIds, user.id);
    }
});
if (!authConfig.adminEmails.length) console.warn('[server] ADMIN_EMAILS is empty; nobody will have admin access');
const purgeTimer = setInterval(() => {
    sessions.purgeExpired().catch(error => console.warn(`[server] Unable to purge expired sessions: ${error.message}`));
    botEvents?.purge().catch(error => console.warn(`[server] Unable to purge old bot events: ${error.message}`));
}, 60 * 60 * 1000);
purgeTimer.unref();
const botSettings = new BotSettings(pool, {
    legacySettingsPath: resolve(dataDir, 'bot-settings.json'),
    maxBotsPerUser
});
const targetPolicy = createTargetPolicy({
    denylist: process.env.TARGET_DENYLIST,
    allowPrivate: process.env.ALLOW_PRIVATE_TARGETS === 'true'
});
console.info(`[server] Target servers: ${targetPolicy.size} denylist entr${targetPolicy.size === 1 ? 'y' : 'ies'}, private addresses ${targetPolicy.allowPrivate ? 'allowed' : 'blocked'}`);
manager = new BotManager({
    targetPolicy,
    configDir: resolve(projectRoot, 'configs', 'bots'),
    authDir: resolve(projectRoot, '.auth'),
    botSettings
});
await manager.initialize();
const claimed = await users.claimLegacyForExistingOwner();
manager.assignOwner(claimed.botIds, claimed.userId);
const unowned = manager.getSnapshot().filter(bot => !manager.ownerOf(bot.id)).length;
if (unowned) {
    console.warn(`[server] ${unowned} bot(s) have no owner yet; they are assigned to ${users.legacyOwnerEmail || 'the first ADMIN_EMAILS user'} at their next sign-in`);
}
const savedMessages = new SavedMessages(pool);
const pinBoards = new PinBoards(pool);
const notificationSettings = new NotificationSettings(pool);
await notificationSettings.load();
const pushNotifications = await new PushNotifications(notificationSettings, { subject: process.env.PUSH_VAPID_SUBJECT || 'mailto:admin@localhost' }).initialize();
const notificationMonitor = new NotificationMonitor(manager, notificationSettings, pushNotifications);
// Pins and notification settings are removed with their bot by the database; message pins are not.
await pinBoards.deleteOrphanMessagePins();
const botEvents = new BotEvents(pool, { retentionDays: retentionDaysFrom(process.env.BOT_EVENT_RETENTION_DAYS) });
botEvents.attach(manager);
const admin = new Admin({ pool, manager, users, botSettings, auditLog: new AuditLog(pool), auth, botEvents });
const controlServer = createControlServer({ manager, auth, admin, savedMessages, pinBoards, notificationSettings, pushNotifications, notificationMonitor });
const address = await controlServer.listen();
console.info(`[server] Listening on ${address.address}:${address.port} (sign-in: ${authConfig.provider})`);
console.info(`[server] Loaded ${manager.getSnapshot().length} bot config(s)`);
void manager.startAllSequential();

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[server] ${signal}: stopping bots and HTTP service`);
    clearInterval(purgeTimer);
    notificationMonitor.close();
    await manager.close();
    await controlServer.close();
    await pushNotifications.close();
    // Stopping bots records their last events; write them before closing the pool.
    await botEvents.close();
    await pool.end();
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));