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
        // Data from before user accounts existed belongs to the first listed admin.
        this.legacyOwnerEmail = adminEmails[0]?.toLowerCase() ?? null;
    }

    // Assigns unowned bots, saved messages and push devices to the user. A slug the user already
    // uses gets a suffix so the per-owner unique index holds.
    async claimLegacy(client, userId) {
        const { rows } = await client.query(`
            UPDATE bots b SET owner_id = $1,
                slug = CASE WHEN EXISTS (SELECT 1 FROM bots o WHERE o.owner_id = $1 AND lower(o.slug) = lower(b.slug))
                    THEN left(b.slug, 39) || '-' || left(b.id::text, 8) ELSE b.slug END
            WHERE b.owner_id IS NULL
            RETURNING b.id
        `, [userId]);
        await client.query('UPDATE saved_messages SET owner_id = $1 WHERE owner_id IS NULL', [userId]);
        await client.query('UPDATE push_subscriptions SET user_id = $1 WHERE user_id IS NULL', [userId]);
        return rows.map(row => row.id);
    }

    // At startup, so a restart after the legacy owner's first sign-in keeps everything assigned.
    async claimLegacyForExistingOwner() {
        if (!this.legacyOwnerEmail) return { userId: null, botIds: [] };
        return withTransaction(this.pool, async client => {
            const { rows } = await client.query('SELECT id FROM users WHERE email = $1', [this.legacyOwnerEmail]);
            if (!rows.length) return { userId: null, botIds: [] };
            return { userId: rows[0].id, botIds: await this.claimLegacy(client, rows[0].id) };
        });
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
            const claimedBotIds = String(email).toLowerCase() === this.legacyOwnerEmail
                ? await this.claimLegacy(client, user.id)
                : [];
            return { ...user, claimedBotIds };
        });
    }

    async getById(id, client = this.pool) {
        const { rows } = await client.query(`SELECT ${userColumns} FROM users WHERE id = $1`, [id]);
        return rows[0] ?? null;
    }

    // Admins cannot be blocked: remove them from ADMIN_EMAILS (and they lose the role at next sign-in) first.
    async setStatus(id, status, client = this.pool) {
        if (status !== 'active' && status !== 'blocked') throw new Error('Invalid user status');
        const { rows } = await client.query(`
            UPDATE users SET status = $2, updated_at = now()
            WHERE id = $1 AND ($2 = 'active' OR role <> 'admin')
            RETURNING ${userColumns}
        `, [id, status]);
        if (rows.length) return rows[0];
        const existing = await this.getById(id, client);
        if (!existing) throw new Error('User was not found');
        throw new Error('Admins cannot be blocked');
    }

    async list() {
        const { rows } = await this.pool.query(`
            SELECT ${userColumns.split(',').map(column => `u.${column.trim()}`).join(', ')},
                u.created_at AS "createdAt", u.last_login_at AS "lastLoginAt",
                (SELECT count(*)::int FROM bots b WHERE b.owner_id = u.id) AS "botCount"
            FROM users u ORDER BY lower(u.email)
        `);
        return rows.map(row => ({
            ...row,
            createdAt: row.createdAt.toISOString(),
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null
        }));
    }
}
