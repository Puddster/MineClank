import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import express from 'express';
import { hashToken, randomToken } from './sessions.js';
import { AuthError, parseEmailPatterns } from './users.js';

const loginAttemptMs = 10 * 60 * 1000;
const proxyCacheMs = 60 * 1000;
const sessionCookieMaxAge = 90 * 24 * 60 * 60;

export function readAuthConfig(env = process.env) {
    let provider = env.AUTH_PROVIDER || (env.REQUIRE_PROXY_AUTH === 'true' ? 'proxy' : 'google');
    if (!['google', 'proxy'].includes(provider)) throw new Error('AUTH_PROVIDER must be "google" or "proxy"');
    const config = {
        provider,
        adminEmails: parseEmailPatterns(env.ADMIN_EMAILS).filter(entry => !entry.includes('*')),
        allowedEmails: parseEmailPatterns(env.ALLOWED_EMAILS),
        proxyUserHeader: (env.PROXY_USER_HEADER || 'x-auth-request-user').toLowerCase(),
        proxyEmailHeader: (env.PROXY_EMAIL_HEADER || 'x-auth-request-email').toLowerCase()
    };
    if (provider === 'google') {
        for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'PUBLIC_URL']) {
            if (!env[name]) throw new Error(`${name} must be set for Google sign-in (or set AUTH_PROVIDER=proxy)`);
        }
        const publicUrl = new URL(env.PUBLIC_URL);
        if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) throw new Error('PUBLIC_URL must be an origin such as https://bots.example.net');
        config.publicUrl = publicUrl.origin;
        config.googleClientId = env.GOOGLE_CLIENT_ID;
        config.googleClientSecret = env.GOOGLE_CLIENT_SECRET;
    }
    return config;
}

export function parseCookies(header) {
    const cookies = {};
    if (typeof header !== 'string') return cookies;
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index < 1) continue;
        const name = part.slice(0, index).trim();
        if (!(name in cookies)) cookies[name] = part.slice(index + 1).trim();
    }
    return cookies;
}

function safeReturnTo(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.length > 512) return '/';
    return value;
}

function pkceChallenge(verifier) {
    return createHash('sha256').update(verifier).digest('base64url');
}

export async function createGoogleOidc({ clientId, clientSecret, redirectUri }) {
    const client = await import('openid-client');
    let configuration = null;
    const configure = () => {
        configuration ??= client.discovery(new URL('https://accounts.google.com'), clientId, clientSecret).catch(error => {
            configuration = null;
            throw error;
        });
        return configuration;
    };
    return {
        async authorizationUrl({ state, nonce, codeVerifier }) {
            return client.buildAuthorizationUrl(await configure(), {
                redirect_uri: redirectUri,
                scope: 'openid email profile',
                state,
                nonce,
                code_challenge: pkceChallenge(codeVerifier),
                code_challenge_method: 'S256',
                prompt: 'select_account'
            }).href;
        },
        async exchange(currentUrl, { state, nonce, codeVerifier }) {
            const tokens = await client.authorizationCodeGrant(await configure(), currentUrl, {
                pkceCodeVerifier: codeVerifier,
                expectedState: state,
                expectedNonce: nonce,
                idTokenExpected: true
            });
            const claims = tokens.claims();
            return {
                subject: claims.sub,
                email: claims.email,
                emailVerified: claims.email_verified === true,
                displayName: claims.name,
                avatarUrl: claims.picture
            };
        }
    };
}

function publicUser(identity) {
    return {
        id: identity.userId,
        email: identity.email,
        displayName: identity.displayName ?? null,
        avatarUrl: identity.avatarUrl ?? null,
        role: identity.role
    };
}

export function createAuth({ config, users, sessions, pool, oidc = null, logger = console, onSignIn = () => {} }) {
    const events = new EventEmitter();
    const secure = config.provider === 'google' && config.publicUrl.startsWith('https:');
    const sessionCookie = secure ? '__Host-mineclank_session' : 'mineclank_session';
    const stateCookie = secure ? '__Host-mineclank_login' : 'mineclank_login';
    const proxyCache = new Map();
    // Proxy sign-in has no session row, so its impersonation lives here, per admin, until restart.
    const proxyImpersonation = new Map();
    const withProxyImpersonation = identity => {
        const target = identity.role === 'admin' ? proxyImpersonation.get(identity.userId) : null;
        return { ...identity, impersonating: target ?? null };
    };

    const cookie = (name, value, maxAge) => [
        `${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secure ? ['Secure'] : [])
    ].join('; ');

    async function authenticateProxy(request) {
        const subject = request.headers[config.proxyUserHeader];
        if (typeof subject !== 'string' || !subject) return null;
        const headerEmail = request.headers[config.proxyEmailHeader];
        const email = typeof headerEmail === 'string' && headerEmail ? headerEmail : subject;
        const key = `${subject}\n${email}`;
        const cached = proxyCache.get(key);
        if (cached && cached.expiresAt > Date.now()) return withProxyImpersonation(cached.identity);
        try {
            const user = await users.signIn({ provider: 'proxy', subject, email, emailVerified: true });
            onSignIn(user);
            const identity = { userId: user.id, email: user.email, displayName: user.displayName, avatarUrl: user.avatarUrl, role: user.role, tokenHash: null };
            proxyCache.set(key, { identity, expiresAt: Date.now() + proxyCacheMs });
            return withProxyImpersonation(identity);
        } catch (error) {
            if (error instanceof AuthError) return null;
            throw error;
        }
    }

    async function authenticate(request) {
        if (config.provider === 'proxy') return authenticateProxy(request);
        const token = parseCookies(request.headers.cookie)[sessionCookie];
        return token ? sessions.resolve(token) : null;
    }

    function createRouter({ validOrigin }) {
        const router = express.Router();

        router.get('/api/me', async (request, response, next) => {
            try {
                const identity = await authenticate(request);
                if (!identity) return response.status(401).json({ provider: config.provider });
                response.set('Cache-Control', 'no-store').json({
                    user: publicUser(identity),
                    // Shown only to the admin; the impersonated user's own sessions are not touched.
                    impersonating: identity.impersonating
                        ? { id: identity.impersonating.userId, email: identity.impersonating.email, displayName: identity.impersonating.displayName ?? null }
                        : null,
                    provider: config.provider,
                    canSignOut: config.provider === 'google'
                });
            } catch (error) {
                next(error);
            }
        });

        if (config.provider !== 'google') return router;

        router.get('/auth/google', async (request, response, next) => {
            try {
                const state = randomToken();
                const nonce = randomToken();
                const codeVerifier = randomToken();
                await pool.query(`
                    INSERT INTO oauth_login_attempts (state_hash, code_verifier, nonce, return_to, expires_at)
                    VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::double precision / 1000))
                `, [hashToken(state), codeVerifier, nonce, safeReturnTo(request.query.returnTo), loginAttemptMs]);
                response.set('Cache-Control', 'no-store');
                // Binds the login to this browser so a forged callback link cannot sign someone into another account.
                response.append('Set-Cookie', cookie(stateCookie, state, loginAttemptMs / 1000));
                response.redirect(303, await oidc.authorizationUrl({ state, nonce, codeVerifier }));
            } catch (error) {
                next(error);
            }
        });

        router.get('/auth/callback', async (request, response) => {
            const fail = code => {
                response.append('Set-Cookie', cookie(stateCookie, '', 0));
                response.redirect(303, `/?auth_error=${encodeURIComponent(code)}`);
            };
            const state = typeof request.query.state === 'string' ? request.query.state : '';
            if (!state || parseCookies(request.headers.cookie)[stateCookie] !== state) return fail('state_mismatch');
            try {
                const { rows } = await pool.query(`
                    DELETE FROM oauth_login_attempts WHERE state_hash = $1 AND expires_at > now()
                    RETURNING code_verifier AS "codeVerifier", nonce, return_to AS "returnTo"
                `, [hashToken(state)]);
                if (!rows.length) return fail('login_expired');
                if (typeof request.query.error === 'string') return fail('cancelled');
                const attempt = rows[0];
                const claims = await oidc.exchange(new URL(request.originalUrl, config.publicUrl), { state, ...attempt });
                const user = await users.signIn({ provider: 'google', ...claims });
                onSignIn(user);
                const previous = parseCookies(request.headers.cookie)[sessionCookie];
                if (previous) {
                    const revoked = await sessions.revoke(previous);
                    if (revoked) events.emit('session-revoked', revoked);
                }
                const token = await sessions.create(user.id, { ip: request.ip, userAgent: request.headers['user-agent'] });
                response.append('Set-Cookie', cookie(stateCookie, '', 0));
                response.append('Set-Cookie', cookie(sessionCookie, token, sessionCookieMaxAge));
                response.redirect(303, attempt.returnTo);
            } catch (error) {
                if (error instanceof AuthError) return fail(error.code);
                logger.warn?.(`[auth] Google sign-in failed: ${error.message}`);
                fail('sign_in_failed');
            }
        });

        router.post('/auth/logout', async (request, response, next) => {
            if (!validOrigin(request.headers.origin, request)) return response.sendStatus(403);
            try {
                const token = parseCookies(request.headers.cookie)[sessionCookie];
                const revoked = token ? await sessions.revoke(token) : null;
                if (revoked) events.emit('session-revoked', revoked);
                response.append('Set-Cookie', cookie(sessionCookie, '', 0));
                response.sendStatus(204);
            } catch (error) {
                next(error);
            }
        });

        return router;
    }

    // Starts (target) or stops (null) viewing as another user for the admin's current session. Call
    // saveImpersonation inside the transaction that writes the audit entry and applyImpersonation after it
    // commits, so reconnecting sockets never see the change before it is saved.
    async function saveImpersonation(context, target, client) {
        if (context.tokenHash) await sessions.setImpersonation(context.tokenHash, target?.userId ?? null, client);
        else if (config.provider !== 'proxy') throw new Error('Your session has ended');
    }

    function applyImpersonation(context, target) {
        if (!context.tokenHash && config.provider === 'proxy') {
            if (target) proxyImpersonation.set(context.actorId, target);
            else proxyImpersonation.delete(context.actorId);
        }
        events.emit('impersonation-changed', { actorId: context.actorId, tokenHash: context.tokenHash ?? null });
    }

    // Ends every session of the user and tells open sockets to close.
    async function revokeUser(userId) {
        proxyImpersonation.delete(userId);
        const tokenHashes = await sessions.revokeUser(userId);
        for (const [key, entry] of proxyCache) {
            if (entry.identity.userId === userId) proxyCache.delete(key);
        }
        events.emit('user-revoked', userId);
        return tokenHashes.length;
    }

    // Proxy sign-in has no sessions to check: null means "unknown", and sockets are left open.
    async function checkSessions(tokenHashes, options) {
        if (config.provider === 'proxy' || !tokenHashes.length) return null;
        return sessions.check(tokenHashes, options);
    }

    return {
        provider: config.provider,
        authenticate,
        checkSessions,
        createRouter,
        revokeUser,
        saveImpersonation,
        applyImpersonation,
        on: (event, listener) => events.on(event, listener)
    };
}

