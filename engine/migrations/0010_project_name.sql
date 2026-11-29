-- Nombre puesto a mano al agregar el proyecto: el re-escaneo no lo pisa con el de la carpeta.
ALTER TABLE projects ADD COLUMN name_custom INTEGER NOT NULL DEFAULT 0;
