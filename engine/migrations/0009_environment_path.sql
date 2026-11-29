-- Carpeta raíz de un entorno importado (arrastrando o eligiendo una carpeta). NULL si no tiene.
-- Los subentornos se retiran: db::open los aplana en su entorno al arrancar (idempotente).
ALTER TABLE groups ADD COLUMN path TEXT;
