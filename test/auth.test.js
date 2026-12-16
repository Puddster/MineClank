import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createAuth, parseCookies, readAuthConfig } from '../server/auth.js';
import { Sessions } from '../server/sessions.js';
import { AuthError, emailMatches, parseEmailPatterns, Users } from '../server/users.js';
import { createControlServer } from '../server/ws.js';
import { createTestPool, databaseTest } from './helpers/postgres.js';

const quietLogger = { warn() {} };

test('email patterns support exact addresses, whole domains and everyone', () => {
    const patterns = parseEmailPatterns(' Alice@Example.com, *@team.test ');
    assert.deepEqual(patterns, ['alice@example.com', '*@team.test']);
    assert.equal(emailMatches('ALICE@example.com', patterns), true);
    assert.equal(emailMatches('bob@team.test', patterns), true);
    assert.equal(emailMatches('bob@evil-team.test', patterns), false);
    assert.equal(emailMatches('bob@team.test.evil', patterns), false);
    assert.equal(emailMatches('anyone@anywhere.test', parseEmailPatterns('*')), true);
    assert.throws(() => parseEmailPatterns('bob@*.test'), /Invalid email pattern/);
    assert.throws(() => parseEmailPatterns('not-an-email'), /Invalid email pattern/);
});

test('auth config requires Google settings unless proxy sign-in is chosen', () => {
    assert.throws(() => readAuthConfig({}), /GOOGLE_CLIENT_ID/);
    assert.throws(() => readAuthConfig({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: 'https://x.test/app' }), /origin/);
    assert.equal(readAuthConfig({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: 'https://x.test/' }).publicUrl, 'https://x.test');
    assert.equal(readAuthConfig({ AUTH_PROVIDER: 'proxy' }).provider, 'proxy');
    assert.equal(readAuthConfig({ REQUIRE_PROXY_AUTH: 'true' }).provider, 'proxy');
    assert.throws(() => readAuthConfig({ AUTH_PROVIDER: 'github' }), /AUTH_PROVIDER/);
    assert.deepEqual(readAuthConfig({ AUTH_PROVIDER: 'proxy', ADMIN_EMAILS: 'a@x.test,*@x.test' }).adminEmails, ['a@x.test']);
});

test('parses cookie headers', () => {
    assert.deepEqual(parseCookies('a=1; b=two=2; a=3; bad'), { a: '1', b: 'two=2' });
    assert.deepEqual(parseCookies(undefined), {});
});

databaseTest('sign-in applies the allowlist, admin emails and blocked status', async t => {
    const pool = await createTestPool(t);
    const users = new Users(pool, { adminEmails: ['boss@example.com'], allowedEmails: parseEmailPatterns('*@team.test') });
    const identity = { provider: 'google', subject: 'g-1', email: 'Ana@Team.test', emailVerified: true, displayName: 'Ana', avatarUrl: 'https://img.test/a.png' };

    const ana = await users.signIn(identity);
    assert.equal(ana.email, 'Ana@Team.test');
    assert.equal(ana.role, 'user');
    assert.equal(ana.avatarUrl, 'https://img.test/a.png');
    assert.equal((await users.signIn({ ...identity, displayName: 'Ana B' })).id, ana.id);
    assert.equal((await users.signIn({ ...identity, provider: 'proxy', subject: 'ana' })).id, ana.id, 'same verified email links to the same user');

    const boss = await users.signIn({ provider: 'google', subject: 'g-2', email: 'boss@example.com', emailVerified: true, avatarUrl: 'javascript:alert(1)' });
    assert.equal(boss.role, 'admin');
    assert.equal(boss.avatarUrl, null);

    const rejects = (overrides, code) => assert.rejects(users.signIn({ ...identity, ...overrides }), error => error instanceof AuthError && error.code === code);
    await rejects({ subject: 'g-3', email: 'eve@elsewhere.test' }, 'not_allowed');
    await rejects({ subject: 'g-3', emailVerified: false }, 'email_unverified');
    await rejects({ subject: 'g-3', email: 'nope' }, 'invalid_identity');

    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [ana.id]);
    await rejects({}, 'blocked');
});

databaseTest('sessions resolve, slide forward, and end on revoke, expiry or block', async t => {
    const pool = await createTestPool(t);
    const users = new Users(pool, { allowedEmails: ['*'] });
    const user = await users.signIn({ provider: 'google', subject: 'g-1', email: 'ana@team.test', emailVerified: true });
    const sessions = new Sessions(pool, { idleMs: 60_000, absoluteMs: 300_000 });

    const token = await sessions.create(user.id, { ip: '10.0.0.1', userAgent: 'test' });
    const resolved = await sessions.resolve(token);
    assert.equal(resolved.userId, user.id);
    assert.equal(resolved.email, 'ana@team.test');
    assert.equal(await sessions.resolve('x'.repeat(43)), null);
    assert.equal(await sessions.resolve('short'), null);
    const { rows: [stored] } = await pool.query('SELECT token_hash FROM sessions');
    assert.notEqual(stored.token_hash, token, 'only the hash is stored');

    await pool.query("UPDATE sessions SET expires_at = now() + interval '10 seconds'");
    const slid = await sessions.resolve(token);
    assert.ok(slid.expiresAt.getTime() > Date.now() + 50_000, 'expiry slides forward when less than half remains');
    await pool.query("UPDATE sessions SET created_at = now() - interval '299 seconds', expires_at = now() + interval '1 second'");
    assert.ok((await sessions.resolve(token)).expiresAt.getTime() <= Date.now() + 2_000, 'never past the absolute lifetime');

    await pool.query("UPDATE users SET status = 'blocked'");
    assert.equal(await sessions.resolve(token), null);
    await pool.query("UPDATE users SET status = 'active'");

    await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    assert.equal(await sessions.resolve(token), null);
    assert.equal((await sessions.purgeExpired()).sessions, 1);

    const second = await sessions.create(user.id);
    await sessions.revoke(second);
    assert.equal(await sessions.resolve(second), null);
    await sessions.create(user.id);
    assert.equal((await sessions.revokeUser(user.id)).length, 1);
});

function fakeGoogle(claims) {
    const calls = [];
    return {
        calls,
        claims,
        async authorizationUrl(checks) {
            calls.push({ type: 'authorize', ...checks });
            return `https://accounts.example.test/authorize?state=${checks.state}`;
        },
        async exchange(currentUrl, checks) {
            calls.push({ type: 'exchange', currentUrl: currentUrl.href, ...checks });
            return this.claims;
        }
    };
}

async function openAuthServer(t, { provider = 'google', claims, allowedEmails = '*@team.test' } = {}) {
    const pool = await createTestPool(t);
    const config = readAuthConfig({
        AUTH_PROVIDER: provider,
        GOOGLE_CLIENT_ID: 'client',
        GOOGLE_CLIENT_SECRET: 'secret',
        PUBLIC_URL: 'http://127.0.0.1',
        ADMIN_EMAILS: 'boss@example.com',
        ALLOWED_EMAILS: allowedEmails
    });
    const oidc = fakeGoogle(claims);
    const auth = createAuth({ config, users: new Users(pool, config), sessions: new Sessions(pool), pool, oidc, logger: quietLogger });
    const manager = { getSnapshot: () => [], on() {} };
    const app = createControlServer({ manager, auth, staticDir: 'missing-dist-for-test', allowedOrigins: [] });
    const address = await app.listen(0, '127.0.0.1');
    t.after(() => app.close());
    return { pool, oidc, auth, origin: `http://127.0.0.1:${address.port}`, port: address.port };
}

function cookiesFrom(response) {
    return Object.fromEntries(response.headers.getSetCookie().map(header => {
        const [pair] = header.split(';');
        const index = pair.indexOf('=');
        return [pair.slice(0, index), pair.slice(index + 1)];
    }));
}

async function startLogin(origin, returnTo = '/#fleet') {
    const response = await fetch(`${origin}/auth/google?returnTo=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
    assert.equal(response.status, 303);
    const state = new URL(response.headers.get('location')).searchParams.get('state');
    return { state, loginCookie: cookiesFrom(response).mineclank_login };
}

databaseTest('Google sign-in creates a session cookie and sign-out revokes it', async t => {
    const claims = { subject: 'google-123', email: 'ana@team.test', emailVerified: true, displayName: 'Ana' };
    const { oidc, origin, port, pool } = await openAuthServer(t, { claims });

    assert.deepEqual(await (await fetch(`${origin}/api/me`)).json(), { provider: 'google' });

    const { state, loginCookie } = await startLogin(origin, '/settings');
    assert.equal(loginCookie, state);
    const authorize = oidc.calls[0];
    assert.equal(authorize.state, state);
    assert.ok(authorize.nonce && authorize.codeVerifier);

    const callback = await fetch(`${origin}/auth/callback?code=abc&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: `mineclank_login=${state}` }
    });
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), '/settings');
    assert.match(callback.headers.getSetCookie().join('\n'), /mineclank_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
    const exchange = oidc.calls[1];
    assert.equal(exchange.currentUrl, `http://127.0.0.1/auth/callback?code=abc&state=${state}`);
    assert.equal(exchange.nonce, authorize.nonce);
    assert.equal(exchange.codeVerifier, authorize.codeVerifier);
    const session = cookiesFrom(callback).mineclank_session;
    const cookie = `mineclank_session=${session}`;

    const me = await (await fetch(`${origin}/api/me`, { headers: { cookie } })).json();
    assert.equal(me.user.email, 'ana@team.test');
    assert.equal(me.user.displayName, 'Ana');
    assert.equal(me.canSignOut, true);
    assert.equal((await fetch(`${origin}/api/bots`, { headers: { cookie } })).status, 200);

    const replay = await fetch(`${origin}/auth/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { cookie: `mineclank_login=${state}` } });
    assert.equal(replay.headers.get('location'), '/?auth_error=login_expired', 'a login attempt can only be used once');

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { origin, cookie } });
    await once(socket, 'message');
    const closed = once(socket, 'close');

    assert.equal((await fetch(`${origin}/auth/logout`, { method: 'POST', headers: { cookie, origin: 'https://evil.test' } })).status, 403);
    const logout = await fetch(`${origin}/auth/logout`, { method: 'POST', headers: { cookie, origin } });
    assert.equal(logout.status, 204);
    assert.equal((await closed)[0], 4001);
    assert.equal((await fetch(`${origin}/api/me`, { headers: { cookie } })).status, 401);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM sessions')).rows[0].count, 0);
});

databaseTest('Google sign-in refuses forged, foreign and unlisted logins', async t => {
    const claims = { subject: 'google-9', email: 'eve@elsewhere.test', emailVerified: true };
    const { origin } = await openAuthServer(t, { claims });
    const callback = (state, cookie) => fetch(`${origin}/auth/callback?code=abc&state=${state}`, {
        redirect: 'manual',
        headers: cookie ? { cookie } : {}
    }).then(response => response.headers.get('location'));

    const first = await startLogin(origin);
    assert.equal(await callback(first.state), '/?auth_error=state_mismatch', 'callback without the browser-bound cookie');
    const other = await startLogin(origin);
    assert.equal(await callback(first.state, `mineclank_login=${other.state}`), '/?auth_error=state_mismatch');
    assert.equal(await callback(first.state, `mineclank_login=${first.state}`), '/?auth_error=not_allowed');
});

databaseTest('Google sign-in only redirects back to same-site paths', async t => {
    const claims = { subject: 'google-1', email: 'ana@team.test', emailVerified: true };
    const { origin } = await openAuthServer(t, { claims });
    for (const returnTo of ['//evil.test/', 'https://evil.test/', '/\\evil.test']) {
        const { state } = await startLogin(origin, returnTo);
        const response = await fetch(`${origin}/auth/callback?code=abc&state=${state}`, {
            redirect: 'manual',
            headers: { cookie: `mineclank_login=${state}` }
        });
        assert.equal(response.headers.get('location'), '/');
    }
});

databaseTest('proxy sign-in trusts the identity header and still applies the allowlist', async t => {
    const { origin } = await openAuthServer(t, { provider: 'proxy' });
    assert.deepEqual(await (await fetch(`${origin}/api/me`)).json(), { provider: 'proxy' });
    assert.equal((await fetch(`${origin}/auth/google`, { redirect: 'manual' })).status, 404);

    const me = await (await fetch(`${origin}/api/me`, { headers: { 'x-auth-request-user': 'boss', 'x-auth-request-email': 'boss@example.com' } })).json();
    assert.equal(me.user.email, 'boss@example.com');
    assert.equal(me.user.role, 'admin');
    assert.equal(me.canSignOut, false);
    assert.equal((await fetch(`${origin}/api/me`, { headers: { 'x-auth-request-user': 'eve@elsewhere.test' } })).status, 401);
});

databaseTest('revoking a user ends proxy sign-in at once despite the identity cache', async t => {
    const { pool, auth, origin } = await openAuthServer(t, { provider: 'proxy' });
    const headers = { 'x-auth-request-user': 'ana', 'x-auth-request-email': 'ana@team.test' };
    const me = await (await fetch(`${origin}/api/me`, { headers })).json();
    const events = [];
    auth.on('user-revoked', userId => events.push(userId));
    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [me.user.id]);
    assert.equal((await fetch(`${origin}/api/me`, { headers })).status, 200, 'cached for up to a minute');
    assert.equal(await auth.revokeUser(me.user.id), 0);
    assert.deepEqual(events, [me.user.id]);
    assert.equal((await fetch(`${origin}/api/me`, { headers })).status, 401);
});

databaseTest('the admin sees who they are viewing as in /api/me', async t => {
    const { auth, origin } = await openAuthServer(t, { provider: 'proxy' });
    const boss = { 'x-auth-request-user': 'boss', 'x-auth-request-email': 'boss@example.com' };
    const ana = await (await fetch(`${origin}/api/me`, { headers: { 'x-auth-request-user': 'ana', 'x-auth-request-email': 'ana@team.test' } })).json();
    const me = await (await fetch(`${origin}/api/me`, { headers: boss })).json();
    assert.equal(me.impersonating, null);
    auth.applyImpersonation({ actorId: me.user.id, tokenHash: null }, { userId: ana.user.id, email: 'ana@team.test', displayName: null, role: 'user' });
    const viewing = await (await fetch(`${origin}/api/me`, { headers: boss })).json();
    assert.equal(viewing.user.email, 'boss@example.com', 'the signed-in user is still the admin');
    assert.deepEqual(viewing.impersonating, { id: ana.user.id, email: 'ana@team.test', displayName: null });
});

databaseTest('socket session checks report live sessions and renew only active ones', async t => {
    const pool = await createTestPool(t);
    const users = new Users(pool, { allowedEmails: ['*'] });
    const ana = await users.signIn({ provider: 'google', subject: 'g-1', email: 'ana@team.test', emailVerified: true });
    const sessions = new Sessions(pool, { idleMs: 60_000, absoluteMs: 300_000 });
    const active = (await sessions.resolve(await sessions.create(ana.id))).tokenHash;
    const idle = (await sessions.resolve(await sessions.create(ana.id))).tokenHash;
    const gone = (await sessions.resolve(await sessions.create(ana.id))).tokenHash;
    await pool.query("UPDATE sessions SET expires_at = now() + interval '10 seconds'");
    await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [gone]);

    const live = await sessions.check([active, idle, gone], { renew: [active, gone] });
    assert.deepEqual([...live.keys()].sort(), [active, idle].sort());
    assert.deepEqual({ ...live.get(active) }, { tokenHash: active, userId: ana.id, role: 'user', impersonatingUserId: null });
    const { rows } = await pool.query('SELECT token_hash, expires_at > now() + interval \'30 seconds\' AS renewed FROM sessions');
    const renewed = Object.fromEntries(rows.map(row => [row.token_hash, row.renewed]));
    assert.deepEqual([renewed[active], renewed[idle], renewed[gone]], [true, false, false]);

    await pool.query("UPDATE users SET status = 'blocked'");
    assert.equal((await sessions.check([active])).size, 0);
});
