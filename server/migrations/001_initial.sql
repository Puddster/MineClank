-- Mirrors the existing SQLite stores one-to-one. Ownership and users arrive in later migrations.

CREATE TABLE app_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE bot_profiles (
    id TEXT PRIMARY KEY,
    profile JSONB NOT NULL,
    auto_start BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE bot_skin_cache (
    username_key TEXT PRIMARY KEY,
    skin_url TEXT,
    fetched_at BIGINT NOT NULL,
    lookup_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE saved_messages (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE pin_board_items (
    bot_id TEXT NOT NULL,
    type TEXT NOT NULL,
    ref TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (bot_id, type, ref)
);

CREATE INDEX pin_board_items_message_idx ON pin_board_items (ref) WHERE type = 'message';

CREATE TABLE notification_settings (
    bot_id TEXT PRIMARY KEY,
    settings JSONB NOT NULL
);

CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    subscription JSONB NOT NULL
);
