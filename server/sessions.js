import { createHash, randomBytes } from 'node:crypto';
import { requirePool } from './database.js';

const day = 24 * 60 * 60 * 1000;

export function hashToken(token) {
    return createHash('sha256').update(token).digest('hex');
}

export function randomToken(bytes = 32) {
    return randomBytes(bytes).toString('base64url');
}

function validToken(token) {
    return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

// Sessions slide forward while in use, up to an absolute lifetime from sign-in.
export class Sessions {
    constructor(pool, { idleMs = 14 * day, absoluteMs = 90 * day } = {}) {
        this.pool = requirePool(pool, 'sessions');
        this.idleMs = idleMs;
        this.absoluteMs = absoluteMs;
    }

    async create(userId, { ip = null, userAgent = null } = {}) {
        const token = randomToken();
        await this.pool.query(`
            INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent)
            VALUES ($1, $2, now() + make_interval(secs => $3::double precision / 1000), $4, $5)
        `, [hashToken(token), userId, Math.min(this.idleMs, this.absoluteMs), ip, userAgent?.slice(0, 512) ?? null]);
        return token;
    }

    async resolve(token) {
        if (!validToken(token)) return null;
        const tokenHash = hashToken(token);
        const { rows } = await this.pool.query(`
            UPDATE sessions s SET
                last_seen_at = now(),
                expires_at = CASE
                    WHEN s.expires_at - now() < make_interval(secs => $2::double precision / 2000)
                    THEN LEAST(now() + make_interval(secs => $2::double precision / 1000),
                               s.created_at + make_interval(secs => $3::double precision / 1000))
                    ELSE s.expires_at
                END
            FROM users u
            WHERE s.token_hash = $1 AND u.id = s.user_id AND u.status = 'active' AND s.expires_at > now()
            RETURNING u.id AS "userId", u.email, u.display_name AS "displayName", u.avatar_url AS "avatarUrl",
                u.role, s.expires_at AS "expiresAt",
                -- Impersonation counts only while the session's own user is still an admin.
                (SELECT json_build_object('userId', t.id, 'email', t.email, 'displayName', t.display_name, 'role', t.role)
                    FROM users t WHERE t.id = s.impersonated_user_id AND u.role = 'admin') AS impersonating
        `, [tokenHash, this.idleMs, this.absoluteMs]);
        return rows[0] ? { ...rows[0], tokenHash } : null;
    }

    // For open sockets: which of these sessions still hold, and as whom. Sessions in `renew` had activity
    // and get the same sliding renewal as an HTTP request; the rest are only checked.
    async check(tokenHashes, { renew = [] } = {}) {
        if (renew.length) {
            await this.pool.query(`
                UPDATE sessions s SET
                    last_seen_at = now(),
                    expires_at = CASE
                        WHEN s.expires_at - now() < make_interval(secs => $2::double precision / 2000)
                        THEN LEAST(now() + make_interval(secs => $2::double precision / 1000),
                                   s.created_at + make_interval(secs => $3::double precision / 1000))
                        ELSE s.expires_at
                    END
                WHERE s.token_hash = ANY($1) AND s.expires_at > now()
            `, [renew, this.idleMs, this.absoluteMs]);
        }
        const { rows } = await this.pool.query(`
            SELECT s.token_hash AS "tokenHash", u.id AS "userId", u.role,
                CASE WHEN u.role = 'admin' THEN s.impersonated_user_id END AS "impersonatingUserId"
            FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ANY($1) AND u.status = 'active' AND s.expires_at > now()
        `, [tokenHashes]);
        return new Map(rows.map(row => [row.tokenHash, row]));
    }

    async setImpersonation(tokenHash, targetUserId, client = this.pool) {
        const result = await client.query('UPDATE sessions SET impersonated_user_id = $2 WHERE token_hash = $1', [tokenHash, targetUserId]);
        if (!result.rowCount) throw new Error('Your session has ended');
    }

    async revoke(token) {
        if (!validToken(token)) return null;
        const tokenHash = hashToken(token);
        await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
        return tokenHash;
    }

    async revokeUser(userId) {
        const { rows } = await this.pool.query('DELETE FROM sessions WHERE user_id = $1 RETURNING token_hash AS "tokenHash"', [userId]);
        return rows.map(row => row.tokenHash);
    }

    async purgeExpired() {
        const sessions = await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
        const attempts = await this.pool.query('DELETE FROM oauth_login_attempts WHERE expires_at <= now()');
        return { sessions: sessions.rowCount, loginAttempts: attempts.rowCount };
    }
}
