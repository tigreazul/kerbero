# Checklist: sección Git de Kerbero

Seguimiento de [PLAN-GIT.md](PLAN-GIT.md). Un ítem se marca con `[x]` solo cuando está implementado, compila y está probado con un perfil aislado y repos desechables. `[~]` = en curso.

Progreso: **123 / 128**

| Fase | Hechos |
|---|---|
| 0 Fundamentos | 14 / 14 ✅ |
| 1 Multiproyecto y remoto | 14 / 14 ✅ |
| 2 GitTab, staging y commit | 17 / 17 ✅ |
| 3 Historial y diff | 22 / 22 ✅ |
| 4 Ramas, stash, worktrees | 16 / 16 ✅ |
| 5 Grafo | 8 / 8 ✅ |
| 6 Merge, rebase, conflictos | 12 / 12 ✅ |
| 7 IA y agente | 6 / 6 ✅ |
| 8 Hosting gh/glab | 0 / 5 (pospuesta) |
| 9 Productividad | 14 / 14 ✅ |

---

## Fase 0 — Fundamentos

- [x] 0.1 Lock de escritura por repo (`Mutex` por ruta en `git/runner.rs`, tomado por commit, push, pull, switch, discard, init y operaciones en curso)
- [x] 0.2 Detección de estado de operación (merge / rebase / cherry-pick / revert / bisect)
- [x] 0.3 `git.status` devuelve `opState` + RPC `git.opAction` (continue / skip / abort) + banner en GitTab
- [x] 0.4 Ayuda para `index.lock` huérfano (≥60 s y sin git vivo en el repo, con confirmación)
- [x] 0.5 Timeouts: por inactividad en cada comando git (Write 600 s, Net 300 s, Read 60 s) y red de seguridad de 15 min en `engine.call` (salvo `git.*` y clone)
- [x] 0.6 SSH no interactivo (`GIT_SSH_COMMAND` con BatchMode y ConnectTimeout)
- [x] 0.7 Capturar stdout + stderr completos de cada comando git
- [x] 0.8 Registro de actividad (ring buffer + evento `git.activity` + panel «Actividad»)
- [x] 0.9 Progreso de operaciones (`--progress` → evento `git.progress`)
- [x] 0.10 Cancelación de operaciones (`git.cancel`, SIGTERM al grupo y SIGKILL a los 3 s)
- [x] 0.11 Migración 0004: `upstream`, `ahead`, `behind`, `last_fetch_at`, `op_state`, `stash_count`
- [x] 0.12 `Summary` / `save_git_summary` ampliados con los nuevos campos
- [x] 0.13 Puente a terminal `runInTerminal` (espera primer output en vez de 700 ms)
- [x] 0.14 «Reintentar en terminal» cuando push/pull falla por autenticación

## Fase 1 — Centro de control remoto y multiproyecto

- [x] 1.1 Fetch manual (`git.fetch` + botón en cabecera)
- [x] 1.2 Auto-fetch periódico configurable (intervalo, on/off, alcance; apagado por defecto)
- [x] 1.3 Badges ↑↓ / sin upstream / operación en curso en Sidebar
- [x] 1.4 Vistas Sidebar: «Por enviar», «Atrasados», «Sin remoto», «Con conflicto»
- [x] 1.5 Panel Cambios ampliado con pestañas y acciones por fila
- [x] 1.6 Acciones en lote: fetch / pull ff / push (`git.bulk`) con progreso
- [x] 1.7 Notificaciones nativas de macOS
- [x] 1.8 Modos de pull (ff-only, ff, rebase, merge) + autostash
- [x] 1.9 Diálogo «stash y reaplicar» al hacer pull o cambiar de rama
- [x] 1.10 Opciones de push (remoto/rama destino, set-upstream, force-with-lease + force-if-includes, follow-tags)
- [x] 1.11 Gestión de remotos (listar, agregar, quitar, renombrar, probar conexión)
- [x] 1.12 Publicar repo local en GitHub/GitLab (`gh` / `glab`) — probado con un `gh` simulado; glab sin probar con la CLI real
- [x] 1.13 Abrir repo / commit / rama / compare en el hosting web
- [x] 1.14 Identidad git por grupo o proyecto + aviso de email incorrecto

## Fase 2 — Rediseño de GitTab, staging y commit

- [x] 2.1 GitTab en subvistas (Cambios, Historial, Remotos, Actividad; Ramas, Stash, Worktrees y PRs se suman en sus fases)
- [x] 2.2 Barra de herramientas fija + layout de dos paneles redimensionable
- [x] 2.3 `FileChange` con XY (staged / unstaged separados)
- [x] 2.4 `git.stage` / `git.unstage` + listas Staged y Unstaged
- [x] 2.5 Commit sobre el índice (mantiene modo «simple» por selección)
- [x] 2.6 Amend (con precarga del último mensaje)
- [x] 2.7 `--no-verify`, `--signoff`, firma `-S`
- [x] 2.8 Co-authored-by + casilla «Co-autor: Claude»
- [x] 2.9 Salida de hooks visible + «Reintentar sin hooks»
- [x] 2.10 Contador 50/72, mensajes recientes y `commit.template`
- [x] 2.11 Prompt de IA para commits editable en Ajustes
- [x] 2.12 Ignorar desde la UI (archivo / extensión / carpeta, opción untrack)
- [x] 2.13 Ver ignorados y regla que los ignora (`check-ignore -v`)
- [x] 2.14 Plantillas `.gitignore` al crear proyecto
- [x] 2.15 Salvaguardas binarios / archivos grandes + aviso >50 MB sin LFS
- [x] 2.16 Ruta del ejecutable git configurable
- [x] 2.17 Atajos de teclado de la pestaña Git (S/U, ↑↓, ⌘↩, ⌘⇧↩, ⌘L, ⌘⇧L; ⌘B queda para la barra lateral)

## Fase 3 — Historial, diff y deshacer básico

- [x] 3.1 Log con padres, refs, `%aN` y paginación (la firma se verifica en el detalle, no en la lista, por rendimiento)
- [x] 3.2 Lista de historial virtualizada con scroll infinito (virtualización propia, sin dependencias nuevas)
- [x] 3.3 Diff estructurado: `git.show` (commit)
- [x] 3.4 Diff estructurado: `git.diffRange` (rango, staged, opciones)
- [x] 3.5 Detalle de commit (contiene en ramas/tags, copiar SHA/mensaje, guardar archivo, firma)
- [x] 3.6 Revertir commit (incluye merges con `-m 1`)
- [x] 3.7 Reset soft / mixed / hard con ref de respaldo
- [x] 3.8 Navegar árbol de archivos en un commit
- [x] 3.9 Restaurar archivo desde un commit
- [x] 3.10 Visor de diff: unificado / split
- [x] 3.11 Visor de diff: word-diff, resaltado ligero propio, ignorar espacios, contexto
- [x] 3.12 Visor de diff: buscar (⌘F), invisibles, chmod, saltar entre cambios
- [x] 3.13 Stage / unstage por hunk
- [x] 3.14 Stage / unstage por línea
- [x] 3.15 Descartar hunk / línea
- [x] 3.16 Comparar dos commits / WIP vs ref / rama vs rama
- [x] 3.17 Búsqueda de commits (mensaje, autor, pickaxe, ruta)
- [x] 3.18 Historial de archivo (`--follow`)
- [x] 3.19 Blame
- [x] 3.20 Historial de bloque de líneas (`log -L`)
- [x] 3.21 Reflog y commits perdidos
- [x] 3.22 Avatares locales + .mailmap

## Fase 4 — Ramas, tags, stash y worktrees

- [x] 4.1 Listado de refs (locales, remotas, tags, tracking)
- [x] 4.2 Crear / renombrar / borrar rama (local y remota)
- [x] 4.3 Checkout de rama remota como tracking + cambiar upstream
- [x] 4.4 Carpetas por prefijo, ramas fijadas, orden por uso, filtro
- [x] 4.5 Ayudas de nombre de rama
- [x] 4.6 Detección y borrado en lote de ramas obsoletas
- [x] 4.7 Fast-forward sin checkout
- [x] 4.8 Tags: crear, borrar, push
- [x] 4.9 Stash: listar, crear (mensaje, archivos, untracked), aplicar, pop
- [x] 4.10 Stash: ver, aplicar un archivo, renombrar, borrar
- [x] 4.11 Mensaje de stash con IA
- [x] 4.12 Snapshot de stash automático antes de que edite el agente (incluye archivos nuevos; no espera a un fetch en curso)
- [x] 4.13 Worktrees: listar, crear, eliminar, bloquear
- [x] 4.14 Relacionar worktrees con su repo padre en el catálogo
- [x] 4.15 Comandos de setup por worktree
- [x] 4.16 Limpieza de rama / worktree tras merge

## Fase 5 — Grafo de commits

- [x] 5.1 Cálculo de carriles en Rust (`git.graph`)
- [x] 5.2 Render del grafo (SVG, etiquetas de ref, nodo WIP) virtualizado
- [x] 5.3 Menú contextual por commit
- [x] 5.4 Filtros (ocultar / solo refs, first-parent, autor)
- [x] 5.5 Resaltar commits por enviar / por traer
- [x] 5.6 Stashes en el grafo
- [x] 5.7 Cherry-pick (uno y varios)
- [x] 5.8 Squash rápido de commits contiguos

## Fase 6 — Merge, rebase y conflictos

- [x] 6.1 Merge con opciones (ff, no-ff, squash, no-commit)
- [x] 6.2 Rebase con opciones (autostash, update-refs)
- [x] 6.3 Predicción de conflictos (`merge-tree`)
- [x] 6.4 Resolución de conflictos: tipos XY de `U`
- [x] 6.5 Resolución de conflictos: vista de tres paneles
- [x] 6.6 Resolución de conflictos con IA
- [x] 6.7 Herramientas externas de merge / diff + limpieza `.orig`
- [x] 6.8 Rebase interactivo visual
- [x] 6.9 Drop de commit y `rebase --onto`
- [x] 6.10 Bisect
- [x] 6.11 Deshacer última acción git
- [x] 6.12 Rehacer

## Fase 7 — IA y agente sobre git

- [x] 7.1 Explicar commit o rama con IA
- [x] 7.2 Revisión de código de la rama antes del push
- [x] 7.3 Contexto git opcional para el agente
- [x] 7.4 Sesiones de agente en rama / worktree aislado
- [x] 7.5 Commit Composer (dividir WIP en commits)
- [x] 7.6 Título y cuerpo de PR generados por IA (generar, copiar y abrir la página del hosting; crear el PR con gh/glab queda en la Fase 8)

## Fase 8 — Hosting `gh` / `glab` (opcional)

> Pospuesta por decisión del usuario (2026-11-26): `gh` y `glab` no están instalados; validarla exige instalarlos e iniciar sesión.

- [ ] 8.1 Detección de CLIs y estado de sesión
- [ ] 8.2 PRs: listar, crear, checkout
- [ ] 8.3 PRs: diff, revisar, fusionar
- [ ] 8.4 Estado de CI
- [ ] 8.5 Issues y enlaces `#123` / `JIRA-12`

## Fase 9 — Productividad transversal

- [x] 9.1 Paleta de comandos (⌘K)
- [x] 9.2 Comandos personalizados (global / grupo / proyecto / repo)
- [x] 9.3 `git grep` entre proyectos
- [x] 9.4 Búsqueda de commits entre proyectos
- [x] 9.5 Rama por tarea en varios repos
- [x] 9.6 Estadísticas y heatmap de actividad
- [x] 9.7 Abrir en editores externos (y en la línea)
- [x] 9.8 Submódulos
- [x] 9.9 Git LFS (detectar, activar en el repo, rastrear, pull, prune; los bloqueos solo se pueden validar contra un servidor real)
- [x] 9.10 Diff de imágenes
- [x] 9.11 Patches (crear / aplicar)
- [x] 9.12 Claves SSH
- [x] 9.13 Clone e init avanzados
- [x] 9.14 Zoom y atajos ⌘1..9
