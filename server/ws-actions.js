// Every WebSocket action declares a scope and a permission, and the dispatcher checks both before any
// handler runs. An action that declares neither is refused, so a new action cannot skip the checks.

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// mutates: refused for read-only sessions (admin impersonation).
export const PERMISSIONS = Object.freeze({
    'bot.control': { mutates: true },
    'bot.manage': { mutates: true },
    'messages.manage': { mutates: true },
    'devices.manage': { mutates: true },
    'admin.read': { mutates: false },
    'admin.bots': { mutates: true },
    'admin.users': { mutates: true },
    // Changes only the admin's own session, so it stays allowed while viewing read-only as someone.
    'admin.impersonate': { mutates: false }
});

const userPermissions = ['bot.control', 'bot.manage', 'messages.manage', 'devices.manage'];

// Roles are a column for now; this map is the one place that says what each can do.
export const ROLE_PERMISSIONS = Object.freeze({
    user: new Set(userPermissions),
    admin: new Set([...userPermissions, 'admin.read', 'admin.bots', 'admin.users', 'admin.impersonate'])
});

// bot: request.id must name a bot in the caller's scope. user: acts only on the caller's own data.
// admin: acts on any user or bot, so only admin.* permissions may be used with it.
export const SCOPES = Object.freeze(['bot', 'user', 'admin']);

export const BOT_NOT_FOUND = 'Bot was not found';

export class ActionError extends Error {}

export function createActionHandlers({ admin = null, manager, savedMessages, pinBoards, broadcastSavedMessages, broadcastPinBoard, notificationSettings, pushNotifications, notificationMonitor, broadcastNotificationSettings }) {
    const requireSavedMessages = () => {
        if (!savedMessages) throw new Error('Saved messages are unavailable');
        return savedMessages;
    };
    const requirePinBoards = () => {
        if (!pinBoards) throw new Error('Pin boards are unavailable');
        return pinBoards;
    };
    const requireNotifications = () => {
        if (!notificationSettings || !pushNotifications) throw new Error('Notifications are unavailable');
        return notificationSettings;
    };
    const bot = (permission, handler) => ({ scope: 'bot', permission, handler });
    const user = (permission, handler) => ({ scope: 'user', permission, handler });
    const requireAdmin = () => {
        if (!admin) throw new Error('Admin actions are unavailable');
        return admin;
    };
    const adminAction = (permission, handler) => ({ scope: 'admin', permission, handler: (request, context) => handler(requireAdmin(), request, context) });

    return new Map([
        ['bot:start', bot('bot.control', request => manager.start(request.id))],
        ['bot:stop', bot('bot.control', request => manager.stop(request.id))],
        ['bot:auto-start', bot('bot.manage', request => manager.setAutoStart(request.id, request.enabled))],
        ['bot:auth-reset', bot('bot.control', request => manager.resetMicrosoftAuthentication(request.id))],
        ['bot:auth-start', bot('bot.control', request => manager.startMicrosoftAuthentication(request.id))],
        ['bot:skin-refresh', bot('bot.control', request => manager.refreshMinecraftSkin(request.id))],
        ['bot:profile-create', user('bot.manage', (request, context) => manager.createBotProfile(
            context.userId, request.slug, request.profile, request.autoStart
        ))],
        ['bot:profile-update', bot('bot.manage', request => manager.updateBotProfile(request.id, request.profile, request.autoStart))],
        ['bot:profile-delete', bot('bot.manage', async (request, context) => {
            const result = await manager.deleteBotProfile(request.id);
            // The database removes pins and settings with the bot; this clears caches and open boards.
            // The owner is passed in because the bot no longer has one once it is deleted.
            if (pinBoards) {
                await pinBoards.deleteBot(request.id);
                await broadcastPinBoard(request.id, context.userId);
            }
            await notificationSettings?.deleteBot(request.id);
            notificationMonitor?.deleteBot(request.id);
            return result;
        })],
        ['notifications:settings', bot('bot.manage', async request => {
            const settings = await requireNotifications().set(request.id, request.settings);
            notificationMonitor?.reset(request.id);
            broadcastNotificationSettings(request.id);
            return { id: request.id, settings };
        })],
        ['notifications:subscribe', user('devices.manage', async (request, context) => {
            requireNotifications();
            await pushNotifications.subscribe(context.userId, request.subscription);
            return {};
        })],
        ['notifications:unsubscribe', user('devices.manage', async (request, context) => {
            requireNotifications();
            await pushNotifications.unsubscribe(context.userId, request.endpoint);
            return {};
        })],
        ['notifications:test', user('devices.manage', async (request, context) => {
            requireNotifications();
            await pushNotifications.test(context.userId, request.endpoint);
            return {};
        })],
        ['pin-board:set', bot('bot.manage', async (request, context) => {
            const board = requirePinBoards();
            if (request.enabled && request.pin?.type === 'message' &&
                !(await requireSavedMessages().has(context.userId, request.pin.ref))) {
                throw new Error('Saved message was not found');
            }
            const pins = await board.set(request.id, request.pin, request.enabled);
            await broadcastPinBoard(request.id);
            return { id: request.id, pins };
        })],
        ['pin-board:move', bot('bot.manage', async request => {
            const pins = await requirePinBoards().move(request.id, request.source, request.target, request.after);
            await broadcastPinBoard(request.id);
            return { id: request.id, pins };
        })],
        ['bot:command', bot('bot.control', request => manager.sendCommand(request.id, request.command))],
        ['bot:complete', bot('bot.control', async request => ({
            type: 'bot:completion',
            suggestions: await manager.completeCommand(request.id, request.command)
        }))],
        ['bot:inventory-move', bot('bot.control', request => manager.moveInventoryItem(request.id, request.sourceSlot, request.destinationSlot))],
        ['bot:inventory-click', bot('bot.control', request => manager.clickInventorySlot(
            request.id, request.slot, request.mouseButton, request.mode
        ))],
        ['bot:inventory-drop-one', bot('bot.control', request => manager.dropInventoryItem(request.id, request.slot))],
        ['bot:inventory-drop-stack', bot('bot.control', request => manager.dropInventoryStack(request.id, request.slot))],
        ['bot:window-click', bot('bot.control', request => manager.clickOpenWindowSlot(
            request.id, request.windowId, request.slot, request.mouseButton, request.mode
        ))],
        ['bot:window-close', bot('bot.control', request => manager.closeOpenWindow(request.id, request.windowId))],
        ['saved-message:create', user('messages.manage', async (request, context) => {
            const result = await requireSavedMessages().create(context.userId, request.entry);
            await broadcastSavedMessages(context.userId);
            return result;
        })],
        ['saved-message:update', user('messages.manage', async (request, context) => {
            const result = await requireSavedMessages().update(context.userId, request.messageId, request.entry);
            await broadcastSavedMessages(context.userId);
            return result;
        })],
        ['admin:users', adminAction('admin.read', async service => ({ users: await service.listUsers() }))],
        ['admin:bots', adminAction('admin.read', async service => ({ bots: await service.listBots() }))],
        ['admin:stats', adminAction('admin.read', (service, request) => service.stats({ days: request.days }))],
        ['admin:audit', adminAction('admin.read', async (service, request) => ({
            entries: await service.listAudit({ limit: request.limit, before: request.before })
        }))],
        ['admin:bot-kill', adminAction('admin.bots', (service, request, context) => service.killBot(context, request.id, request.reason))],
        ['admin:bot-block', adminAction('admin.bots', (service, request, context) => service.blockBot(context, request.id, request.reason))],
        ['admin:bot-unblock', adminAction('admin.bots', (service, request, context) => service.unblockBot(context, request.id))],
        ['admin:user-block', adminAction('admin.users', (service, request, context) => service.blockUser(context, request.userId, request.reason))],
        ['admin:user-unblock', adminAction('admin.users', (service, request, context) => service.unblockUser(context, request.userId))],
        ['admin:impersonate-start', adminAction('admin.impersonate', (service, request, context) => service.startImpersonation(context, request.userId))],
        ['admin:impersonate-stop', adminAction('admin.impersonate', (service, _request, context) => service.stopImpersonation(context))],
        ['saved-message:delete', user('messages.manage', async (request, context) => {
            const result = await requireSavedMessages().delete(context.userId, request.messageId);
            if (pinBoards) {
                for (const id of await pinBoards.deleteMessage(request.messageId)) await broadcastPinBoard(id);
            }
            await broadcastSavedMessages(context.userId);
            return result;
        })]
    ]);
}

export async function dispatchAction(actions, manager, context, request) {
    const action = actions.get(request.type);
    if (!action || !SCOPES.includes(action.scope) || !PERMISSIONS[action.permission] || typeof action.handler !== 'function' ||
        (action.scope === 'admin') !== action.permission.startsWith('admin.')) {
        throw new ActionError('Unsupported action');
    }
    if (!context?.userId || !ROLE_PERMISSIONS[context.role]?.has(action.permission)) {
        throw new ActionError('You do not have permission to do that');
    }
    if (context.readOnly && PERMISSIONS[action.permission].mutates) {
        throw new ActionError('This session is read-only');
    }
    // A bot that is not the caller's and a bot that does not exist give the same answer.
    if (action.scope === 'bot' && (typeof request.id !== 'string' || !uuidPattern.test(request.id) ||
        manager.ownerOf(request.id) !== context.userId)) {
        throw new ActionError(BOT_NOT_FOUND);
    }
    return action.handler(request, context);
}

export function createActionDispatcher(dependencies) {
    const actions = createActionHandlers(dependencies);
    return {
        actions,
        dispatch: (context, request) => dispatchAction(actions, dependencies.manager, context, request)
    };
}
