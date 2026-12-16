-- Raw bot activity for admin stats. Bot and owner are copied, not referenced, so history survives
-- deleted bots and users; rows older than BOT_EVENT_RETENTION_DAYS are purged.
CREATE TABLE bot_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    bot_id UUID NOT NULL,
    owner_id UUID,
    type TEXT NOT NULL CHECK (type IN ('connect', 'disconnect', 'kick', 'death', 'command', 'auth_failure')),
    host TEXT,
    port INTEGER,
    -- What to group by: the command name, the kick or disconnect reason, or the sign-in error.
    label TEXT,
    detail JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX bot_events_at_idx ON bot_events (at);
CREATE INDEX bot_events_type_at_idx ON bot_events (type, at);
CREATE INDEX bot_events_bot_at_idx ON bot_events (bot_id, at);
