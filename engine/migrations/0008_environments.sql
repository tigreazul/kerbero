-- Entornos y subentornos: un grupo puede colgar de otro (solo dos niveles).
-- parent: nombre del entorno que lo contiene (NULL = entorno de primer nivel).
-- custom: lo creó el usuario; no se borra aunque se quede sin proyectos.
ALTER TABLE groups ADD COLUMN parent TEXT;
ALTER TABLE groups ADD COLUMN custom INTEGER NOT NULL DEFAULT 0;
