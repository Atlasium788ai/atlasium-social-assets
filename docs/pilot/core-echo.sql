-- Apply only to a separate pilot D1 database after the existing base schema.
-- This file grants no access. The worker never creates a user, seat or brand.
CREATE TABLE core_echo_grants (
  id TEXT PRIMARY KEY NOT NULL,
  subject TEXT NOT NULL,
  core_workspace TEXT NOT NULL,
  account_id TEXT NOT NULL,
  echo_workspace TEXT NOT NULL CHECK(echo_workspace <> 'workspace_atlasium'),
  echo_user TEXT NOT NULL CHECK(echo_user <> 'user_atlasium_owner'),
  brand_id TEXT NOT NULL,
  expires_ms INTEGER NOT NULL,
  revoked_ms INTEGER,
  UNIQUE(subject,core_workspace,account_id),
  UNIQUE(echo_workspace,echo_user)
);
-- A new grant gets a new ID. Never repurpose an old membership or restore a revoked one.
CREATE TRIGGER core_echo_fixed BEFORE UPDATE ON core_echo_grants
WHEN NEW.id <> OLD.id OR NEW.subject <> OLD.subject OR NEW.core_workspace <> OLD.core_workspace
 OR NEW.account_id <> OLD.account_id OR NEW.echo_workspace <> OLD.echo_workspace
 OR NEW.echo_user <> OLD.echo_user OR NEW.brand_id <> OLD.brand_id
 OR OLD.revoked_ms IS NOT NULL OR NEW.expires_ms > OLD.expires_ms
BEGIN SELECT RAISE(ABORT, 'Issue a new mapping after independent review'); END;
CREATE TABLE core_echo_sessions (
  id_hash TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES core_echo_grants(id) ON DELETE CASCADE,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX core_echo_sessions_expiry ON core_echo_sessions(expires_ms);
-- Deliberately separate from campaigns, providers and all publication queues.
CREATE TABLE core_echo_personal_drafts (
  grant_id TEXT PRIMARY KEY NOT NULL REFERENCES core_echo_grants(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  caption TEXT NOT NULL CHECK(length(caption) BETWEEN 1 AND 2200)
);
CREATE VIEW core_echo_current_seats AS
  SELECT g.id, g.subject, g.core_workspace, g.account_id, g.expires_ms, b.name
  FROM core_echo_grants g
  JOIN users u ON u.id = g.echo_user
  JOIN workspaces w ON w.id = g.echo_workspace
  JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = u.id
  JOIN brands b ON b.id = g.brand_id AND b.workspace_id = w.id
  WHERE g.revoked_ms IS NULL AND m.role IN ('member','editor')
    AND b.status = 'active' AND w.id <> 'workspace_atlasium'
    AND substr(w.id,1,19) = 'workspace_customer_'
    AND u.id <> 'user_atlasium_owner';
