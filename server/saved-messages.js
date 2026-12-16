import { randomUUID } from 'node:crypto';
import { requirePool } from './database.js';

const maxTitleLength = 80;
const maxCategoryLength = 40;
const maxMessageLength = 256;
const placeholderPattern = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;

export function savedMessageVariables(message) {
    const variables = new Set();
    for (const match of message.matchAll(placeholderPattern)) variables.add(match[1]);
    return [...variables];
}

function validateSavedMessage(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('Saved message must be an object');
    }

    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const category = typeof input.category === 'string' ? input.category.trim() : '';
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!title) throw new Error('Title cannot be empty');
    assertLength(title, maxTitleLength, 'Title');
    assertLength(category, maxCategoryLength, 'Category');
    if (!message) throw new Error('Message cannot be empty');
    assertLength(message, maxMessageLength, 'Message');
    if (/[\r\n]/.test(message)) throw new Error('Saved messages must be a single line');
    if (/\{\{|\}\}/.test(message.replace(placeholderPattern, ''))) {
        throw new Error('Placeholders must use {{name}} with a letter followed by letters, numbers, or underscores');
    }

    return { title, category, message };
}

function assertLength(value, limit, label) {
    if (value.length > limit) throw new Error(`${label} cannot exceed ${limit} characters`);
}

function validateId(id) {
    if (typeof id !== 'string' || !id || id.length > 80) throw new Error('Invalid saved message id');
    return id;
}

const selectColumns = 'id, title, category, message, created_at AS "createdAt", updated_at AS "updatedAt"';

function rowToMessage(row) {
    return {
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
    };
}

export class SavedMessages {
    constructor(pool) {
        this.pool = requirePool(pool, 'saved messages');
    }

    async list() {
        const { rows } = await this.pool.query(
            `SELECT ${selectColumns} FROM saved_messages ORDER BY lower(category), lower(title), id`
        );
        return rows.map(rowToMessage);
    }

    async has(id) {
        const { rowCount } = await this.pool.query('SELECT 1 FROM saved_messages WHERE id = $1', [id]);
        return rowCount > 0;
    }

    async create(input) {
        const values = validateSavedMessage(input);
        const now = new Date();
        const { rows } = await this.pool.query(
            `INSERT INTO saved_messages (id, title, category, message, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5) RETURNING ${selectColumns}`,
            [randomUUID(), values.title, values.category, values.message, now]
        );
        return rowToMessage(rows[0]);
    }

    async update(id, input) {
        const validId = validateId(id);
        const values = validateSavedMessage(input);
        const { rows } = await this.pool.query(
            `UPDATE saved_messages SET title = $1, category = $2, message = $3, updated_at = $4
             WHERE id = $5 RETURNING ${selectColumns}`,
            [values.title, values.category, values.message, new Date(), validId]
        );
        if (!rows.length) throw new Error('Saved message was not found');
        return rowToMessage(rows[0]);
    }

    async delete(id) {
        const result = await this.pool.query('DELETE FROM saved_messages WHERE id = $1', [validateId(id)]);
        if (!result.rowCount) throw new Error('Saved message was not found');
        return { id };
    }
}
