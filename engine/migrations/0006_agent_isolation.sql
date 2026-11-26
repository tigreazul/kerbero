-- Sesiones de agente en una rama y un worktree propios (Fase 7).
ALTER TABLE agent_sessions ADD COLUMN worktree TEXT;
ALTER TABLE agent_sessions ADD COLUMN branch TEXT;
ALTER TABLE agent_sessions ADD COLUMN base_sha TEXT;
ALTER TABLE agent_sessions ADD COLUMN base_branch TEXT;
-- active | merged | discarded (NULL: sesión normal)
ALTER TABLE agent_sessions ADD COLUMN iso_state TEXT;
