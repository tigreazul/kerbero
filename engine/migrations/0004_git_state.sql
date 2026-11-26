-- Estado git ampliado por proyecto, para el centro de control multiproyecto.
ALTER TABLE projects ADD COLUMN upstream TEXT;
ALTER TABLE projects ADD COLUMN ahead INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN behind INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN last_fetch_at INTEGER;
ALTER TABLE projects ADD COLUMN op_state TEXT;
ALTER TABLE projects ADD COLUMN stash_count INTEGER NOT NULL DEFAULT 0;
