CREATE TABLE roots (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE groups (
  name TEXT PRIMARY KEY,
  color TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  root_id INTEGER REFERENCES roots(id) ON DELETE SET NULL,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL,
  group_custom INTEGER NOT NULL DEFAULT 0,
  tech TEXT NOT NULL DEFAULT 'Desconocido',
  description TEXT,
  description_custom INTEGER NOT NULL DEFAULT 0,
  has_git INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  dirty_count INTEGER NOT NULL DEFAULT 0,
  last_commit_at INTEGER,
  last_commit_msg TEXT,
  modified_at INTEGER,
  status TEXT NOT NULL DEFAULT 'activo',
  pinned INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_projects_group ON projects(group_name);

CREATE VIRTUAL TABLE projects_fts USING fts5(
  name, description, tech, group_name, notes, rel_path,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
