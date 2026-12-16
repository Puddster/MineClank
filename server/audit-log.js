import { requirePool } from './database.js';

const columns = `id::text, at, actor_id AS "actorId", actor_email AS "actorEmail",
    impersonated_user_id AS "impersonatedUserId", action, target_type AS "targetType",
    target_id AS "targetId", metadata, ip`;

// Append-only record of admin actions; the table refuses updates and deletes.
export class AuditLog {
    constructor(pool) {
        this.pool = requirePool(pool, 'audit log');
    }

    // Pass a transaction client so the entry commits together with the change it records.
    async record({ actorId = null, actorEmail = null, impersonatedUserId = null, action, targetType, targetId = null, metadata = {}, ip = null }, client = this.pool) {
        if (typeof action !== 'string' || !action) throw new Error('An audit action is required');
        if (typeof targetType !== 'string' || !targetType) throw new Error('An audit target type is required');
        const { rows } = await client.query(`
            INSERT INTO audit_log (actor_id, actor_email, impersonated_user_id, action, target_type, target_id, metadata, ip)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${columns}
        `, [actorId, actorEmail, impersonatedUserId, action, targetType, targetId, metadata, ip?.slice(0, 64) ?? null]);
        return rows[0];
    }

    // Newest first; `before` is the id of the last entry already shown.
    async list({ limit = 100, before = null } = {}) {
        const size = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
        const cursor = before === null || before === undefined ? null : String(before);
        if (cursor !== null && !/^\d{1,18}$/.test(cursor)) throw new Error('Invalid audit cursor');
        const { rows } = await this.pool.query(`
            SELECT ${columns} FROM audit_log
            WHERE $1::bigint IS NULL OR id < $1::bigint
            ORDER BY id DESC LIMIT $2
        `, [cursor, size]);
        return rows.map(row => ({ ...row, at: row.at.toISOString() }));
    }
}
