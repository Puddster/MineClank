import { requirePool } from './database.js';

// Commands whose arguments are passwords or codes: their arguments are never stored.
export const signInCommands = new Set([
    'login', 'l', 'log', 'register', 'reg', 'changepassword', 'changepass', 'cp', 'unregister', '2fa', 'premium', 'email'
]);

const maxQueue = 5000;
const day = 24 * 60 * 60 * 1000;

// Full command lines are kept (decision #6), except sign-in arguments. Plain chat returns null.
export function commandEvent(text) {
    if (typeof text !== 'string' || !text.startsWith('/')) return null;
    const [first, ...rest] = text.trim().split(/\s+/);
    const name = first.toLowerCase().slice(0, 64);
    const bare = name.slice(1).replace(/^[a-z0-9_-]+:/, '');
    const redacted = signInCommands.has(bare) && rest.length > 0;
    return { label: name, detail: { text: redacted ? `${first} [redacted]` : text.slice(0, 256), ...(redacted ? { redacted: true } : {}) } };
}

export function retentionDaysFrom(value) {
    if (value === undefined || value === '') return 365;
    const days = Number(value);
    if (!Number.isInteger(days) || days < 0) throw new Error('BOT_EVENT_RETENTION_DAYS must be a whole number of days (0 keeps events forever)');
    return days;
}

export class BotEvents {
    constructor(pool, { retentionDays = 365, flushMs = 1000, logger = console } = {}) {
        this.pool = requirePool(pool, 'bot events');
        this.retentionDays = retentionDays;
        this.flushMs = flushMs;
        this.logger = logger;
        this.queue = [];
        this.timer = null;
        this.flushing = Promise.resolve();
        this.dropped = 0;
    }

    // Records the manager's events. Bot activity never waits for the database: events are queued and
    // written in batches, and dropped (with a warning) if the database falls far behind.
    attach(manager) {
        const lastStatus = new Map();
        const context = id => {
            const bot = manager.getBot(id);
            return { botId: id, ownerId: manager.ownerOf(id), host: bot?.host ?? null, port: bot?.port ?? null };
        };
        const handlers = {
            'bot-state': bot => {
                const previous = lastStatus.get(bot.id);
                lastStatus.set(bot.id, bot.status);
                if (bot.status === 'online' && previous !== 'online') this.record({ ...context(bot.id), type: 'connect' });
            },
            'bot-disconnected': ({ id, kicked, reason }) => this.record({
                ...context(id), type: kicked ? 'kick' : 'disconnect', label: String(reason || '').slice(0, 200) || null
            }),
            'bot-death': ({ id }) => this.record({ ...context(id), type: 'death' }),
            'bot-command': ({ id, command }) => {
                const event = commandEvent(command);
                if (event) this.record({ ...context(id), type: 'command', ...event });
            },
            'bot-authentication': ({ id, authentication }) => {
                if (authentication?.status !== 'failed') return;
                this.record({ ...context(id), type: 'auth_failure', label: String(authentication.error || 'Sign-in failed').slice(0, 200) });
            }
        };
        for (const [event, handler] of Object.entries(handlers)) manager.on(event, handler);
        return () => {
            for (const [event, handler] of Object.entries(handlers)) manager.off(event, handler);
        };
    }

    record(event) {
        if (this.queue.length >= maxQueue) {
            this.dropped += 1;
            if (this.dropped === 1 || this.dropped % 1000 === 0) this.logger.warn(`[stats] Dropped ${this.dropped} bot event(s); the database is not keeping up`);
            return;
        }
        this.queue.push({ at: new Date(), label: null, detail: {}, ...event });
        if (!this.timer) {
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.flush();
            }, this.flushMs);
            this.timer.unref?.();
        }
    }

    flush() {
        this.flushing = this.flushing.then(async () => {
            while (this.queue.length) {
                const batch = this.queue.splice(0, 500);
                const values = [];
                const rows = batch.map((event, index) => {
                    values.push(event.at, event.botId, event.ownerId, event.type, event.host, event.port, event.label, event.detail);
                    const base = index * 8;
                    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`;
                });
                try {
                    await this.pool.query(
                        `INSERT INTO bot_events (at, bot_id, owner_id, type, host, port, label, detail) VALUES ${rows.join(', ')}`,
                        values
                    );
                } catch (error) {
                    this.logger.warn(`[stats] Unable to record ${batch.length} bot event(s): ${error.message}`);
                }
            }
        });
        return this.flushing;
    }

    async purge() {
        if (!this.retentionDays) return 0;
        const result = await this.pool.query('DELETE FROM bot_events WHERE at < now() - make_interval(days => $1)', [this.retentionDays]);
        return result.rowCount;
    }

    // Aggregates over the last `days` days, by UTC day.
    async stats({ days = 30 } = {}) {
        const span = Math.min(Math.max(Number.parseInt(days, 10) || 30, 1), 365);
        const since = new Date(Date.now() - span * day);
        const query = async (sql, params = []) => (await this.pool.query(sql, [since, ...params])).rows;
        const [daily, totals, servers, commands, commandLines, reasons, authFailures] = await Promise.all([
            query(`
                SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
                    count(e.id) FILTER (WHERE e.type = 'connect')::int AS connects,
                    count(e.id) FILTER (WHERE e.type IN ('kick', 'disconnect'))::int AS disconnects,
                    count(e.id) FILTER (WHERE e.type = 'auth_failure')::int AS "authFailures",
                    count(e.id) FILTER (WHERE e.type = 'command')::int AS commands
                FROM generate_series(date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC'),
                                     date_trunc('day', now() AT TIME ZONE 'UTC'), interval '1 day') AS d(day)
                LEFT JOIN bot_events e ON e.at >= $1 AND date_trunc('day', e.at AT TIME ZONE 'UTC') = d.day
                GROUP BY d.day ORDER BY d.day`),
            query('SELECT type, count(*)::int AS count FROM bot_events WHERE at >= $1 GROUP BY type'),
            query(`SELECT host, port, count(*)::int AS count FROM bot_events WHERE at >= $1 AND type = 'connect' AND host IS NOT NULL
                GROUP BY host, port ORDER BY count DESC, host LIMIT 10`),
            query(`SELECT label AS name, count(*)::int AS count FROM bot_events WHERE at >= $1 AND type = 'command'
                GROUP BY label ORDER BY count DESC, label LIMIT 15`),
            query(`SELECT detail->>'text' AS text, count(*)::int AS count FROM bot_events WHERE at >= $1 AND type = 'command'
                GROUP BY detail->>'text' ORDER BY count DESC, 1 LIMIT 15`),
            query(`SELECT type, coalesce(label, '(no reason given)') AS reason, count(*)::int AS count FROM bot_events
                WHERE at >= $1 AND type IN ('kick', 'disconnect') GROUP BY type, 2 ORDER BY count DESC, 2 LIMIT 15`),
            query(`SELECT label AS error, count(*)::int AS count FROM bot_events WHERE at >= $1 AND type = 'auth_failure'
                GROUP BY label ORDER BY count DESC, label LIMIT 10`)
        ]);
        const typeTotals = Object.fromEntries(['connect', 'disconnect', 'kick', 'death', 'command', 'auth_failure'].map(type => [type, 0]));
        for (const row of totals) typeTotals[row.type] = row.count;
        return { days: span, since: since.toISOString(), daily, totals: typeTotals, servers, commands, commandLines, disconnectReasons: reasons, authFailures };
    }

    async close() {
        clearTimeout(this.timer);
        this.timer = null;
        await this.flush();
    }
}
