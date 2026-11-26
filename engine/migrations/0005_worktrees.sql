-- Comandos de preparación de worktrees nuevos y relación worktree → repo principal.
ALTER TABLE projects ADD COLUMN setup_commands TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN common_dir TEXT;
ALTER TABLE projects ADD COLUMN is_worktree INTEGER NOT NULL DEFAULT 0;
