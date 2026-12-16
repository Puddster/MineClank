import { requirePool, withTransaction } from './database.js';

const userColumns = 'id, email, display_name AS "displayName", avatar_url AS "avatarUrl", role, status';

export class AuthError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

// Accepts exact addresses, "*@example.com" for a whole domain, or "*" for anyone.
export function parseEmailPatterns(value) {
    if (!value) return [];
    return String(value).split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean).map(entry => {
        if (entry === '*') return entry;
        if (/^\*@[^@\s*]+$/.test(entry) || /^[^@\s*]+@[^@\s*]+$/.test(entry)) return entry;
        throw new Error(`Invalid email pattern: ${entry}`);
    });
}

export function emailMatches(email, patterns) {
    const normalized = String(email).toLowerCase();
    const domain = normalized.slice(normalized.lastIndexOf('@'));
    return patterns.some(pattern => pattern === '*' || pattern === normalized || (pattern.startsWith('*@') && pattern.slice(1) === domain));
}

function cleanText(value, limit) {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : null;
}

function cleanAvatarUrl(value) {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && value.length <= 2048 ? url.href : null;
    } catch {
        return null;
    }
}

export class Users {
    constructor(pool, { adminEmails = [], allowedEmails = [] } = {}) {
        this.pool = requirePool(pool, 'users');
        this.adminEmails = new Set(adminEmails.map(email => email.toLowerCase()));
        this.allowedEmails = allowedEmails;
    }

    isAdminEmail(email) {
        return this.adminEmails.has(String(email).toLowerCase());
    }

    // The allowlist is checked at every sign-in, so removing an entry stops new sessions for that address.
    isAllowed(email) {
        return this.isAdminEmail(email) || emailMatches(email, this.allowedEmails);
    }

    async signIn({ provider, subject, email, emailVerified, displayName, avatarUrl }) {
        if (typeof provider !== 'string' || !provider || typeof subject !== 'string' || !subject) {
            throw new AuthError('invalid_identity', 'The sign-in provider did not return an account id');
        }
        if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 320) {
            throw new AuthError('invalid_identity', 'The sign-in provider did not return an email address');
        }
        if (emailVerified !== true) throw new AuthError('email_unverified', 'The email address is not verified');
        if (!this.isAllowed(email)) throw new AuthError('not_allowed', 'This account is not allowed to sign in');

        return withTransaction(this.pool, async client => {
            const identity = await client.query(
                'SELECT user_id AS "userId" FROM user_identities WHERE provider = $1 AND provider_subject = $2',
                [provider, subject]
            );
            let userId = identity.rows[0]?.userId;
            if (!userId) {
                // Upsert by email so a second provider for the same verified address links to the same user.
                const created = await client.query(`
                    INSERT INTO users (email) VALUES ($1)
                    ON CONFLICT (email) DO UPDATE SET updated_at = users.updated_at
                    RETURNING id
                `, [email]);
                userId = created.rows[0].id;
                await client.query(
                    'INSERT INTO user_identities (provider, provider_subject, user_id, email) VALUES ($1, $2, $3, $4)',
                    [provider, subject, userId, email]
                );
            }
            const { rows } = await client.query(`
                UPDATE users SET
                    display_name = COALESCE($2, display_name),
                    avatar_url = COALESCE($3, avatar_url),
                    role = CASE WHEN $4 THEN 'admin' ELSE role END,
                    last_login_at = now(),
                    updated_at = now()
                WHERE id = $1
                RETURNING ${userColumns}
            `, [userId, cleanText(displayName, 120), cleanAvatarUrl(avatarUrl), this.isAdminEmail(email)]);
            const user = rows[0];
            if (user.status !== 'active') throw new AuthError('blocked', 'This account has been blocked');
            return user;
        });
    }

    async getById(id) {
        const { rows } = await this.pool.query(`SELECT ${userColumns} FROM users WHERE id = $1`, [id]);
        return rows[0] ?? null;
    }
}
