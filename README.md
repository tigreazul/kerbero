# Kerbero

Centro de control local para tus proyectos en macOS: catálogo por grupos, estado de Git, commits con IA, terminal por proyecto y recursos de agentes (skills, MCP). Local-first: nada sale de tu equipo salvo el diff que envías al proveedor de IA que elijas.

## Arquitectura

| Capa | Dónde | Qué hace |
| --- | --- | --- |
| Desktop UI | `src/renderer` | React + TypeScript, Tailwind, Zustand, TanStack Query, xterm.js |
| Desktop Host | `src/main`, `src/preload` | Electron: ventana, diálogos nativos, ciclo de vida, arranque del motor, IPC acotado |
| Core Engine | `engine/` | Rust + Tokio. JSON-RPC 2.0 por stdio (una línea por mensaje) |
| Datos | `~/Library/Application Support/Kerbero/kerbero.db` | SQLite (SQLx) + FTS5 |
| Recursos | sistema | Git CLI, shell (PTY), CLI de agentes (`claude`, `codex`, `ollama`) |

Módulos del motor (`engine/src`): `agent` (sesiones de chat por proyecto), `scanner` (descubre proyectos, solo lectura), `git`, `pty` (terminales), `ai` (adaptadores de proveedores), `resources` (skills y MCP), `db`.

## Requisitos

- Node 20.19+ y npm
- Rust estable: `brew install rustup && rustup default stable`
- Git

## Uso

```bash
npm install
npm run dev      # compila el motor (debug) y abre la app con recarga en caliente
npm run dist     # genera release/Kerbero-<versión>-arm64.dmg
```

## Cómo detecta proyectos

Cada carpeta raíz que agregas se recorre así: las subcarpetas de primer nivel son **grupos**; dentro, una carpeta es un **proyecto** si contiene `.git`, `package.json`, `pom.xml`, `composer.json`, `Cargo.toml`, etc. Los repos git anidados dentro de un proyecto (microservicios, microfrontends) también se listan. Una carpeta directa del grupo sin ningún proyecto dentro aparece como *Documentos*; las carpetas sin marcador más profundas no se listan (agrégalas con «Proyecto suelto»). La búsqueda baja hasta 4 niveles por grupo. Lo que editas en la app (estado, notas, descripción, grupo, fijado) se conserva entre escaneos, y si el disco no está montado los registros se mantienen.

## Agregar proyectos

«Agregar proyecto» ofrece cuatro caminos: una carpeta existente, clonar un repositorio (`git clone` con tus credenciales de git), crear un proyecto nuevo (carpeta vacía, con `git init` opcional) o agregar otra carpeta raíz para escanear. Al clonar o crear, el destino sugerido es la carpeta del grupo dentro de tu primera carpeta raíz; el diálogo muestra la ruta final antes de confirmar.

## Agente

La pestaña Agente lanza la CLI `claude` en la carpeta del proyecto y transmite su respuesta. Cada sesión se guarda en SQLite y se retoma con `--resume`.

- **Solo lectura** (por defecto): el agente solo recibe `Read`, `Grep` y `Glob`.
- **Puede editar**: suma `Edit` y `Write` con `--permission-mode acceptEdits`; pide confirmación al activarlo.
- En ambos modos no hay shell. Sí se cargan tus ajustes, hooks y `CLAUDE.md`.

### MCP y skills por proyecto

El panel derecho de la pestaña Agente decide qué recibe el agente en cada proyecto. Todo empieza desactivado.

- **Servidores MCP**: se leen de `.mcp.json` del proyecto y de `~/.claude.json` (usuario y local). Al activar uno, el agente puede usar **todas** sus herramientas sin confirmación por llamada, también en «Solo lectura». Solo los activados se pasan a la CLI (`--strict-mcp-config`), en un archivo temporal con permisos 0600 que se borra al terminar el turno. Si la configuración de un servidor cambia (por ejemplo tras un `git pull`), se desactiva y hay que volver a aprobarlo.
- **Skills**: sin ninguna activada el agente no tiene la herramienta `Skill`. Con alguna activada, las demás se bloquean una a una. La lista completa (plugins e integradas) aparece después del primer mensaje al agente.

## Pendiente

- Agente con otros proveedores (Codex, Ollama)
- Activar herramientas MCP una a una (hoy es por servidor completo)
- Revertir commits, tamaño en disco
