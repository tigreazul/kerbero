-- Fase 9: comandos personalizados, confianza en los del repo y editor por proyecto.
CREATE TABLE custom_commands (
  id INTEGER PRIMARY KEY,
  -- global | group | project
  scope TEXT NOT NULL,
  -- nombre del grupo o id del proyecto ('' en global)
  target TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_custom_commands_scope ON custom_commands(scope, target);

-- Huella del .kerbero/commands.json que el usuario aceptó ejecutar (es código ajeno).
CREATE TABLE command_trust (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  trusted_at INTEGER NOT NULL
);

ALTER TABLE projects ADD COLUMN editor TEXT;
