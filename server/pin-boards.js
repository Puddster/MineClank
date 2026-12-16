import { requirePool, withTransaction } from './database.js';

const statusKeys = new Set(['health', 'hunger', 'air', 'experience', 'game-mode', 'player', 'session-time']);
const inventorySlots = new Set([5, 6, 7, 8, ...Array.from({ length: 36 }, (_, index) => index + 9), 45]);

export function validatePin(pin) {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) throw new Error('Invalid pin');
    const { type, ref } = pin;
    if (typeof ref !== 'string' || !ref || ref.length > 80) throw new Error('Invalid pin reference');
    if (type === 'status' && statusKeys.has(ref)) return { type, ref };
    if (type === 'inventory' && inventorySlots.has(Number(ref)) && String(Number(ref)) === ref) return { type, ref };
    if (type === 'message') return { type, ref };
    throw new Error('Invalid pin reference');
}

function validateBotId(id) {
    if (typeof id !== 'string' || !id || id.length > 80) throw new Error('Invalid bot id');
    return id;
}

async function lockBoard(client, id) {
    // Serialises concurrent edits to one bot's board so positions stay contiguous.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pin-board:' || $1))", [id]);
}

async function listWith(client, id) {
    const { rows } = await client.query('SELECT type, ref FROM pin_board_items WHERE bot_id = $1 ORDER BY position', [id]);
    return rows;
}

async function saveOrder(client, id, pins) {
    for (const [index, pin] of pins.entries()) {
        await client.query(
            'UPDATE pin_board_items SET position = $1 WHERE bot_id = $2 AND type = $3 AND ref = $4',
            [index, id, pin.type, pin.ref]
        );
    }
}

export class PinBoards {
    constructor(pool) {
        this.pool = requirePool(pool, 'pin boards');
    }

    list(id) {
        return listWith(this.pool, validateBotId(id));
    }

    // All boards, or only those of one owner's bots.
    async listAll(ownerId = null) {
        const { rows } = ownerId === null
            ? await this.pool.query('SELECT bot_id AS "botId", type, ref FROM pin_board_items ORDER BY bot_id, position')
            : await this.pool.query(`
                SELECT p.bot_id AS "botId", p.type, p.ref FROM pin_board_items p JOIN bots b ON b.id = p.bot_id
                WHERE b.owner_id = $1 ORDER BY p.bot_id, p.position
            `, [ownerId]);
        const boards = new Map();
        for (const { botId, type, ref } of rows) {
            if (!boards.has(botId)) boards.set(botId, []);
            boards.get(botId).push({ type, ref });
        }
        return Object.fromEntries(boards);
    }

    async set(id, pin, enabled) {
        if (typeof enabled !== 'boolean') throw new Error('Pin state must be a boolean');
        const botId = validateBotId(id);
        const validPin = validatePin(pin);
        return withTransaction(this.pool, async client => {
            await lockBoard(client, botId);
            if (enabled) {
                await client.query(`
                    INSERT INTO pin_board_items (bot_id, type, ref, position)
                    SELECT $1, $2, $3, COALESCE(MAX(position) + 1, 0) FROM pin_board_items WHERE bot_id = $1
                    ON CONFLICT (bot_id, type, ref) DO NOTHING
                `, [botId, validPin.type, validPin.ref]);
            } else {
                await client.query(
                    'DELETE FROM pin_board_items WHERE bot_id = $1 AND type = $2 AND ref = $3',
                    [botId, validPin.type, validPin.ref]
                );
            }
            const pins = await listWith(client, botId);
            await saveOrder(client, botId, pins);
            return pins;
        });
    }

    async move(id, source, target, after) {
        if (typeof after !== 'boolean') throw new Error('Invalid pin position');
        const botId = validateBotId(id);
        const validSource = validatePin(source);
        const validTarget = validatePin(target);
        return withTransaction(this.pool, async client => {
            await lockBoard(client, botId);
            const pins = await listWith(client, botId);
            const matches = pin => candidate => candidate.type === pin.type && candidate.ref === pin.ref;
            const sourceIndex = pins.findIndex(matches(validSource));
            const targetIndex = pins.findIndex(matches(validTarget));
            if (sourceIndex < 0 || targetIndex < 0) throw new Error('Pin board changed; try again');
            if (sourceIndex === targetIndex) return pins;
            const [item] = pins.splice(sourceIndex, 1);
            const index = pins.findIndex(matches(validTarget));
            pins.splice(index + (after ? 1 : 0), 0, item);
            await saveOrder(client, botId, pins);
            return pins;
        });
    }

    async deleteBot(id) {
        await this.pool.query('DELETE FROM pin_board_items WHERE bot_id = $1', [validateBotId(id)]);
    }

    // Gaps left in positions are harmless: order is kept and the next edit renumbers the board.
    async deleteOrphanMessagePins() {
        await this.pool.query(`
            DELETE FROM pin_board_items p
            WHERE p.type = 'message' AND NOT EXISTS (SELECT 1 FROM saved_messages m WHERE m.id = p.ref)
        `);
    }

    async deleteMessage(id) {
        const { rows } = await this.pool.query(
            "DELETE FROM pin_board_items WHERE type = 'message' AND ref = $1 RETURNING bot_id AS \"botId\"",
            [id]
        );
        return [...new Set(rows.map(row => row.botId))];
    }
}
