-- Admin controls: a bot can be killed (stopped until its owner starts it again) or blocked (cannot start).
ALTER TABLE bots ADD COLUMN admin_state TEXT NOT NULL DEFAULT 'none' CHECK (admin_state IN ('none', 'killed', 'blocked'));
ALTER TABLE bots ADD COLUMN admin_reason TEXT;
ALTER TABLE bots ADD COLUMN admin_by UUID REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE bots ADD COLUMN admin_at TIMESTAMPTZ;

-- Who did what, append-only. Actor and target are copied rather than referenced so that rows
-- outlive the users and bots they mention.
CREATE TABLE audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_id UUID,
    actor_email TEXT,
    impersonated_user_id UUID,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    metadata JSONB NOT NULL DEFAULT '{}',
    ip TEXT
);
CREATE INDEX audit_log_at_idx ON audit_log (at DESC, id DESC);
CREATE INDEX audit_log_target_idx ON audit_log (target_type, target_id);

CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
