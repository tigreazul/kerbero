-- Recursos de agente activados por proyecto. Una fila = activado.
-- hash: huella de la configuración del servidor MCP al activarlo; si cambia, se desactiva.
CREATE TABLE project_resources (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, kind, name)
);
