import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createRateLimiter, positiveNumberFrom } from './rate-limit.js';
import { securityHeaders } from './security-headers.js';
import { ActionError, createActionDispatcher } from './ws-actions.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distDir = resolve(projectRoot, 'dist');
const indexFile = resolve(distDir, 'index.html');
const requestLimit = 8 * 1024;

function sendJson(socket, payload) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function rejectUpgrade(socket, status, message) {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
}

const TOO_MANY_REQUESTS = 'Too many requests; try again in a moment';

export function createControlServer({
    manager,
    savedMessages,
    pinBoards,
    notificationSettings,
    pushNotifications,
    notificationMonitor,
    auth,
    admin = null,
    // Per signed-in person (the admin, while viewing as someone): actions per second, with a burst.
    actionLimiter = createRateLimiter({
        rate: positiveNumberFrom(process.env.ACTIONS_PER_SECOND, 10, 'ACTIONS_PER_SECOND'),
        burst: positiveNumberFrom(process.env.ACTION_BURST, 40, 'ACTION_BURST')
    }),
    maxSocketsPerUser = positiveNumberFrom(process.env.MAX_SOCKETS_PER_USER, 10, 'MAX_SOCKETS_PER_USER'),
    sessionCheckMs = 60_000,
    allowedOrigins = process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean)
        : (process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173']),
    staticDir = distDir,
    localItemIconsDir = resolve(projectRoot, 'public', 'item-icons')
} = {}) {
    if (!manager) throw new Error('A bot manager is required');
    if (!auth?.authenticate || !auth.createRouter) throw new Error('An authentication service is required');
    // With proxy sign-in only the configured origins are accepted, as before.
    const strictOrigins = auth.provider === 'proxy';

    const app = express();
    app.set('trust proxy', 'loopback, linklocal, uniquelocal');
    app.disable('x-powered-by');
    app.use(securityHeaders());
    const server = createServer(app);
    const webSockets = new WebSocketServer({ noServer: true, maxPayload: requestLimit });
    const originSet = new Set(allowedOrigins);
    // Sockets are indexed by the user whose data they show; events go only to that user's sockets.
    const socketsByUser = new Map();
    const socketCountByActor = new Map();
    const sendToUser = (userId, payload) => {
        if (!userId) return;
        const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
        for (const client of socketsByUser.get(userId) || []) {
            if (client.readyState === WebSocket.OPEN) client.send(message);
        }
    };
    const sendToBotOwner = (botId, payload) => sendToUser(manager.ownerOf(botId), payload);
    const userBotIds = userId => new Set(manager.getSnapshot(userId).map(bot => bot.id));
    const notificationSnapshot = userId => {
        const botIds = userBotIds(userId);
        return Object.fromEntries(Object.entries(notificationSettings.listAll()).filter(([id]) => botIds.has(id)));
    };
    const broadcastSavedMessages = async userId => {
        sendToUser(userId, { type: 'saved-messages:update', messages: await savedMessages.list(userId) });
    };
    const broadcastPinBoard = async (id, ownerId = manager.ownerOf(id)) => {
        sendToUser(ownerId, { type: 'pin-board:update', id, pins: await pinBoards.list(id) });
    };
    const broadcastNotificationSettings = id => {
        sendToBotOwner(id, { type: 'notification-settings:update', id, settings: notificationSettings.get(id) });
    };
    const dispatcher = createActionDispatcher({ admin, manager, savedMessages, pinBoards, broadcastSavedMessages, broadcastPinBoard, notificationSettings, pushNotifications, notificationMonitor, broadcastNotificationSettings });

    const validOrigin = (origin, request) => {
        if (typeof origin !== 'string') return false;
        if (originSet.has(origin)) return true;
        if (strictOrigins) return false;

        try {
            const originUrl = new URL(origin);
            const protocol = request.socket.encrypted ? 'https:' : 'http:';
            return originUrl.origin === `${protocol}//${request.headers.host}`;
        } catch {
            return false;
        }
    };

    app.get('/api/health', (_request, response) => {
        response.json({ ok: true });
    });
    app.use(auth.createRouter({ validOrigin }));
    // Express's req.ip for WebSocket upgrades, which do not pass through Express: walks X-Forwarded-For
    // only through proxies the 'trust proxy' setting trusts.
    const upgradeIp = request => {
        const trust = app.get('trust proxy fn');
        const forwarded = String(request.headers['x-forwarded-for'] || '').split(',').map(part => part.trim()).filter(Boolean).reverse();
        const addresses = [request.socket.remoteAddress, ...forwarded];
        let index = 0;
        while (index < addresses.length - 1 && trust(addresses[index], index)) index += 1;
        return addresses[index] ?? null;
    };
    // userId is whose data is shown; actorId is who acts. They differ only while an admin views as
    // another user, which is always read-only.
    const contextFor = (identity, ip) => {
        const target = identity.impersonating ?? null;
        return {
            actorId: identity.userId,
            actorEmail: identity.email ?? null,
            userId: target?.userId ?? identity.userId,
            role: identity.role,
            impersonating: Boolean(target),
            readOnly: Boolean(target),
            tokenHash: identity.tokenHash ?? null,
            ip
        };
    };

    // Admin page requests go through the same dispatcher and checks as WebSocket actions.
    app.post('/api/admin/actions', express.json({ limit: requestLimit }), async (request, response, next) => {
        try {
            if (!validOrigin(request.headers.origin, request)) return response.sendStatus(403);
            const identity = await auth.authenticate(request);
            if (!identity) return response.sendStatus(401);
            const body = request.body;
            if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.type !== 'string' || !body.type.startsWith('admin:')) {
                return response.status(400).json({ ok: false, error: 'Unsupported action' });
            }
            response.set('Cache-Control', 'no-store');
            if (!actionLimiter.take(identity.userId)) return response.status(429).json({ ok: false, error: TOO_MANY_REQUESTS });
            try {
                response.json({ ok: true, result: await dispatcher.dispatch(contextFor(identity, request.ip), body) });
            } catch (error) {
                response.status(error instanceof ActionError && /permission/.test(error.message) ? 403 : 400)
                    .json({ ok: false, error: error.message });
            }
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/bots', async (request, response, next) => {
        try {
            const identity = await auth.authenticate(request);
            if (!identity) return response.sendStatus(401);
            response.json({ bots: manager.getSnapshot(contextFor(identity, request.ip).userId) });
        } catch (error) {
            next(error);
        }
    });
    app.use(['/api', '/auth'], (_request, response) => response.sendStatus(404));

    app.use('/item-icons', express.static(localItemIconsDir));
    app.use(express.static(staticDir));
    app.get(/.*/, (_request, response) => {
        if (existsSync(indexFile)) return response.sendFile(indexFile);
        response.sendStatus(404);
    });
    app.use((error, _request, response, _next) => {
        console.error(`[server] Request failed: ${error.message}`);
        if (!response.headersSent) response.sendStatus(500);
    });

    server.on('upgrade', async (request, socket, head) => {
        const path = new URL(request.url || '/', 'http://localhost').pathname;
        if (path !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
        if (!validOrigin(request.headers.origin, request)) return rejectUpgrade(socket, 403, 'Forbidden');
        let identity;
        try {
            identity = await auth.authenticate(request);
        } catch (error) {
            console.error(`[server] Unable to authenticate WebSocket: ${error.message}`);
            return rejectUpgrade(socket, 503, 'Service Unavailable');
        }
        if (!identity) return rejectUpgrade(socket, 401, 'Unauthorized');
        if ((socketCountByActor.get(identity.userId) ?? 0) >= maxSocketsPerUser) return rejectUpgrade(socket, 429, 'Too Many Requests');

        webSockets.handleUpgrade(request, socket, head, client => {
            // Checked again here, where it cannot race another upgrade of the same person.
            const open = socketCountByActor.get(identity.userId) ?? 0;
            if (open >= maxSocketsPerUser) return client.close(4004, 'Too many connections');
            socketCountByActor.set(identity.userId, open + 1);
            client.once('close', () => {
                const remaining = (socketCountByActor.get(identity.userId) ?? 1) - 1;
                if (remaining > 0) socketCountByActor.set(identity.userId, remaining);
                else socketCountByActor.delete(identity.userId);
            });
            client.identity = identity;
            client.context = contextFor(identity, upgradeIp(request));
            webSockets.emit('connection', client, request);
        });
    });

    auth.on?.('user-revoked', userId => {
        for (const client of webSockets.clients) {
            if (client.context?.actorId === userId || client.context?.userId === userId) client.close(4003, 'Account blocked');
        }
    });

    // Sockets of the admin session that started or stopped viewing as someone reconnect with the new scope.
    auth.on?.('impersonation-changed', ({ actorId, tokenHash }) => {
        for (const client of webSockets.clients) {
            if (client.context?.actorId === actorId && (tokenHash === null || client.context.tokenHash === tokenHash)) {
                client.close(4002, 'View changed');
            }
        }
    });

    auth.on?.('session-revoked', tokenHash => {
        for (const client of webSockets.clients) {
            if (client.identity?.tokenHash === tokenHash) client.close(4001, 'Signed out');
        }
    });

    const sendInitialState = async socket => {
        const { userId } = socket.context;
        sendJson(socket, { type: 'snapshot', bots: manager.getSnapshot(userId) });
        const [messages, boards] = await Promise.all([savedMessages?.list(userId), pinBoards?.listAll(userId)]);
        if (savedMessages) sendJson(socket, { type: 'saved-messages:snapshot', messages });
        if (pinBoards) sendJson(socket, { type: 'pin-boards:snapshot', boards });
        if (notificationSettings && pushNotifications) {
            sendJson(socket, { type: 'notification-settings:snapshot', settings: notificationSnapshot(userId), publicKey: pushNotifications.publicKey });
        }
    };

    webSockets.on('connection', socket => {
        const { userId } = socket.context;
        if (!socketsByUser.has(userId)) socketsByUser.set(userId, new Set());
        socketsByUser.get(userId).add(socket);
        socket.on('close', () => {
            const sockets = socketsByUser.get(userId);
            sockets?.delete(socket);
            if (sockets?.size === 0) socketsByUser.delete(userId);
        });
        // Requests wait for the initial snapshots so clients never see an update before the state it changes.
        const ready = sendInitialState(socket).catch(error => {
            console.error(`[server] Unable to load initial state: ${error.message}`);
            socket.close(1011, 'Unable to load initial state');
        });

        socket.on('message', async (data, isBinary) => {
            await ready;
            let requestId;
            try {
                if (isBinary || data.length > requestLimit) throw new Error('Invalid or oversized request');
                const request = JSON.parse(data.toString());
                requestId = typeof request.requestId === 'string' ? request.requestId.slice(0, 80) : undefined;
                if (!request || typeof request !== 'object' || Array.isArray(request)) {
                    throw new Error('Request must be a JSON object');
                }
                if (!actionLimiter.take(socket.context.actorId)) throw new Error(TOO_MANY_REQUESTS);
                socket.active = true;

                const result = await dispatcher.dispatch(socket.context, request);
                if (request.type === 'bot:complete') {
                    sendJson(socket, { ...result, requestId });
                    return;
                }
                sendJson(socket, { type: 'action:result', requestId, ok: true, result });
            } catch (error) {
                sendJson(socket, { type: 'action:result', requestId, ok: false, error: error.message });
            }
        });
    });

    // Sockets outlive the request that opened them, so their sessions are checked again every so often:
    // an expired or deleted session signs the socket out, and a changed role or view makes it reconnect.
    const checkSocketSessions = async () => {
        const clients = [...webSockets.clients].filter(client => client.context?.tokenHash);
        if (!clients.length || !auth.checkSessions) return;
        const hashes = [...new Set(clients.map(client => client.context.tokenHash))];
        const renew = [...new Set(clients.filter(client => client.active).map(client => client.context.tokenHash))];
        let sessions;
        try {
            sessions = await auth.checkSessions(hashes, { renew });
        } catch (error) {
            console.error(`[server] Unable to check socket sessions: ${error.message}`);
            return;
        }
        if (!sessions) return;
        for (const client of clients) {
            client.active = false;
            const session = sessions.get(client.context.tokenHash);
            if (!session) {
                client.close(4001, 'Session expired');
                continue;
            }
            const viewing = client.context.impersonating ? client.context.userId : null;
            if (session.role !== client.context.role || (session.impersonatingUserId ?? null) !== viewing) client.close(4002, 'View changed');
        }
    };
    const sessionTimer = sessionCheckMs > 0 ? setInterval(checkSocketSessions, sessionCheckMs) : null;
    sessionTimer?.unref();

    manager.on('bot-state', bot => sendToBotOwner(bot.id, { type: 'bot:state', bot }));
    // Each signed-in user gets a snapshot of their own bots only.
    manager.on('snapshot', () => {
        for (const userId of socketsByUser.keys()) sendToUser(userId, { type: 'snapshot', bots: manager.getSnapshot(userId) });
    });
    manager.on('bot-log', event => sendToBotOwner(event.id, { type: 'bot:log', ...event }));
    manager.on('bot-direct-message', event => sendToBotOwner(event.id, { type: 'bot:direct-message', ...event }));
    manager.on('bot-authentication', event => {
        const authentication = {
            status: event.authentication?.status,
            ...(typeof event.authentication?.userCode === 'string'
                ? { userCode: event.authentication.userCode }
                : {}),
            ...(typeof event.authentication?.verificationUri === 'string'
                ? { verificationUri: event.authentication.verificationUri }
                : {}),
            ...(Number.isFinite(event.authentication?.expiresAt)
                ? { expiresAt: event.authentication.expiresAt }
                : {}),
            ...(typeof event.authentication?.error === 'string'
                ? { error: event.authentication.error }
                : {})
        };
        sendToBotOwner(event.id, { type: 'bot:authentication', id: event.id, authentication });
    });

    return {
        app,
        server,
        webSockets,
        checkSocketSessions,
        listen(port = Number(process.env.PORT) || 3001, host = process.env.HOST || '127.0.0.1') {
            return new Promise((resolveListen, rejectListen) => {
                server.once('error', rejectListen);
                server.listen(port, host, () => {
                    server.off('error', rejectListen);
                    resolveListen(server.address());
                });
            });
        },
        close() {
            clearInterval(sessionTimer);
            for (const client of webSockets.clients) client.close(1001, 'Server shutting down');
            webSockets.close();
            return new Promise((resolveClose, rejectClose) => {
                if (!server.listening) return resolveClose();
                server.close(error => error ? rejectClose(error) : resolveClose());
            });
        }
    };
}