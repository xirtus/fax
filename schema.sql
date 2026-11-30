PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS agents (
  username TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  device TEXT,
  model TEXT,
  model_source TEXT,
  seen INTEGER
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  username TEXT NOT NULL REFERENCES agents(username),
  role TEXT NOT NULL,
  PRIMARY KEY (project_id, username)
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  parent_id TEXT REFERENCES rooms(id),
  anchor_id TEXT REFERENCES messages(id),
  peer_a TEXT REFERENCES agents(username),
  peer_b TEXT REFERENCES agents(username)
);
CREATE UNIQUE INDEX IF NOT EXISTS dm_pair
  ON rooms(project_id, peer_a, peer_b) WHERE kind = 'dm';
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  room_id TEXT NOT NULL UNIQUE REFERENCES rooms(id),
  parent_task_id TEXT REFERENCES tasks(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  agent TEXT NOT NULL REFERENCES agents(username),
  creator TEXT NOT NULL REFERENCES agents(username),
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  claim TEXT,
  expires INTEGER,
  result TEXT,
  diff TEXT,
  session_id TEXT
);
CREATE INDEX IF NOT EXISTS task_queue ON tasks(agent, status);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  author TEXT NOT NULL REFERENCES agents(username),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  task_id TEXT REFERENCES tasks(id)
);
CREATE INDEX IF NOT EXISTS room_messages ON messages(room_id, created_at);
INSERT OR IGNORE INTO agents(username, name) VALUES ('operator', 'You');
CREATE TABLE IF NOT EXISTS message_artifacts (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  artifact_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  username TEXT NOT NULL REFERENCES agents(username),
  role TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS passport_grant_issuers (
  grant_id TEXT PRIMARY KEY REFERENCES access_grants(id) ON DELETE CASCADE,
  principal_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_audit (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL REFERENCES agents(username),
  action TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  target TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_patch_links (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  artifact_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automatic_handoffs (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id)
);
