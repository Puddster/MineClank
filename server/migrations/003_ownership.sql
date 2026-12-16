-- Ownership: bots get UUIDs and an owner; the old user-chosen id becomes a slug unique per owner.
-- Rows that exist now have no owner until the first ADMIN_EMAILS user signs in and claims them.

ALTER TABLE bot_profiles RENAME TO bots;
ALTER TABLE bots RENAME COLUMN id TO slug;
ALTER TABLE bots DROP CONSTRAINT bot_profiles_pkey;
ALTER TABLE bots ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY;
ALTER TABLE bots ADD COLUMN owner_id UUID REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE bots ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- Microsoft token folders of existing bots are still named after the slug; the server moves them once.
ALTER TABLE bots ADD COLUMN legacy_auth_dir TEXT;
UPDATE bots SET legacy_auth_dir = slug;

CREATE UNIQUE INDEX bots_owner_slug_idx ON bots (owner_id, lower(slug));
CREATE INDEX bots_unowned_idx ON bots (id) WHERE owner_id IS NULL;

-- Per-bot tables now reference the bot and go with it.
ALTER TABLE pin_board_items ADD COLUMN bot_uuid UUID;
UPDATE pin_board_items p SET bot_uuid = b.id FROM bots b WHERE b.slug = p.bot_id;
DELETE FROM pin_board_items WHERE bot_uuid IS NULL;
ALTER TABLE pin_board_items DROP CONSTRAINT pin_board_items_pkey;
ALTER TABLE pin_board_items DROP COLUMN bot_id;
ALTER TABLE pin_board_items RENAME COLUMN bot_uuid TO bot_id;
ALTER TABLE pin_board_items ALTER COLUMN bot_id SET NOT NULL;
ALTER TABLE pin_board_items ADD PRIMARY KEY (bot_id, type, ref);
ALTER TABLE pin_board_items ADD FOREIGN KEY (bot_id) REFERENCES bots (id) ON DELETE CASCADE;

ALTER TABLE notification_settings ADD COLUMN bot_uuid UUID;
UPDATE notification_settings n SET bot_uuid = b.id FROM bots b WHERE b.slug = n.bot_id;
DELETE FROM notification_settings WHERE bot_uuid IS NULL;
ALTER TABLE notification_settings DROP CONSTRAINT notification_settings_pkey;
ALTER TABLE notification_settings DROP COLUMN bot_id;
ALTER TABLE notification_settings RENAME COLUMN bot_uuid TO bot_id;
ALTER TABLE notification_settings ADD PRIMARY KEY (bot_id);
ALTER TABLE notification_settings ADD FOREIGN KEY (bot_id) REFERENCES bots (id) ON DELETE CASCADE;

ALTER TABLE saved_messages ADD COLUMN owner_id UUID REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX saved_messages_owner_idx ON saved_messages (owner_id);

ALTER TABLE push_subscriptions ADD COLUMN user_id UUID REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);
