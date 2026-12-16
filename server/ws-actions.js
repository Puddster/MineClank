export function createActionHandlers({ manager, savedMessages, pinBoards, broadcastSavedMessages, broadcastPinBoard, notificationSettings, pushNotifications, notificationMonitor, broadcastNotificationSettings }) {
    const requireSavedMessages = () => {
        if (!savedMessages) throw new Error('Saved messages are unavailable');
        return savedMessages;
    };
    const requirePinBoard = id => {
        if (!pinBoards) throw new Error('Pin boards are unavailable');
        if (!manager.getSnapshot().some(bot => bot.id === id)) throw new Error('Bot was not found');
        return pinBoards;
    };
    const requireNotifications = () => {
        if (!notificationSettings || !pushNotifications) throw new Error('Notifications are unavailable');
        return notificationSettings;
    };

    return new Map([
        ['bot:start', request => manager.start(request.id)],
        ['bot:stop', request => manager.stop(request.id)],
        ['bot:auto-start', request => manager.setAutoStart(request.id, request.enabled)],
        ['bot:auth-reset', request => manager.resetMicrosoftAuthentication(request.id)],
        ['bot:auth-start', request => manager.startMicrosoftAuthentication(request.id)],
        ['bot:skin-refresh', request => manager.refreshMinecraftSkin(request.id)],
        ['bot:profile-create', request => manager.createBotProfile(request.id, request.profile, request.autoStart)],
        ['bot:profile-update', request => manager.updateBotProfile(request.id, request.profile, request.autoStart)],
        ['bot:profile-delete', async request => {
            const result = await manager.deleteBotProfile(request.id);
            if (pinBoards) {
                await pinBoards.deleteBot(request.id);
                await broadcastPinBoard(request.id);
            }
            await notificationSettings?.deleteBot(request.id);
            notificationMonitor?.deleteBot(request.id);
            return result;
        }],
        ['notifications:settings', async request => {
            const store = requireNotifications();
            if (!manager.getSnapshot().some(bot => bot.id === request.id)) throw new Error('Bot was not found');
            const settings = await store.set(request.id, request.settings);
            notificationMonitor?.reset(request.id);
            broadcastNotificationSettings(request.id);
            return { id: request.id, settings };
        }],
        ['notifications:subscribe', async request => {
            requireNotifications();
            await pushNotifications.subscribe(request.subscription);
            return {};
        }],
        ['notifications:unsubscribe', async request => {
            requireNotifications();
            await pushNotifications.unsubscribe(request.endpoint);
            return {};
        }],
        ['notifications:test', async request => {
            requireNotifications();
            await pushNotifications.test(request.endpoint);
            return {};
        }],
        ['pin-board:set', async request => {
            const board = requirePinBoard(request.id);
            if (request.enabled && request.pin?.type === 'message' &&
                !(await requireSavedMessages().list()).some(message => message.id === request.pin.ref)) {
                throw new Error('Saved message was not found');
            }
            const pins = await board.set(request.id, request.pin, request.enabled);
            await broadcastPinBoard(request.id);
            return { id: request.id, pins };
        }],
        ['pin-board:move', async request => {
            const pins = await requirePinBoard(request.id).move(request.id, request.source, request.target, request.after);
            await broadcastPinBoard(request.id);
            return { id: request.id, pins };
        }],
        ['bot:command', request => manager.sendCommand(request.id, request.command)],
        ['bot:complete', async request => ({
            type: 'bot:completion',
            suggestions: await manager.completeCommand(request.id, request.command)
        })],
        ['bot:inventory-move', request => manager.moveInventoryItem(request.id, request.sourceSlot, request.destinationSlot)],
        ['bot:inventory-click', request => manager.clickInventorySlot(
            request.id, request.slot, request.mouseButton, request.mode
        )],
        ['bot:inventory-drop-one', request => manager.dropInventoryItem(request.id, request.slot)],
        ['bot:inventory-drop-stack', request => manager.dropInventoryStack(request.id, request.slot)],
        ['bot:window-click', request => manager.clickOpenWindowSlot(
            request.id, request.windowId, request.slot, request.mouseButton, request.mode
        )],
        ['bot:window-close', request => manager.closeOpenWindow(request.id, request.windowId)],
        ['saved-message:create', async request => {
            const result = await requireSavedMessages().create(request.entry);
            await broadcastSavedMessages();
            return result;
        }],
        ['saved-message:update', async request => {
            const result = await requireSavedMessages().update(request.messageId, request.entry);
            await broadcastSavedMessages();
            return result;
        }],
        ['saved-message:delete', async request => {
            const result = await requireSavedMessages().delete(request.messageId);
            if (pinBoards) {
                for (const id of await pinBoards.deleteMessage(request.messageId)) await broadcastPinBoard(id);
            }
            await broadcastSavedMessages();
            return result;
        }]
    ]);
}