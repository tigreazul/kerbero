# Plan: potenciar la sección Git de Kerbero con lo mejor de GitKraken y Fork

> Fecha: 2026-11-25 · Estado: propuesta (sin cambios de código)
> Fuentes: gitkraken.com, help.gitkraken.com, git-fork.com y git-fork.com/releasenotes. Se catalogaron **221 features** (inventario completo en el Anexo A). Las tablas de fases de este plan son la capa **deduplicada y evaluada** frente al código actual de Kerbero.

Leyenda: **Valor** A/M/B (alto/medio/bajo, pensado para alguien que gestiona muchos proyectos locales desde Kerbero) · **Esfuerzo** S (≤1 día) · M (2–4 días) · L (1–2 semanas) · XL · **Origen** GK = GitKraken, F = Fork, K = idea propia de Kerbero.

---

## 1. Qué hay hoy

**Motor** (`engine/src/git.rs`, CLI de git, sin libgit2):

- `status()` parsea porcelain v2 con rama, upstream y ahead/behind. `kind_of()` colapsa el par XY en un solo tipo, así que **se pierde la distinción staged/unstaged**.
- `summary()` persiste en la base solo rama, dirty_count y el último commit; **no guarda upstream ni ahead/behind**.
- `log()` usa `%H|%h|%s|%an|%ct`: sin padres, sin refs, sin `--all`. La UI pide 30 commits.
- `diff()` solo hace `git diff HEAD` por archivo, en texto plano. No hay diff de commit, de rango ni del índice.
- `commit()` hace `add -A -- files` y luego `commit -- files`: es un commit por pathspec que ignora el índice, y **falla durante un merge en curso**.
- `push()` usa `origin` fijo cuando falta upstream; `pull()` es solo `--ff-only`.
- `branches()` lista solo ramas locales; `switch()` y `discard()` funcionan bien.
- No existen fetch, stash, tags, remotos, reset, revert, cherry-pick, merge, rebase, blame ni worktrees.

**RPC** (`engine/src/main.rs:236-298`): `git.status|log|diff|commit|push|pull|init|branches|switch|discard` y `ai.commitMessage`.

- Cada línea RPC se atiende en un `tokio::spawn` propio (`main.rs:99`), **sin lock por repo**.
- El host solo acepta nombres de método con el patrón `^[a-z]+\.[a-zA-Z]+$` (`src/main/index.ts:52`). Vale `git.stashList`, no `git.stash.list`.
- `engine.call` no tiene timeout.

**UI** (`GitTab.tsx`, una columna):

- Cabecera con la rama, ↑↓ (sin fetch previo, así que puede estar desfasado), Pull, Push y cambio de rama.
- Lista de archivos con checkbox y diff inline coloreado.
- Mensaje de commit con IA, más Commit, Commit y push, y Descartar.
- Historial plano de 30 commits.

**Multiproyecto**:

- `ChangesView` lista los proyectos con `dirtyCount > 0`.
- El Sidebar marca con un punto ámbar los proyectos sucios.
- No hay fetch global ni estado remoto agregado.

**Reutilizable**:

- Terminal por proyecto: `createTerminal(projectId, command)`.
- Agente `claude` con refresco de git al terminar el turno (`agent.rs:466`).
- `ai::run_cli` para claude, codex y ollama.
- La tabla `settings`.
- La confirmación nativa.
- `setWindowOpenHandler`, que ya abre los enlaces http(s) en el navegador.

## 2. Principios de diseño

1. **Seguir con la CLI de git.** Da gratis hooks, firma, LFS, credenciales, includeIf y mailmap. Las operaciones complejas se resuelven así:
   - Hunk y línea con `git apply --cached [-R]`.
   - Rebase interactivo con `GIT_SEQUENCE_EDITOR`.
   - Predicción de conflictos con `git merge-tree --write-tree` (git ≥ 2.38).
2. **Local-first.** Nada de OAuth propio ni nube. El hosting se resuelve detectando las CLIs `gh` y `glab`, igual que `ai::providers` detecta las de IA.
3. **Multiproyecto primero.** Lo que diferencia a Kerbero no es copiar el grafo de GitKraken, sino ver y operar **todos** los proyectos a la vez.
4. **Seguridad en lo destructivo.** Esto cubre reset --hard, force push, stash drop y borrar ramas:
   - Siempre pasa por la confirmación nativa.
   - Antes se guarda un ref de respaldo `refs/kerbero/backup/<ts>`.
   - Los argumentos se validan: `check-ref-format`, rechazo de `-` inicial y `--` antes de los pathspecs.
5. **El agente como ciudadano de git.** Rama o worktree aislado, revisión del diff, deshacer y co-autoría.
6. **Lo interactivo va a la terminal de Kerbero.** Credenciales HTTPS, passphrase SSH, `gh auth`, mergetool y bisect se lanzan en la terminal en vez de reimplementarlos.

## 3. Fases

Las fases se ordenan por el grafo de dependencias corregido, no por categorías. Cada fase deja algo usable.

### Fase 0 — Fundamentos (prerrequisito de casi todo)

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Lock de escritura por repo + estado de operación | GK, F | A | M | `HashMap<path, Arc<Mutex<()>>>` en `Ctx`, tomado por `write()` y el fetch. `op_state` (merge, rebase, cherry-pick, revert, bisect) vía `rev-parse --git-path`. RPC `git.opState`, `git.continue`, `git.abort` y `git.skip`. Banner en GitTab. Ayuda para borrar un `index.lock` huérfano, con confirmación. |
| Timeouts y SSH no interactivo | — | A | S | `tokio::time::timeout` en `run()` y timeout en `engine.call` (`src/main/engine.ts:65`). `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=10"`, porque `GIT_TERMINAL_PROMPT=0` no cubre passphrase ni host-key. |
| Registro de actividad, progreso y cancelación | GK (Activity log), F (Activity Manager) | A | M | `run()` registra `{id, repo, args, ms, code, stdout, stderr}` en un ring buffer. Hoy solo se devuelve stderr **o** stdout, y husky o lint-staged escriben en ambos. Eventos `git.activity` y `git.progress` (con `--progress`), y `git.cancel` con `kill_on_drop`. Rama nueva en el enrutado de eventos de `App.tsx`. Las entradas del auto-fetch van en una sección aparte. |
| Migración 0004: estado git ampliado | — | A | S | Columnas `upstream`, `ahead`, `behind`, `last_fetch_at`, `op_state` y `stash_count` en `projects`. Se amplían `Summary` y `save_git_summary`. |
| Puente a terminal | GK, F | M | S | `runInTerminal(projectId, cmd)` cambia a la pestaña Terminal. Hay que sustituir el `setTimeout(700)` por esperar al primer output del pty. Si un push o pull falla por autenticación, el toast ofrece «Reintentar en terminal». |

**Hecho cuando:** dos operaciones de escritura sobre el mismo repo se serializan, una red caída no cuelga la app, se ve el log de actividad y el catálogo trae ahead/behind.

### Fase 1 — Centro de control remoto y multiproyecto (el diferenciador)

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Fetch manual | GK, F | A | M | `git::fetch(path, prune)` con `fetch --all --prune --progress`. RPC `git.fetch` y botón en la cabecera. |
| Auto-fetch periódico | GK, F | A | M | Tarea tokio con intervalo configurable en `settings`, que recorre los proyectos activos no `missing` con `Semaphore(4)`. Salta los repos con el lock tomado y emite `git.summaryChanged`. |
| Badges ↑↓ y nuevas vistas en el Sidebar | K | A | S | La fila muestra ↑N ↓M, «sin upstream» y «operación en curso». Vistas nuevas: «Por enviar», «Atrasados», «Sin remoto» y «Con conflicto». |
| Panel Cambios ampliado (Launchpad local) | GK (Launchpad/Workspaces) | A | M | Pestañas Sin commitear, Por enviar, Atrasados, Conflicto y Sin remoto, con acciones por fila y checkboxes para operar en lote. |
| Acciones en lote (fetch, pull ff, push) | GK (Workspaces, CLI) | A | M | `git.bulk(op, projectIds\|group)` con semáforo y progreso por proyecto. Push solo si ahead>0 y el árbol está limpio. Devuelve un resumen. |
| Notificaciones nativas | GK | M | S | «3 proyectos atrasados» o «push en lote: 1 fallo», vía `Notification` en el host. |
| Modos de pull y autostash | GK, F | A | S | `pull(mode: ff-only\|ff\|rebase\|merge, autostash)`. Dropdown en Pull con el modo por defecto en Ajustes o por proyecto. Diálogo «Tienes cambios: ¿stash y reaplicar?» también al cambiar de rama. |
| Opciones de push | GK, F | M | S | Remoto y rama destino, `--set-upstream`, `--force-with-lease` (confirmación danger) y `--tags`. Se detecta el upstream con `rev-parse @{u}` en lugar del texto del error. |
| Gestión de remotos | GK, F | M | S | `git.remotes`, `remoteAdd`, `remoteRemove`, `remoteRename` y `remoteTest` (`ls-remote --heads` con timeout), con la misma validación de URL que `clone()`. |
| Publicar repo local en GitHub/GitLab | GK, F | A | S | Con `gh repo create --source . --push` o `glab repo create`, solo si la CLI está y tiene sesión. Cubre los proyectos creados con «Crear proyecto». |
| Abrir en el hosting web | F, GK | M | S | `git.webUrl(kind)` convierte el remoto SSH o HTTPS a una URL https de repo, commit, rama o compare. Basta `window.open`, porque `setWindowOpenHandler` ya lo enruta. |
| Identidad git por grupo o proyecto | GK (Profiles) | A | S | `git.identity()` (`config --show-origin user.email`) y `setIdentity` (`config --local` o `includeIf gitdir:` por carpeta de grupo). Muestra el autor efectivo junto a Commit y avisa si no coincide con la identidad del grupo. |

**Hecho cuando:** al abrir Kerbero se ve, sin entrar a cada repo, qué proyectos hay que enviar, traer o resolver, y se puede hacer fetch o pull de un grupo entero.

### Fase 2 — Rediseño de GitTab + staging real + commit completo

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| GitTab en subvistas | GK, F | A | M | Barra fija: rama, ↑↓, Fetch, Pull▾, Push▾, Stash, Rama+. Segmentado: Cambios, Historial, Ramas, Stash, Worktrees y PRs. Layout de dos paneles redimensionables (lista y detalle). |
| Modelo de staging con índice (XY) | GK, F | A | M | `FileChange` con `index_kind` y `worktree_kind`. `git.stage` y `git.unstage` (`restore --staged`). `commit()` en modo `index`; el modo actual por selección queda como «simple». Dos listas, Staged y Unstaged. |
| Opciones de commit | GK, F | A | S | amend (precarga el último mensaje), `--no-verify`, `--signoff`, trailers `Co-authored-by` y casilla «Co-autor: Claude», preactivada si el agente editó. Toggle `-S` para la firma. |
| Hooks visibles | GK, F | M | S | La salida completa del hook va a la Actividad. Si el commit falla y hay pre-commit, se ofrece «Reintentar sin hooks», con confirmación. |
| Ayudas al mensaje de commit | GK, F | M | S | Contador de 50/72 caracteres, mensajes recientes y `commit.template`. Prompt de IA editable en Ajustes. |
| Ignorar desde la UI y ver ignorados | GK, F | M | S | `git.ignore(pattern, untrack)` por archivo, extensión o carpeta. Toggle `status --ignored` y `check-ignore -v` para explicar por qué se ignora un archivo. Plantillas `.gitignore` en «Crear proyecto». |
| Salvaguardas de archivos grandes y binarios | F | M | S | No diferenciar binarios ni archivos untracked de más de 1 MB. Aviso de archivos de más de 50 MB sin LFS antes de commitear. Ruta de git configurable. |
| Atajos de teclado | GK, F | M | S | ⌘↩ commit, ⌘⇧↩ stage todo y commit, S/U stage y unstage, ⌘L fetch, ⌘B nueva rama, ⌘⇧F buscar. |

**Hecho cuando:** se puede hacer stage parcial por archivo, enmendar, commitear durante un merge y ver por qué falló un hook.

### Fase 3 — Historial, diff y deshacer básico

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Log con padres, refs y paginación | GK, F | A | S | `%H %P %D %aN %aE %ct %G? %s`, con `--all`, `--skip` y filtros (autor, grep, ruta, first-parent). `useInfiniteQuery` en la UI y lista virtualizada (`@tanstack/react-virtual`). |
| Diff estructurado (commit, rango, staged) | GK, F | A | M | `git.show(sha)` con metadatos y numstat, y `git.diffRange(a, b, files, opts)` con staged, ignore-ws, contexto N y `--word-diff=porcelain`. Devuelve JSON por archivo y por hunk, y marca los binarios y los cambios de modo. |
| Detalle de commit | F | M | S | Ramas y tags que lo contienen (`--contains`), copiar SHA o mensaje, guardar un archivo de esa revisión, badge de firma verificada. |
| **Revert y reset** (desde el historial plano) | GK, F | A | S | `git.revert(sha, mainline, noCommit)` y `git.reset(rev, mode)` con ref de respaldo; hard pide confirmación danger. **No depende del grafo**: menú contextual en el historial actual. Ya figura en el README como «Revertir commits». |
| Restaurar archivo desde un commit y navegar el árbol | GK, F | M | M | `git.tree(rev, dir)` (`ls-tree`), `git.blobText` y `git.restoreFile(rev, files)`. Sirve para recuperar lo que rompió el agente. |
| Visor de diff avanzado | GK, F | A | L | Unificado o split, word-diff, resaltado de sintaxis ligero, ignorar espacios, contexto ajustable, buscar en el diff (⌘F), caracteres invisibles, cambios chmod, saltar al siguiente cambio. |
| Staging y descarte por hunk o línea | GK, F | A | L | Hunks desde el diff estructurado. Stage o unstage con `git apply --cached [-R] --unidiff-zero`; descarte con `apply -R` sobre el worktree. Botones por hunk y selección de líneas. |
| Comparar selecciones | GK, F | M | M | Dos commits, WIP contra commit o rama, rama contra rama (`a...b`). Selector de refs y vista de diff reutilizada. |
| Búsqueda de commits | GK, F | M | S | `--grep`, `--author`, `-S`/`-G` (pickaxe) y ruta, con resaltado o filtro. |
| Historial de archivo, blame y `log -L` | GK, F | M | M | `log --follow`, `blame --porcelain` como JSON por línea, y `log -L a,b:file` para el historial de un bloque. |
| Reflog y commits perdidos | F | M | S | `git.reflog`, con «Crear rama aquí» y «Reset aquí». |
| Avatares locales y .mailmap | F | B | S | Iniciales y un color derivado del hash del email; sin Gravatar, por privacidad. |

**Hecho cuando:** se puede abrir cualquier commit, ver su diff en split, revertirlo, recuperar un archivo y hacer stage de hunks sueltos.

### Fase 4 — Ramas, tags, stash y worktrees

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Refs completas y CRUD | GK, F | A | M | `git.refs()` con `for-each-ref` (locales, remotas, tags, upstream y track). Crear, renombrar, borrar (local y remota), checkout de una remota como tracking y cambiar upstream. |
| Organización de ramas | GK, F | M | S | Carpetas por prefijo (`feat/`, `fix/`), fijadas, orden por uso reciente, filtro y ayudas de nombre (espacios a `-`, validación en vivo). |
| Ramas obsoletas y limpieza en lote | F | M | S | Upstream `[gone]` o `branch --merged` contra la rama por defecto. Borrado múltiple, también entre proyectos. |
| Fast-forward sin checkout | F | M | S | `fetch origin main:main` cuando la rama está behind. También en lote. |
| Tags | GK, F | M | S | Crear (anotado o ligero), borrar local o remoto y push de tags. |
| Gestión de stash | GK, F | A | M | list, push (mensaje, archivos, untracked), apply, pop, drop con confirmación, show, aplicar un solo archivo y renombrar. Mensaje de stash generado con IA. |
| Snapshot de stash antes del agente | GK, F | A | S | `git stash store $(git stash create)` como punto de respaldo que no limpia el WIP. Se hace automáticamente al activar «Puede editar». |
| Worktrees | GK, F | A | M | list (`--porcelain`), add (rama nueva o existente; ruta por defecto `<repo>.worktrees/<rama>`), remove y lock. El scanner ya los lista como proyectos sueltos: falta relacionarlos con su repo padre. |
| Comandos de setup por worktree | GK | M | S | Columna `setup_commands` en `projects` (por ejemplo `npm install` o `cp .env`), ejecutados con salida a Actividad. |
| Limpieza tras el merge | GK | M | S | Si el upstream desaparece o el PR se fusionó, se ofrece borrar worktree, rama local y rama remota de una vez. |

### Fase 5 — Grafo de commits

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Grafo de commits (lectura + menú contextual) | GK, F | A | L | `git.graph(skip, limit)` calcula los carriles y colores en Rust a partir de los padres. Columna SVG, etiquetas de ref con el color del carril, nodo WIP arriba y lista virtualizada. Sin drag & drop. |
| Filtros del grafo | GK, F | M | M | Ocultar o mostrar solo ciertas refs, first-parent, colapsar merges, autor. Preferencia por proyecto. |
| Resaltar por enviar y por traer | F | M | S | `@{u}..HEAD` y `HEAD..@{u}` marcados en el grafo. |
| Stashes en el grafo | GK, F | B | S | Nodo de stash sobre su commit base. |
| Cherry-pick (uno o varios) | GK, F | M | S | `git.cherryPick(shas, x, noCommit)` desde la selección múltiple. |
| Squash rápido | GK, F | M | S | Rango lineal no publicado con `reset --soft base` y un commit con el mensaje combinado. **No requiere el rebase interactivo.** Ref de respaldo. |

### Fase 6 — Merge, rebase y conflictos

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Merge y rebase con opciones | GK, F | A | M | `git.merge(ref, {ff, noFf, squash, noCommit})` y `git.rebase(onto, {autostash, updateRefs})`. |
| Predicción de conflictos | F, GK | M | S | `merge-tree --write-tree --name-only`, condicionado a git ≥ 2.38. Indicador en los diálogos y «¿Al día con main?» en la cabecera. |
| Resolución de conflictos integrada | GK, F | A | L | `git.conflictFile` devuelve base, ours y theirs (`:1:`, `:2:`, `:3:`). **Conserva el XY de `U`** para distinguir both-modified, deleted-by-us y added-by-them. Vista de tres paneles con «actual / entrante / ambos» por región, y `resolve` con contenido, ours o theirs. Reutiliza el visor de diff. |
| Resolución de conflictos con IA | GK | A | M | `ai.resolveConflict` sobre `ai::run_cli`, con salida JSON `{resolution, explanation, confidence}` por región. Es una propuesta que se acepta o se edita. |
| Herramientas externas de merge y diff | GK, F | B | S | `git mergetool` o `difftool` en la terminal de Kerbero. Ajuste para borrar los `.orig`. |
| Rebase interactivo visual | GK, F | M | L | Lista con pick, reword, squash, fixup, drop y reordenar, solo sobre commits no publicados. `GIT_SEQUENCE_EDITOR` apunta a un script temporal, con `--update-refs` opcional y ref de respaldo. |
| Drop de commit y `rebase --onto` de un rango | GK, F | M | M | Sobre el motor del rebase scriptado. |
| Bisect | F | B | M | MVP en la terminal; después, marcas good y bad en el grafo con un banner de `op_state`. |
| Deshacer y rehacer acciones git | GK | A | **L** | Tabla `git_undo` con `{tipo, HEAD previo guardado, ref, stash}`. **No usar `HEAD@{1}`.** Cubre commit, checkout, borrar rama, reset y discard (con stash previo, incluidos untracked). Alcance explícito: solo la última acción soportada, como en GitKraken, y bloqueado durante una operación en curso. |

### Fase 7 — IA y agente sobre git

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Explicar un commit o una rama | GK | M | S | `ai.explain` sobre `git.show` o el rango `base...HEAD`, truncado a 60 KB. |
| Revisión de código de la rama antes del push | F | A | S | `ai.review(range)` devuelve hallazgos JSON `{file, line, severity, note}` que abren el diff en la línea. Alternativa: una sesión de agente en solo lectura. |
| Contexto git para el agente | GK (MCP) | M | S | Adjuntar al prompt, de forma opcional, rama, status, últimos commits y diff truncado. Más adelante, un MCP interno de solo lectura (`git_status`, `git_log`, `git_diff`). |
| Sesiones de agente en worktree aislado | GK (Agent sessions) | A | L | **Hoy no existe nada de esto (missing).** El agente trabaja en una rama `kerbero/<slug>` con su worktree; al terminar el turno (`agent.rs:466`) se muestra el diff contra la base y se puede fusionar, hacer squash o descartar. |
| Commit Composer | GK | M | L | La IA propone dividir el WIP en commits `[{message, files/hunks}]`. El plan se puede editar y se aplica con staging por hunk y ref de respaldo. |
| PR con título y cuerpo generados por IA | GK | M | S | Se apoya en la Fase 8. |

### Fase 8 — Hosting vía `gh`/`glab` (opcional, ver decisiones)

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Detección de CLIs y estado de sesión | — | M | S | Módulo `hosting.rs`: `gh auth status` y `glab auth status`, incluido GitLab self-hosted. |
| Pull requests: listar, crear, checkout | GK, F | M | M | `gh pr list --json`, `pr create`, y `pr checkout` (opcionalmente en un worktree). |
| Revisar y fusionar PRs | GK, F | M | M | `gh pr diff`, `pr review` y `pr merge --squash --delete-branch`. |
| Estado de CI | GK | M | S | `gh pr checks`, `gh run list --branch` y `glab ci status`, como badge en el panel Cambios. |
| Issues y enlaces | GK, F | B | S | `issue list` y reglas regex por proyecto que enlazan `#123` o `JIRA-12`. |

### Fase 9 — Productividad transversal

| Feature | Origen | Valor | Esf. | Implementación |
|---|---|---|---|---|
| Paleta de comandos (⌘K/⌘P) | GK, F (Quick Launch) | A | M | Búsqueda difusa sobre proyectos (FTS existente), ramas y acciones git según el contexto, más los comandos personalizados. |
| Comandos personalizados por proyecto o grupo | F | A | M | Tabla `custom_commands` y `.kerbero/commands.json` del repo (con confirmación, porque es código ajeno). Variables `${branch}`, `${sha}`, `${files}` y `${input:x}`. Se ejecutan en la terminal. Git-flow se implementa como plantilla. |
| Búsqueda de código entre proyectos (`git grep`) | F | A | S | `git grep -n` en cualquier revisión, en el repo o en un grupo, con los resultados en streaming. |
| Búsqueda de commits entre proyectos | K | M | M | `log --all --grep -i` por repo con semáforo. Depende del **diff estructurado** (para abrir el commit), no del grafo. |
| Rama por tarea en varios repos | GK (`gk work`) | M | M | Crear o cambiar de rama y commitear en lote en los microservicios de un grupo. |
| Estadísticas y heatmap de actividad | F | B | M | Por proyecto en InfoTab y global por grupo. |
| Abrir en editores externos y en una línea | GK, F | M | S | Lista blanca de apps detectadas, editor por proyecto, `code -g file:line` desde el diff. |
| Submódulos | GK, F | B | M | `submodule status` y `update`, `diff --submodule=log`, aviso de puntero sin push. |
| Git LFS | GK, F | B | M | Detectar, avisar, track, pull, prune y locks. |
| Diff de imágenes | F | B | M | Lado a lado, swipe y onion skin. |
| Patches | GK, F | B | S | «Copiar como patch» y «Aplicar patch». |
| Claves SSH | F | B | M | Listar `~/.ssh/*.pub`, generar en la terminal y probar con `ssh -T`. |
| Clone e init avanzados | GK | B | S | `--depth` y `--branch`, `--unshallow`, `init.defaultBranch` (hoy se usa el global, que puede ser `master`) y primer commit con README y `.gitignore`. |
| Zoom y atajos ⌘1..9 para proyectos fijados | GK | B | S | `webContents.setZoomFactor`. |

## 4. Quick wins (alto valor, ≤1 día cada uno, tras la Fase 0)

1. **Revert y reset desde el historial actual.** Cierra el pendiente del README.
2. **Fetch + ahead/behind persistido + badges en el Sidebar.** Da el estado real de todos los repos.
3. **Opciones de commit:** amend, co-autor «Claude» y no-verify.
4. **Identidad git por grupo**, con aviso de email incorrecto.
5. **Abrir en GitHub/GitLab** (sin IPC nuevo) y **publicar repo** con `gh`/`glab`.
6. **Snapshot de stash antes de que edite el agente.**
7. **`git grep` entre proyectos.**

## 5. Descartado o pospuesto

| Feature | Motivo |
|---|---|
| Editor de archivos integrado (GK) | Kerbero delega la edición en el editor externo y en el agente; se cubre con «Abrir en editor en la línea». |
| Drag & drop de ramas y commits (GK, F) | Coste alto; los menús contextuales y la paleta lo cubren. Pospuesto. |
| Funciones cloud y de equipo de GK: Cloud Workspaces, Cloud Patches, Team View, Conflict Prevention de equipo, Insights/DORA, sincronización de perfiles, CLI `gk`, notificaciones de GitHub | Requieren backend o cuenta y contradicen el enfoque local-first de un solo usuario. Como mucho, un `kerbero .` desde la terminal. |
| Pestañas de repos (GK, F) | El sidebar de proyectos de Kerbero ya cumple esa función. |
| Muro de pago para repos privados (GK) | No aplica. |

## 6. Decisiones abiertas

1. **CLI de git o libgit2.** Recomiendo seguir con la CLI (hooks, firma, LFS y credenciales gratis) y usar libgit2 solo si el grafo de repos enormes resulta lento.
2. **Dependencias nuevas en el renderer.** `@tanstack/react-virtual` para listas y grafo, y un diff con resaltado (jsdiff más un highlighter ligero como Shiki o Prism) o uno propio.
3. **Hosting.** ¿Entra la Fase 8 (`gh`/`glab`), incluido el GitLab self-hosted, o se queda en «abrir en web» y «publicar»?
4. **Rediseño de GitTab** en subvistas y dos paneles. Es necesario a partir de la Fase 2; conviene validar un boceto antes.
5. **Auto-fetch:** intervalo por defecto (sugerido 10 min), si se activa por defecto y si cubre todos los proyectos o solo los fijados o recientes.

## 7. Riesgos

- **Rendimiento con 100 o más proyectos:** semáforos de 4 a 8, saltar los `missing` y archivados, cachear el `Summary`.
- **Concurrencia** entre el agente, el auto-fetch y el usuario sobre `index.lock`: lo resuelve el lock de la Fase 0.
- **Destructivos:** confirmación, ref de respaldo y deshacer.
- **Inyección de argumentos** desde el renderer: validar refs y rutas en el motor.
- **Comandos personalizados del repo** (`.kerbero/commands.json`): son código ajeno y exigen aprobación explícita, igual que los MCP de proyecto.

---

## Anexo A — Inventario completo de features investigadas (221)

Generado a partir de la investigación web. Puede haber solapamientos entre productos: el plan de arriba es la capa deduplicada.


### ai (15)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| AI merge conflict auto-resolve | GitKraken | sí | Auto-resolve with AI proposes a resolution for each conflicted hunk, with an explanation and a confidence level, to accept or discard (Preview). | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| AI commit/stash messages and explanations | GitKraken | sí | Generates commit messages from staged changes (including on amend) and stash messages. Explain commits and Explain Branch Changes give summaries, and it writes PR titles and descriptions. Supports BYOK (OpenAI, Anthropic, Gemini, Azure, Ollama via custom URL) and custom prompts. | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| Commit Composer | GitKraken | sí | AI splits uncommitted changes into commits, or recomposes a contiguous commit range. Proposed commits can be reordered, squashed or reworded before Create Commits. It can be undone. | [link](https://help.gitkraken.com/gitkraken-desktop/clean-up-agent-commits/) |
| Coding agent sessions | GitKraken |  | Starts Claude Code, Codex, Copilot CLI, Cursor, Gemini or OpenCode in an isolated worktree and branch, with per-repo setup scripts. An Agents view shows live status (running, awaiting approval), WIP counts, ahead/behind, and Allow/Deny permission prompts on each card. | [link](https://help.gitkraken.com/gitkraken-desktop/agents/) |
| Start work / agent session from an issue | GitKraken |  | For an issue with no linked branch, start an agent session from Launchpad or the Left Panel. GitKraken creates a branch and worktree for the issue, lets you review the repo, branch name, base branch and agent, and launches the agent with the issue as context. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| AI commit message generation and amend | GitKraken | sí | A sparkle button in the Commit Panel writes a summary and description from staged changes. It can also regenerate the message of the most recent commit. | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| AI explain commits / explain branch changes | GitKraken | sí | Plain-language summaries of selected commits, with a changelog-style summary for several commits. Explain Branch Changes summarizes the diff from the branch's base to HEAD, from the branch context menu. | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| AI stash message and PR title/description | GitKraken | sí | Generates a stash message from changes, and a PR title and description from branch changes in the Create PR panel. | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| AI Commit Composer (compose / recompose) | GitKraken | sí | Turns uncommitted changes into a proposed series of commits, or rewrites a contiguous range of existing commits with no merges. Commits can be reordered, squashed or edited before Create Commits, and Undo reverses the result. Original authors are kept and co-authors added. Preview. | [link](https://help.gitkraken.com/gitkraken-desktop/clean-up-agent-commits/) |
| AI provider configuration (hosted, BYOK, custom URL) | GitKraken | sí | The default is GitKraken-hosted Gemini models with weekly credits and per-model multipliers. You can instead use your own OpenAI, Azure, Anthropic or Gemini key, or a custom OpenAI-compatible URL such as Ollama or OpenRouter. Admins can set an org-wide key, and custom instructions can be set per feature. | [link](https://help.gitkraken.com/gitkraken-desktop/gkd-gitkraken-ai/) |
| Agent Sessions view (coding agents in worktrees) | GitKraken |  | A Left Panel dashboard of worktree cards showing branch, WIP count, ahead/behind, PR and agent status. New Agent Session creates a branch and worktree, runs setup commands, and launches Claude Code, Codex, Copilot CLI, Cursor CLI, Gemini CLI or OpenCode. Several agents can run in parallel, and cards can be searched, sorted and filtered. | [link](https://help.gitkraken.com/gitkraken-desktop/agents/) |
| Agent live status and permission approvals | GitKraken |  | Status plugins report Running, Thinking, Using tool, Awaiting approval, Needs response or Error. For Claude Code, Codex and Copilot CLI, the card shows the pending permission request with Allow once and Deny, and Claude Code can save an always-allow rule. An eye icon brings an external agent's window to the front. | [link](https://help.gitkraken.com/gitkraken-desktop/agents/) |
| GitKraken MCP server | GitKraken | sí | A local stdio MCP server (npx @gitkraken/gk mcp) that exposes git_status, pull_request_assigned_to_me, pull_request_get_detail, pull_request_create_review, issues_assigned_to_me, issues_add_comment and similar tools to agents such as Claude, Cursor and VS Code. The PR, issue and private-repo tools need Pro. | [link](https://help.gitkraken.com/mcp/mcp-tools-reference) |
| AI commit messages and code review | Fork |  | Generate commit messages and review branch code via AI agents: Claude (2.59/2.60), Codex (2.64), Cursor (2.70); editable default agent prompts in Integration preferences. | [link](https://git-fork.com/releasenotes) |
| AI commit messages and code review | Fork |  | AI commit message generation and branch code review with Claude (2.59/2.60), Codex (2.64), Cursor (2.70); review SHA ranges (2.61); editable default AI prompts (2.64). | [link](https://git-fork.com/releasenotes) |

### blame/file history (7)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| File history/blame finder | GitKraken |  | Cmd+Shift+H searches for any file to open its history and blame. | [link](https://help.gitkraken.com/gitkraken-desktop/keyboard-shortcuts/) |
| Restore file from commit | GitKraken |  | Right-click one or more files in a commit to restore that version to the working directory as a staged change. | [link](https://help.gitkraken.com/gitkraken-desktop/commits/) |
| File blame and file history | GitKraken |  | History and Blame buttons in the diff view. Blame color-codes lines or hunks by author with author and date annotations. A toggle switches between Diff View and File View. | [link](https://help.gitkraken.com/gitkraken-desktop/diff/) |
| File/directory history | Fork |  | Find every commit that changed a file or directory, with timeline; history for a selected piece of code (2.59). | [link](https://git-fork.com/) |
| Blame | Fork |  | Find the last commit that changed each line, with timeline and back/forward navigation through blame revisions. | [link](https://git-fork.com/releasenotes) |
| Blame with timeline | Fork |  | Blame (1.0.61) navigating to commits (1.0.93), timeline (2.10), back/forward (2.11), inverted timeline (2.26), non-modal/separate window (2.27/2.31). | [link](https://git-fork.com/releasenotes) |
| File/directory/fragment history | Fork |  | File history (1.0.30) with renames (1.0.52), directory history (1.0.96), relative to branch (2.8), timeline (2.26), history of a selected code fragment (2.59), hunk history in file tree (2.60), reset file to revision (1.0.38/2.4). | [link](https://git-fork.com/releasenotes) |

### branches (14)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Branch create/checkout/rename/delete | GitKraken |  | Create branch here from any commit, check out by double-clicking a label, rename from the graph, panel or palette. Multi-select branches for bulk delete, and worktree-aware delete removes the worktree and branch together. | [link](https://help.gitkraken.com/gitkraken-desktop/branching-and-merging/) |
| Drag-and-drop branch actions | GitKraken |  | Drag one branch onto another to merge, rebase, interactive rebase, reset, start a pull request, or push to a remote branch. | [link](https://help.gitkraken.com/gitkraken-desktop/branching-and-merging/) |
| Gitflow | GitKraken |  | Initialize Gitflow with custom prefixes, start a feature, release or hotfix, and finish with merges into develop/main plus a tag. Options include delete branch, rebase on develop, and a version tag prefix. Has its own Left Panel section. | [link](https://help.gitkraken.com/gitkraken-desktop/git-flow/) |
| GitFlow with signed finishes | GitKraken |  | Built-in Gitflow. Feature finishes can be signed with SSH or OpenPGP keys, the optional 'rebase on develop' handles empty commits, Undo reverts the rebase, and merge drivers are honored. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| Branch management | Fork |  | Create/delete/rename branches, folders with autocomplete, hide branches/folders/remotes, filters, select stale local branches, invalid-upstream warning, ahead/behind counts on toolbar. | [link](https://git-fork.com/releasenotes) |
| Lean branching | Fork |  | Lean branching model that stashes and reapplies uncommitted changes when syncing/switching (2.16/2.20). | [link](https://git-fork.com/releasenotes) |
| Git-flow | Fork |  | Built-in git-flow start/finish features, releases, hotfixes from sidebar menu, with no-fast-forward option. | [link](https://git-fork.com/releasenotes) |
| Hide / filter branches | Fork |  | Branch filter (1.0.24), filter by multiple branches (1.0.59), filter by active branch Cmd+Shift+A (1.0.82), hide specific branches/folders/remotes (2.6), hide remote branches (1.0.68), hide stashes (1.0.95). | [link](https://git-fork.com/releasenotes) |
| Pinned (starred) branches and tags | Fork |  | Pin branches/tags for quick access (1.0.56), shown in Quick Launch (2.31). | [link](https://git-fork.com/releasenotes) |
| Lean branching / sync | Fork |  | Lean branching model for clean history (2.16), stashing and reapplying uncommitted changes when syncing (2.20). | [link](https://git-fork.com/releasenotes) |
| Fast-forward without checkout | Fork |  | Fast-forward pull without checkout (1.0.72), propose fast-forward on remote branch checkout (1.0.80), fast-forward multiple branches at once (2.20). | [link](https://git-fork.com/releasenotes) |
| Select/delete stale branches | Fork |  | Delete dead remote branches (1.0.83), remove multiple branches/tags at once (1.0.45/2.18) showing upstreams (2.49), 'Select Stale Local Branches' (2.62), invalid upstream warning (2.69). | [link](https://git-fork.com/releasenotes) |
| Git-flow support | Fork |  | Git flow (1.0.21) in sidebar + menu (1.0.60), option to skip merging release into develop (1.0.68), multiline tag/hotfix/release messages (1.0.23). | [link](https://git-fork.com/releasenotes) |
| Branch naming helpers | Fork |  | Branch folders (1.0.20), spaces replaced with hyphens/underscores (1.0.57/2.21), illegal name blocking (1.0.25), folder autocomplete (2.10/2.31), rename local branch with remote (1.0.95), change tracking reference (1.0.65/2.72). | [link](https://git-fork.com/releasenotes) |

### conflicts (11)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| External diff/merge tools | GitKraken |  | Built-in support for Beyond Compare, FileMerge, Kaleidoscope, KDiff, Araxis and P4Merge, and any other tool through gitconfig. | [link](https://help.gitkraken.com/gitkraken-desktop/diff/) |
| Merge conflict tool | GitKraken | sí | Three panes: current on the left, incoming on the right, output below. Pick lines or hunks with checkboxes, navigate conflicts with arrows, search with Cmd+F, and use Take current/Take incoming per file. The editable output editor needs a paid license. | [link](https://help.gitkraken.com/gitkraken-desktop/branching-and-merging/) |
| Conflict Prevention | GitKraken | sí | Warns before a merge about overlapping edits against the target branch or with org members' unmerged commits, showing the files and lines. Base branches to watch use ** and ! patterns. Shows an Up to Date with Merge Target status. | [link](https://help.gitkraken.com/gitkraken-desktop/conflict-prevention/) |
| AI conflict resolution (Auto-resolve with AI) | GitKraken | sí | In the merge tool, proposes a resolution for each conflicted hunk with an explanation and a confidence rating, which you can accept, edit or discard. Custom instructions can be added in preferences. Preview. | [link](https://help.gitkraken.com/gitkraken-desktop/agent-merge-conflicts/) |
| Conflict Prevention | GitKraken | sí | Warns about likely conflicts before merging. It finds overlapping edits in org members' unmerged commits and checks your branch against its target branch, then offers to merge or rebase, share a Cloud Patch, or copy a summary. Monitored base branches are set per repo with ** and ! patterns. Pro or higher. | [link](https://help.gitkraken.com/gitkraken-desktop/conflict-prevention/) |
| Merge tool with line selection and editable output | GitKraken | sí | A three-pane merge tool (current, incoming, output) with per-line checkboxes, arrow-key navigation between conflicts, and Take current or Take incoming for whole files. External merge tools are supported, and editing the output requires a paid plan. | [link](https://help.gitkraken.com/gitkraken-desktop/agent-merge-conflicts/) |
| Built-in merge conflict resolver | Fork |  | Merge-conflict helper and built-in merger; alternative 3-column layout, branch names instead of ours/theirs, navigation hyperlinks, conflict marks on scrollbar; can merge images, LFS files and submodules. | [link](https://git-fork.com/releasenotes) |
| External merge/diff tools | Fork |  | Configure custom external merge and diff tools (e.g. BBDiff, UnityYAMLMerge); shows diff for conflicted files resolved externally (2.58). | [link](https://git-fork.com/releasenotes) |
| Conflict prediction for rebase/cherry-pick/revert/merge | Fork |  | Indicator whether merge applies without conflicts (1.0.40), rebase dialog warns of conflicts (2.55), cherry-pick/revert show if they apply cleanly (2.66). | [link](https://git-fork.com/releasenotes) |
| Merge conflict resolver | Fork |  | Built-in conflict resolver (1.0.66) with manual editing (1.0.73), three-column layout (2.13), branch names instead of ours/theirs (2.13), navigation links (2.18), conflict marks on scrollbar (2.53), handles images/LFS/submodules (2.6). | [link](https://git-fork.com/releasenotes) |
| External diff/merge tool integration | Fork |  | Configure external diff/merge tools: P4Merge, KDiff3 (1.0.62), Beyond Compare (1.0.44), Kaleidoscope, DiffMerge, VSCode (1.0.80), Araxis, BBDiff; custom tools definable (2.0). | [link](https://git-fork.com/releasenotes) |

### custom commands (3)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Custom commands (custom actions) | Fork |  | User-defined shell/bash commands runnable on repo, branch, or changed files (1.0.67 custom actions; 1.0.73 on changed files; 1.0.84 branch custom actions; 2.7 bash commands; 2.46 run under bash and shown in History). | [link](https://git-fork.com/releasenotes) |
| UI custom commands with input dialogs | Fork |  | Custom commands can show a dialog with text fields, branch combo boxes, file selectors (2.29) and checkboxes (2.51); simple dialogs since 1.0.99; new variable syntax in 2.28. | [link](https://git-fork.com/releasenotes) |
| Shared team custom commands and URL commands | Fork |  | Custom commands can be shared with a team via the repo, include URL-type commands (e.g. create PR on custom server) (1.0.99), OS filters (2.29), nesting with '/' (2.27) and reordering (2.24). | [link](https://git-fork.com/releasenotes) |

### history/graph (20)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Commit Graph | GitKraken |  | Interactive graph with one row per commit, newest first. It has columns for branch/tag, graph and message, plus optional Author, Date and SHA columns that can be reordered and resized and are saved per repo. A WIP node shows pending changes. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Ghost branches and commit highlighting | GitKraken |  | Hovering or selecting a commit reveals its nearest branch, and double-clicking checks out that branch's head. Hovering a branch highlights its commits and fades unrelated ones, which can be turned off in Preferences. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Graph commit limit and lazy load | GitKraken |  | The graph loads 2,000 commits by default (minimum 500). Preferences offer Initial Commits, Show All Commits and Lazy Load Commits. | [link](https://help.gitkraken.com/gitkraken-desktop/preferences/) |
| Pin branch and Smart Branch Visibility | GitKraken |  | A branch can be pinned to the left of the graph, with a header button to jump to it. Smart Branch Visibility shows only the checked-out branch, its target and their upstreams. | [link](https://help.gitkraken.com/gitkraken-desktop/branching-and-merging/) |
| Hide and Solo refs | GitKraken |  | Hides branches, tags, remotes or stashes from the graph without changing the repo. Solo mode shows only the chosen branches or a whole remote. Section headers support bulk hide/show. | [link](https://help.gitkraken.com/gitkraken-desktop/hiding-and-soloing/) |
| Author column filter | GitKraken |  | An Author column filter narrows commits by author or team. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Reset soft/mixed/hard and revert | GitKraken |  | Right-click a commit, or drag a branch, to reset soft, mixed or hard. Revert Commit creates an inverse commit. | [link](https://help.gitkraken.com/gitkraken-desktop/commits/) |
| Compare commits, ranges and WIP | GitKraken |  | Shift-click two commits or a consecutive range for a combined diff that can include WIP. Cmd-click or Compare against working directory diffs WIP against any commit or branch. View changes in #N shows a GitHub PR's full diff. | [link](https://help.gitkraken.com/gitkraken-desktop/diff/) |
| Worktree WIP nodes in commit graph | GitKraken |  | The Commit Graph shows one WIP row per worktree with uncommitted changes or an active agent, placed above the commit that worktree is on, with change counts, the agent's status pill and an Open Worktree button. It can be turned off in preferences. | [link](https://help.gitkraken.com/gitkraken-desktop/worktrees/) |
| Combined diff of consecutive commits | GitKraken |  | Selecting consecutive commits shows their combined changes in the right panel, optionally including uncommitted changes. A patch can be created from that selection. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| Commit graph | Fork |  | Commit list with colored graph, compact branch labels matching graph colors, collapsible merge branches, commit description indicator, highlighted message prefixes, double-click label to checkout. | [link](https://fork.dev/blog/posts/collapsible-graph/) |
| Browse file tree at any commit / compare to commit | Fork |  | Browse repository tree at any revision; compare local changes to an arbitrary commit; open commit for review in separate window; commit details popup on Spacebar. | [link](https://git-fork.com/releasenotes) |
| Bisect | Fork |  | Bisect mode to binary-search history, with skip option and good/bad commits colored. | [link](https://git-fork.com/releasenotes) |
| Repository statistics and treemap | Fork |  | Repository statistics with selectable time range, activity treemap (2.52), repository benchmark. | [link](https://git-fork.com/releasenotes) |
| Revert and cherry-pick (incl. merge commits, -x) | Fork |  | Revert (1.0.15) and cherry-pick (1.0.14) commits, including merge commits (1.0.84) and -x option for cherry-pick (2.4). | [link](https://git-fork.com/releasenotes) |
| Git bisect UI | Fork |  | Bisect support (1.0.90) with labels (1.0.73), skip (2.50), good/bad coloring (2.56), clickable refs in status bar (2.64) and auto-focus next commit (2.64, 2.67). | [link](https://git-fork.com/releasenotes) |
| Compare branches/commits | Fork |  | Cmd+click sidebar to compare branches (1.0.64), diff two selected revisions (1.0.37), compare local changes to a commit (2.11), compare stash to local changes (2.12), external diff for a pair of commits (2.34). | [link](https://git-fork.com/releasenotes) |
| .mailmap support | Fork |  | Respect .mailmap for author identities (2.3), including in interactive rebase (2.17). | [link](https://git-fork.com/releasenotes) |
| Graph view modes | Fork |  | Topological order toggle (1.0.46), first-parent view (1.0.89), collapse merges selectively/all (1.0.94) remembered across restarts (2.67), compact branch labels (2.19), branch labels in graph colors (2.53). | [link](https://git-fork.com/releasenotes) |
| Repository statistics and treemap | Fork |  | Repository statistics (1.0.97) by weekday/hour (1.0.99) with time ranges (2.4); Repository Treemap of activity over time (2.52); Repository Benchmark (2.25). | [link](https://git-fork.com/releasenotes) |

### hooks (3)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Git hooks support | GitKraken |  | Runs standard hooks (pre-commit, commit-msg, pre-push and others) with a per-repo hooks path or core.hooksPath. A non-zero exit blocks the action. Hook output appears in the activity log, and a failure notification links to it. | [link](https://help.gitkraken.com/gitkraken-desktop/githooks/) |
| Custom commands | Fork |  | User-defined commands (bash/git) with UI controls (text fields, branch combos, file pickers, checkboxes), variables, shared per-OS definitions, runnable from Quick Launch. | [link](https://fork.dev/blog/posts/quick-launch/) |
| Pre-commit hook UI | Fork |  | Skip hook option when pre-commit fails (1.0.57), interactive hook output (1.0.69), hook skipping (1.0.74), hook runtime shown (1.0.81). | [link](https://git-fork.com/releasenotes) |

### lfs (3)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Git LFS | GitKraken |  | Initialize LFS, track patterns from the UI or by right-clicking a file (.gitattributes), LFS badges in the commit panel, pointer metadata in diffs, a toolbar menu for pull and prune, and auto pull after clone. | [link](https://help.gitkraken.com/gitkraken-desktop/git-lfs/) |
| Git LFS | Fork |  | LFS support with locks dialog (lock/unlock multiple, filter), status dialog, total push progress, warning for large untracked files. | [link](https://git-fork.com/releasenotes) |
| Git LFS tooling | Fork |  | LFS (1.0.52), lock/unlock (1.0.90), locks dialog with filter and bulk unlock (2.14/2.34), LFS prune (1.0.85), status dialog (2.37), progress on push/pull/checkout, warning for large files not in LFS (2.0). | [link](https://git-fork.com/releasenotes) |

### merge/rebase (16)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Squash commits | GitKraken |  | Select consecutive linear commits and choose Squash N commits, then edit the combined message. The original commits must not be merges. | [link](https://help.gitkraken.com/gitkraken-desktop/squash/) |
| Merge and rebase options | GitKraken |  | Merge via drag or menu, with optional squash merge behavior in Preferences. Rebase a branch, rebase N selected commits onto a branch, or rebase onto a specific commit. | [link](https://help.gitkraken.com/gitkraken-desktop/branching-and-merging/) |
| Interactive rebase | GitKraken |  | Visual pick, reword, squash and drop, with P/S/R/D keys, drag or Move up/down reordering, and Reset/Cancel. Starts from a branch drag, the left panel or a parent commit. Merge commits are not supported. The free tier allows it on public repos only. | [link](https://help.gitkraken.com/gitkraken-desktop/interactive-rebase/) |
| Cherry-pick (single and multi) | GitKraken |  | Cherry-pick a commit or a branch HEAD. Selecting several commits opens an interactive cherry-pick tool to reorder by drag and squash, reword or drop each commit. | [link](https://help.gitkraken.com/gitkraken-desktop/cherrypick/) |
| Interactive rebase editor | GitKraken |  | Right-click the commit below a range to set Pick, Reword, Squash or Drop for each commit, reorder by dragging, then Start Rebase, Reset or Cancel. Available on all plans. | [link](https://help.gitkraken.com/gitkraken-desktop/clean-up-agent-commits/) |
| Interactive rebase (visual) | Fork |  | Visually edit, reorder, squash, fixup, reword and drop commits in an interactive rebase editor, with quick actions and avatars. Supports --update-refs (2.61/2.63). | [link](https://git-fork.com/) |
| Drag-and-drop reorder/squash in active branch | Fork |  | Reorder and squash commits of the active branch directly in the commit list by drag and drop (2.55). | [link](https://git-fork.com/releasenotes) |
| Rebase/cherry-pick conflict prediction | Fork |  | Rebase dialog warns when a rebase will cause conflicts (2.55); indicator shows whether cherry-pick or revert can be done without conflicts (2.66). | [link](https://git-fork.com/releasenotes) |
| Merge options (squash, no-commit, no-ff) | Fork |  | Merge dialog offers squash and no-commit options (2.4); drag-and-drop merge/rebase of branches in the sidebar. | [link](https://git-fork.com/releasenotes) |
| Cherry-pick and revert | Fork |  | Cherry-pick (with -x option) and revert commits from the commit list. | [link](https://git-fork.com/releasenotes) |
| Interactive rebase dialog | Fork |  | Visual interactive rebase (1.0.46) with keyboard shortcuts (1.0.64), quick actions (1.0.78), multiselection (1.0.91), rebase on root (1.0.98), amend during rebase (1.0.72), draft messages kept (1.0.48), avatars (2.61), backup branches (1.0.79). | [link](https://git-fork.com/releasenotes) |
| Drag-and-drop reorder/squash commits | Fork |  | Reorder and squash commits on the active branch directly by drag and drop in the commit list (2.55). | [link](https://git-fork.com/releasenotes) |
| Quick squash/drop/cherry-pick of multiple commits | Fork |  | Select multiple commits and squash, drop or cherry-pick them in one action (1.0.83); 'Edit' rebase action from commit menu (1.0.95). | [link](https://git-fork.com/releasenotes) |
| --update-refs in rebase | Fork |  | Rebase dialog (2.61) and interactive rebase (2.63) support --update-refs to move stacked branches along. | [link](https://git-fork.com/releasenotes) |
| Drag-and-drop merge/rebase | Fork |  | Merge or rebase by dragging branches in the sidebar (1.0.58), including onto remote branches (1.0.86). | [link](https://git-fork.com/releasenotes) |
| Merge options (squash, no-commit, no-ff) | Fork |  | Squash on merge (1.0.85), squash and no-commit merge options (2.4), merge tags (2.4), no-ff for git-flow finish (2.4), keep local changes on merge abort (2.29). | [link](https://git-fork.com/releasenotes) |

### patches (2)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Create patch / save as patch | Fork |  | Create patches from commits (1.0.67), save working directory changes as patch (1.0.70), 'Copy as patch' in diff context menu (2.29), 'Save as Patch' for stashes (2.69). | [link](https://git-fork.com/releasenotes) |
| Apply patch | Fork |  | Apply patch files (1.0.54), by drag and drop (1.0.81), with confirmation dialog (2.42), without creating commits (2.49), and from clipboard via Cmd+V (2.64). | [link](https://git-fork.com/releasenotes) |

### pr/hosting integration (26)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Launchpad | GitKraken | sí | Unified PRs, Issues and WIPs (repos with uncommitted changes) across providers, with personal or team view, saved views, pin, and snooze. PR actions include checkout, checkout in a new worktree, and open in browser. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Pull requests | GitKraken |  | Create a PR or MR for GitHub, GitLab, Bitbucket or Azure by dragging a branch, with a template, reviewers, assignees, labels, draft, and a conflict warning. On GitHub, a PR view edits metadata, shows build status, comments, applies code suggestions, merges (merge/squash/rebase), and supports stacked PRs. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| PR filters and status pills | GitKraken |  | My or All Pull Requests plus custom filter syntax, with PR icons for CI and review status. A merged-PR pill appears in the toolbar and worktree cards. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| Issue tracker integration | GitKraken |  | View issues with a hover preview, create, edit and filter them (GitHub, GitLab, Jira, Trello, Azure), and Create a Branch for This Issue with the name prefilled. | [link](https://help.gitkraken.com/gitkraken-desktop/github-issues/) |
| Hosting integrations | GitKraken |  | Browser-based connect to GitHub, GitLab, Bitbucket and Azure DevOps, with multiple accounts per provider and accounts chosen per profile. Self-hosted GitHub Enterprise, GitLab Self-Managed and Bitbucket Data Center require a paid plan. | [link](https://help.gitkraken.com/gitkraken-desktop/integrations/) |
| Deep links | GitKraken |  | Copy a link to a repo, commit, branch or tag. Opening it launches the app at that item, or offers to clone the repo if it is missing. | [link](https://help.gitkraken.com/gitkraken-desktop/linking/) |
| Cloud Patches | GitKraken | sí | Share staged changes or a commit as a link with notes and access control, without a PR. Others can apply it onto a chosen branch. | [link](https://www.gitkraken.com/features/cloud-patches) |
| Team View | GitKraken | sí | Shows teammates' checked-out branches and uncommitted files, with an overlap warning icon and active or away status. Sharing can be turned off. | [link](https://help.gitkraken.com/gitkraken-desktop/team-view/) |
| Launchpad (unified PRs / Issues / WIPs) | GitKraken | sí | One view of open PRs, issues and WIPs (repos with uncommitted changes) for a workspace or for all connected services. Tabs are PRs, Issues, WIPs, All and Snoozed. PR columns show last updated, status (Open, Draft, At Risk, review and build state), authors, repo and branch, and actions. Formerly called Focus View. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Launchpad filters, saved views, pin and snooze | GitKraken | sí | Filter by workspace, issue source, project, labels, fix versions, creator, assignee, mentions, sprint or milestone, and save combinations as named views. Pin PRs or issues to the top. Snooze PRs for 1 hour, 4 hours or until tomorrow (paid). The status bar summarizes PRs by status and opens Launchpad. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Launchpad PR actions (checkout to worktree) | GitKraken | sí | From a PR row: open in the browser, view the repo, open code suggestions, review on gitkraken.dev, check out the branch or check it out in a new worktree, or close the PR. GitHub.com workspaces also get a PR details panel. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Team Launchpad (Team View in Launchpad) | GitKraken | sí | Launchpad mode that shows items involving other people across the workspace, filterable by team member or external collaborator. Requires the Advanced plan or higher. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Issue tracker integrations in Launchpad | GitKraken | sí | Active issues from Jira (Cloud and Data Center), GitHub Issues, GitLab Issues, Azure DevOps and Trello, with a provider switcher in the Issues dropdown. | [link](https://help.gitkraken.com/gitkraken-desktop/gitkraken-launchpad/) |
| Create PR panel (templates, draft, reviewers, labels) | GitKraken |  | Open it by dragging a branch onto another, right-clicking a target branch, or using + in the PULL REQUESTS section. It supports PR templates from the remote (GitHub, GitLab, Azure DevOps), Submit as draft (GitHub), reviewers, assignees, labels, and a warning when the branches conflict. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| Stacked pull requests | GitKraken |  | On GitHub.com, a new PR can target a branch that already has an open PR, either starting a stack or adding to one. Stack position appears in the PR view, Commit Panel, graph and Left Panel, with statuses Ready, Not ready, Draft, Merged, Closed and Blocked downstack. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| In-app PR view and merge | GitKraken |  | The GitHub PR view lets you edit title, description, reviewers, assignees, milestones and labels, see build status, and merge with a merge commit, squash, or rebase. 'View changes in #N' shows the full PR diff in the graph, and you can right-click a PR to see its diff. PR lists show CI and review icons and a merged-PR pill. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| PR filter syntax | GitKraken |  | Built-in My Pull Requests and All Pull Requests filters, plus custom filters written in a documented query syntax. | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests-filter-syntax/) |
| Code Review on gitkraken.dev / Code Suggest | GitKraken | sí | 'Review on GitKraken.dev' opens a web review with a diff viewer, AI overviews, chat, and approve or comment. Code Suggest proposes edits on any file in the project, not only the diff, and recipients apply or reject them from the Commit Panel (GitHub). | [link](https://help.gitkraken.com/gitkraken-desktop/pull-requests/) |
| Cloud Patches | GitKraken | sí | Share staged changes or a commit as a stored Git patch link, without pushing a branch. Access can be anyone with the link, org members, or selected collaborators. Recipients apply it to a chosen target branch, and storage can be self-hosted on S3. Experimental, Pro or higher. | [link](https://help.gitkraken.com/gitkraken-desktop/experimental-features/) |
| GitKraken Insights (DORA and PR metrics) | GitKraken | sí | Dashboards on gitkraken.dev for Deploy Frequency, Change Lead Time, MTTR and Defect Rate, plus PR cycle time (first commit to merge), open time and pickup time, and PR merge trends per workspace. Release tracking rules must be set first. Business tier. | [link](https://help.gitkraken.com/gk-insights/gk-insights-dora-metrics/) |
| Hosting integrations and PRs | Fork |  | Accounts for GitHub, GitHub Enterprise, GitLab (Server), Bitbucket (Server), Gitea, Azure DevOps with OAuth/multiple accounts; create pull requests; open commit in web browser. | [link](https://fork.dev/blog/posts/forkwin-1.48/) |
| GitHub notifications | Fork |  | Non-intrusive GitHub notifications with unread marking. | [link](https://git-fork.com/) |
| Issue tracker linking | Fork |  | Configure bugtracker rules (Jira, Redmine) per repo so references become links. | [link](https://git-fork.com/releasenotes) |
| Issue tracker linking | Fork |  | Per-repo issue tracker rules (Jira, Redmine, etc.) linking references in commit messages (1.0.75); GitHub issue references highlighted. | [link](https://git-fork.com/releasenotes) |
| Pull requests and hosting integrations | Fork |  | GitHub PRs (1.0.40, reworked 1.0.90), PR templates (1.0.41), GitLab, Bitbucket (1.0.70), Gitea (2.15), Enterprise/server variants (2.6), multiple accounts per service (2.5), open commit in browser (2.30). | [link](https://git-fork.com/releasenotes) |
| GitHub notifications | Fork |  | GitHub notifications in the menu bar (1.0.47), unread markers (2.7) and commit comment notifications (2.8). | [link](https://git-fork.com/releasenotes) |

### remotes (8)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Push/Pull/Fetch | GitKraken |  | Auto-fetch every 1 to 60 minutes (default 1), auto-prune, and a default pull mode (ff-if-possible, ff-only, rebase). Set upstream, a prompt to create the remote branch on push, and force push when fast-forward fails (force-with-lease in composer flows). | [link](https://help.gitkraken.com/gitkraken-desktop/pushing-and-pulling/) |
| Remote management and fork | GitKraken |  | Add a remote by URL or pick one from GitHub/GitLab/Bitbucket. Fork and Add Remote creates a GitHub fork and links it, and an existing fork is detected. | [link](https://help.gitkraken.com/gitkraken-desktop/fork/) |
| Basic remote operations | Fork |  | Fetch, pull, push (multiple branches, edit remote branch name, filterable branch dropdowns), test connection for remotes, auto-fetch kept out of activity log. | [link](https://git-fork.com/) |
| Automatic background fetch | Fork |  | Periodic background fetch (1.0.67), skipped while another fetch runs (2.27), 10-minute interval (2.36), output separated in Activity Manager (2.48). | [link](https://git-fork.com/releasenotes) |
| Push options | Fork |  | Force push (1.0.17) using --force-with-lease (1.0.58) with warning icon (2.48), push to any remote branch (1.0.73), editable remote branch name (2.1), push multiple branches (1.0.86), push single tag, push in Create Tag dialog (2.19), auto-push after commit (1.0.34), Option+commit pushes (1.0.50). | [link](https://git-fork.com/releasenotes) |
| Quick fetch/pull without dialogs | Fork |  | Hold Option to fetch/pull/push without dialogs (1.0.33/1.0.85), pull with rebase (1.0.34), fetch --all (1.0.62), prune on fetch (1.0.33), fetch all tags (1.0.54). | [link](https://git-fork.com/releasenotes) |
| Ahead/behind counters | Fork |  | Behind/ahead counts (1.0.31), upstream status in sidebar (1.0.90), commits to push/pull highlighted (1.0.73), ahead/behind counts on pull/push toolbar buttons (2.62). | [link](https://git-fork.com/releasenotes) |
| SSH key management | Fork |  | SSH key manager (1.0.55), SSH setup helper for GitHub/GitLab (1.0.63), SSH config dialog (2.4), ED25519 key generation (2.30), unknown host confirmation (1.0.27), test connection in remote/clone dialogs (1.0.88). | [link](https://git-fork.com/releasenotes) |

### search (4)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Command Palette | GitKraken |  | Cmd/Ctrl+P launcher that filters live and depends on context. It covers checkout, create/rename branch, push/pull/fetch, stash create/apply/pop, Search Commits, open/view/edit/create/delete file, Blame/History of a file, open repo, switch profile, apply/create patch, toggle theme, LFS/GPG/Gitflow settings, logs, and undo/redo. | [link](https://help.gitkraken.com/gitkraken-desktop/command-palette/) |
| Commit search | GitKraken |  | A search bar (Cmd+F) finds commits by message, SHA or author and highlights matches live in the graph. | [link](https://help.gitkraken.com/gitkraken-desktop/search/) |
| Commit search | Fork |  | Search commits by message, author, diff content and file path, with recent queries. | [link](https://git-fork.com/releasenotes) |
| Commit search | Fork |  | Search commits (1.0.17/1.0.98) by message, file path and diff content (1.0.92), recent queries (2.9), search highlights in branch labels (2.50), filter in file lists (2.9). | [link](https://git-fork.com/releasenotes) |

### settings/profiles (11)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Commit templates | GitKraken |  | Loads commit.template from the repo or global config. It can be created or edited in Preferences > Commit, with auto-apply and removal of # lines, and is saved to .git/gkcommittemplate.txt. | [link](https://help.gitkraken.com/gitkraken-desktop/commits/) |
| Profiles | GitKraken | sí | Separate profiles, each with its own author name and email, integrations, UI and general preferences, avatar and open tabs. The identity can optionally sync to global gitconfig. Multiple profiles require a paid plan. | [link](https://help.gitkraken.com/gitkraken-desktop/profiles/) |
| External tools preferences | GitKraken |  | Configure an external editor (VS Code, IntelliJ, Sublime, custom), an external terminal with arguments, merge and diff tools, the Git executable (bundled or system), and default branch name. | [link](https://help.gitkraken.com/gitkraken-desktop/preferences/) |
| Private repos paywall | GitKraken | sí | The free tier covers local and public repos only. Private repos, plus interactive rebase, LFS, worktrees and PR creation on private repos, need Pro. | [link](https://www.gitkraken.com/pricing) |
| Per-repo worktree setup commands | GitKraken |  | Commands set per repository, one per line (for example npm install), run in order in each new worktree before the agent starts. Custom CLI arguments can be passed to agents. | [link](https://help.gitkraken.com/gitkraken-desktop/agents/) |
| Profiles and synced integrations | GitKraken |  | Multiple profiles, each with its own settings and integrations. Signing in through gitkraken.dev in the browser syncs integrations across devices and connects linked providers automatically. | [link](https://help.gitkraken.com/gitkraken-desktop/profiles/) |
| Git executable selection | GitKraken |  | Git operations increasingly run through a Git executable. A custom Git path can be set in Preferences > General > Git Executable, and the app bundles Git 2.56.1. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| SSH key management | Fork |  | SSH key manager, ED25519 key generation and SSH configuration dialog. | [link](https://git-fork.com/releasenotes) |
| .gitignore management | Fork |  | Add files/dirs/patterns to .gitignore and choose from .gitignore templates. | [link](https://git-fork.com/releasenotes) |
| Open-in integrations | Fork |  | Open repo in terminals/editors (Kitty, Ghostty, Xcode, BBEdit, Nova, Zed, Unity, Antigravity), reveal line in editor; .mailmap support; independent light/dark theme. | [link](https://git-fork.com/releasenotes) |
| Large file / performance safeguards | Fork |  | Large untracked files not diffed by default (2.38), faster diffs for minified files (1.0.71), bundled Git or custom Git instance selection (1.0.49/1.0.52), stable/develop update channels (1.0.93). | [link](https://git-fork.com/releasenotes) |

### signing (4)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Commit signing GPG/SSH | GitKraken |  | Choose or generate a GPG key, or use SSH signing with an allowed_signers file. Can sign tags by default. A verified badge with signature status (GOODSIG, EXPSIG, BADSIG) appears beside the SHA. | [link](https://help.gitkraken.com/gitkraken-desktop/commit-signing-with-gpg/) |
| GPG signing | Fork |  | Sign commits and tags with GPG. | [link](https://git-fork.com/releasenotes) |
| Sign-off option | Fork |  | --signoff support for commits (1.0.61). | [link](https://git-fork.com/releasenotes) |
| GPG signing of commits and tags | Fork |  | GPG commit signing (1.0.58), signed tags (1.0.82), brew gpg support (1.0.85). | [link](https://git-fork.com/releasenotes) |

### staging (13)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| File, hunk and line staging | GitKraken |  | Stage or unstage a file or all changes, stage or unstage individual hunks, and stage or unstage selected lines via right-click in the diff, which gives partial file staging. | [link](https://help.gitkraken.com/gitkraken-desktop/staging/) |
| Discard by file, hunk or line | GitKraken |  | Discard all changes (trash on the WIP node), selected files, a single hunk or selected lines from the diff. | [link](https://help.gitkraken.com/gitkraken-desktop/staging/) |
| Ignore from UI | GitKraken |  | Adds a rule to the root .gitignore by file name, extension or directory, with an option to ignore and stop tracking (remove from the index). Nested .gitignore files are not used. | [link](https://help.gitkraken.com/gitkraken-desktop/staging/) |
| View all files and create/delete files | GitKraken |  | View all files lists every repo file, with a filter bar. Files and folders can be created or deleted from the Commit Panel or the Command Palette. | [link](https://help.gitkraken.com/gitkraken-desktop/adding-and-removing/) |
| Commit panel options | GitKraken |  | Commit with a summary and description, with Push after committing, Amend previous commit or Update Message only, Skip Git hooks, and Co-authored-by trailers. | [link](https://help.gitkraken.com/gitkraken-desktop/commits/) |
| Patches (create/apply) | GitKraken |  | Create patch files from commits, file changes or multi-selections, and apply them via the Command Palette. Binary files are not supported. | [link](https://help.gitkraken.com/gitkraken-desktop/diff/) |
| Line/hunk/subchunk staging | Fork |  | Stage or unstage changes line by line, chunk or subchunk (also in Entire File mode); file list filter and combined-list layout. | [link](https://git-fork.com/) |
| Commit composer extras | Fork |  | Access recent commit messages, commit templates, spell checking, amend, and 'Skip hook' option when pre-commit hook fails with interactive hook output. | [link](https://git-fork.com/releasenotes) |
| .gitignore editing and templates | Fork |  | Add files/folders/patterns to .gitignore from context menu (1.0.39), auto-untrack newly ignored files (1.0.94), escaping '#' (2.42), .gitignore template picker (2.65). | [link](https://git-fork.com/releasenotes) |
| Commit templates | Fork |  | Support for git commit message templates (1.0.64). | [link](https://git-fork.com/releasenotes) |
| Commit message helpers | Fork |  | Subject character counter (1.0.20), configurable subject limit (1.0.89), spell check (1.0.22), autocomplete (1.0.23), recent messages (1.0.12), wrap paragraph at ruler (1.0.50), monospace/page guide (1.0.24). | [link](https://git-fork.com/releasenotes) |
| Amend last commit | Fork |  | Amend last commit (GitClient 1.0.1), amend mode shows changes from latest commit (1.0.44), more intuitive rebase-amend (1.0.92). | [link](https://git-fork.com/releasenotes) |
| Partial (line/chunk) staging | Fork |  | Stage/unstage/discard lines and chunks (GitClient 1.0.1), more precise chunk staging (2.20), subchunk staging in entire file mode (2.19), drag-and-drop staging (1.0.31). | [link](https://git-fork.com/releasenotes) |

### stash (5)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Stash management | GitKraken |  | Stash, apply, pop (toolbar one-click on latest), delete, and edit stash message. Partial stash of selected files, applying a single file from a stash, and hiding or showing stashes in the graph. Changes inside submodules cannot be stashed. | [link](https://help.gitkraken.com/gitkraken-desktop/stashing/) |
| Stashes | Fork |  | Create, apply, rename stashes, partial stash of files, stashes in sidebar and commit list, 'Save as Patch' from stash. | [link](https://git-fork.com/releasenotes) |
| Patches | Fork |  | Apply patch files or from clipboard (Cmd+V), 'Copy as patch' in diff context menu. | [link](https://git-fork.com/releasenotes) |
| Stash management | Fork |  | Stashes (1.0.16), rename (2.3), partial stash of selected files (1.0.92), snapshot stashes (1.0.99), delete multiple (1.0.71), dedicated sidebar section (2.22), toolbar dropdown (1.0.58). | [link](https://git-fork.com/releasenotes) |
| Stash-and-reapply on pull/checkout/rebase | Fork |  | Auto-stash and reapply local changes on pull (1.0.72), rebase (1.0.83), track remote branch (2.18), checkout/create branch options (2.47). | [link](https://git-fork.com/releasenotes) |

### submodules/worktrees (8)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Worktree WIP rows in graph | GitKraken |  | Every other worktree with uncommitted changes or an active agent session gets its own WIP row in the graph, labeled with its branch or SHA. These rows can be hidden. | [link](https://help.gitkraken.com/gitkraken-desktop/worktrees/) |
| Worktrees | GitKraken |  | Create a worktree from a branch, open it in the current or a new tab, lock it, remove it, or remove it and delete the branch locally and remotely. Shows folder names and merged-PR pills. | [link](https://help.gitkraken.com/gitkraken-desktop/worktrees/) |
| Submodules | GitKraken |  | Add a submodule (URL and path), init on clone, update to the recorded commit, change the tracked pointer, and auto-update after Git actions. Shows out-of-sync or uninitialized status with suggested fixes and warns about orphaned submodule commits. | [link](https://help.gitkraken.com/gitkraken-desktop/submodules/) |
| Worktrees management | GitKraken |  | Create a worktree from a branch's context menu; it inherits the source repo's hidden and soloed refs, remotes and collapsed folders. Open, open in a new tab (grouped with its repo), lock or unlock, remove, or remove and delete the branch locally or also remotely. Shows the folder name when it differs from the branch. | [link](https://help.gitkraken.com/gitkraken-desktop/worktrees/) |
| Submodules | Fork |  | Manage submodules, auto-update on checkout, commit list in submodule diff, unpushed-submodule warning on push, custom commands for submodules. | [link](https://git-fork.com/releasenotes) |
| Worktrees | Fork |  | Show, create and delete worktrees, checkout remote branch as worktree, remove worktree on branch delete, worktree icons, settings shared across worktrees. | [link](https://git-fork.com/releasenotes) |
| Worktrees management | Fork |  | Show worktrees in sidebar (2.31), nested (2.32), create/delete (2.41), Create Worktree dialog (2.63), checkout remote branch as worktree (2.68), remove matching worktree when deleting branch (2.63), shared settings across worktrees (2.71). | [link](https://git-fork.com/releasenotes) |
| Submodule support | Fork |  | Submodules (1.0.19), nested submodules and uncommitted indicators (1.0.88), update multiple (2.13), update on checkout/cherry-pick (2.19/2.25), unpushed submodule warning on push (2.35), commits listed in submodule diff (2.38). | [link](https://git-fork.com/releasenotes) |

### tags (3)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Tags | GitKraken |  | Create a standard or annotated tag from a commit, annotate an existing tag (message on hover), push a tag, delete it locally or remotely, and create a branch from a tag. | [link](https://help.gitkraken.com/gitkraken-desktop/tags/) |
| Tags | Fork |  | Create/delete tags (Shift+Cmd+G), push option in create tag dialog, annotated tag details, GPG-signed tags. | [link](https://git-fork.com/releasenotes) |
| Tags management | Fork |  | Create/remove tags (1.0.10), annotated by default (1.0.84), annotated tag details (2.0), push single tag (1.0.41), checkout tag on double-click (1.0.65), toggle tags in commit list (1.0.70). | [link](https://git-fork.com/releasenotes) |

### ui/ux (26)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Left Panel with filter | GitKraken |  | Collapsible and resizable sections: Local, Remote, Pull Requests, Issues, Teams, Tags, Stashes and Submodules, plus a List/Agents toggle. The filter box matches partial names, and a remote/ or remote: prefix filters by remote. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Toolbar quick actions | GitKraken |  | Undo/Redo, Pull (dropdown: fetch all, fast-forward if possible, fast-forward only, rebase), Push, Branch, Stash, Pop Stash, plus an LFS menu when LFS is enabled. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Status bar with zoom | GitKraken |  | Shows a Launchpad PR summary and the current plan, with a zoom selector from 80% to 300%. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Keyboard shortcuts | GitKraken |  | S/U stage or unstage the current file, Cmd+Shift+S/U stage or unstage all, Cmd+Enter commits, Cmd+Shift+Enter stages all and commits, Cmd+Shift+M focuses the message, Cmd+B new branch, Cmd+L fetch all, Cmd+J/K toggle panels, Cmd+D opens the diff/merge tool. | [link](https://help.gitkraken.com/gitkraken-desktop/keyboard-shortcuts/) |
| Diff viewer modes | GitKraken |  | Hunk, Inline and Split views with word diff, syntax highlighting, a mini-map, change navigation arrows, word wrap, Revert Hunk, and Edit in Working Directory. | [link](https://help.gitkraken.com/gitkraken-desktop/diff/) |
| In-app file editor | GitKraken |  | Edit files in-app (Cmd+S to save) with an unsaved indicator, Save and stage, encoding selection or Guess Encoding, and Markdown preview. Editor preferences cover font, tab size, EOL, line numbers and wrap. | [link](https://help.gitkraken.com/gitkraken-desktop/editing-files/) |
| Integrated terminal | GitKraken |  | Terminal per repo or worktree with multiple tabs, Git command and flag autocomplete, drag a file to insert its path, font and cursor settings, and Kill All. Each worktree keeps its own tabs. | [link](https://help.gitkraken.com/gitkraken-desktop/terminal/) |
| Activity logs | GitKraken |  | Live log with Application and Repository tabs, each entry showing a timestamp, the action and its duration in ms. Extended logging adds auto-fetch activity. | [link](https://help.gitkraken.com/gitkraken-desktop/activity-logs/) |
| Themes and UI customization | GitKraken |  | Built-in light and dark themes that can follow the OS, initials or avatars, date locale and format, graph metadata toggles, and notification location. | [link](https://help.gitkraken.com/gitkraken-desktop/themes/) |
| Team View | GitKraken | sí | Shows each teammate's checked-out branch and their files with uncommitted changes, colored by added and removed lines. An orange icon marks files where you and a teammate both have local changes. Includes Active/Away status, and you can opt out of sharing WIP. Advanced plan or higher. | [link](https://help.gitkraken.com/gitkraken-desktop/team-view/) |
| Multiple terminal tabs per repo/worktree | GitKraken |  | An embedded terminal with independent sessions per worktree and several tabs per repo. Tabs can be reordered, switched with shortcuts, and accept dragged files or text. The panel can be minimized and sessions killed. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| Worktree tab grouping and Open in IDE | GitKraken |  | Tabs for a repo's worktrees are grouped together, which can be turned off. The Command Palette lists 'Open in…' for every detected IDE, and a repository path can be passed on the command line. | [link](https://help.gitkraken.com/gitkraken-desktop/current/) |
| Advanced diff viewer | Fork |  | Inline and side-by-side diffs (also in Local Changes), context-size dropdown, next/previous change navigation (Cmd+Up/Down), inline search, optional -/+ marks for color blindness, syntax highlighting. | [link](https://git-fork.com/releasenotes) |
| Image diff (swipe, onion skin, pixel diff) | Fork |  | Compare image formats (PNG, SVG, TGA, WebP, HEIC, PDF preview) with side-by-side, swipe, onion skin and exact pixel diff modes, including LFS images. | [link](https://git-fork.com/releasenotes) |
| Quick Launch command palette | Fork |  | Cmd+P palette with fuzzy search for checkout, file history, create worktree, custom commands and file paths. | [link](https://fork.dev/blog/posts/quick-launch/) |
| Tabs | Fork |  | Repository tabs with vertical tabs option, rename, colors/Finder tags, uncommitted-change badges, restore closed tab, worktree parent name in header. | [link](https://git-fork.com/releasenotes) |
| Activity Manager | Fork |  | Shows running/finished git commands and their output; optional verbose git output. | [link](https://git-fork.com/releasenotes) |
| Quick Launch command palette | Fork |  | Cmd+P fuzzy command palette (1.0.84, fuzzy in 1.0.85) to run commands, open repos, file history by filename, pinned branches (2.31), workspaces (2.27), create worktree (2.63), and fuzzy file paths (2.57). | [link](https://git-fork.com/releasenotes) |
| Avatars in commit list | Fork |  | Gravatar support (1.0.9), generated avatars (1.0.4), avatars in commit list (1.0.81), GitHub as avatar service (1.0.99), anonymous GitHub emails (2.1). | [link](https://git-fork.com/releasenotes) |
| Extensive keyboard shortcuts | Fork |  | Shortcuts like Cmd+B quick checkout, Cmd+0 reveal HEAD, Cmd+Shift+L pull, Shift+Cmd+G create tag, Space for commit details popup, Cmd+Up/Down chunk navigation, Shift+Cmd+T reopen tab (1.0.20 - 2.67). | [link](https://git-fork.com/releasenotes) |
| Activity Manager (git command log) | Fork |  | Panel listing running and past git operations with output and the exact git commands (1.0.67, 1.0.83, 1.0.88, 2.18); verbose Git output preference (2.62); cancelable long operations (1.0.67/1.0.69). | [link](https://git-fork.com/releasenotes) |
| Image diff modes | Fork |  | Image rendering and diffs (1.0.26), swipe and onion-skin modes (2.12, LFS 2.27), exact pixel diff (2.42, 16-bit RGBA 2.68), HEIC/WebP/SVG/TGA/PDF previews. | [link](https://git-fork.com/releasenotes) |
| Diff view options | Fork |  | Side-by-side diffs (1.0.50/1.0.88/2.21), ignore whitespace (1.0.65), context-size dropdown (2.32), show hidden characters (1.0.77), -+ marks for color-blind users (2.10), file mode changes (2.8), next/previous change buttons (2.33). | [link](https://git-fork.com/releasenotes) |
| Open In editors/terminals | Fork |  | Open repo/file in external editors and terminals (VSCode, Xcode, Zed, Nova, iTerm2, Warp, Ghostty, Kitty) and 'reveal line in editor' from diff (2.2, 2.44, 2.48). | [link](https://git-fork.com/releasenotes) |
| Fork CLI | Fork |  | Command line tool to open repos ('fork path/to/repo', 1.0.67), 'fork log -- path' file history (1.0.54), -C option (1.0.53). | [link](https://git-fork.com/releasenotes) |
| Tabs with change badges and customization | Fork |  | Multi-tab UI (1.0.13), uncommitted changes indicator (1.0.74) and badges (2.45), tab rename/color/Open in Terminal (2.68), restore closed tabs (2.67), vertical tabs (2.70). | [link](https://git-fork.com/releasenotes) |

### undo (6)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Undo/Redo Git actions | GitKraken |  | Cmd+Z/Cmd+Shift+Z undoes the last supported action: checkout, commit, discard, delete branch, remove remote, reset, interactive rebase, multi cherry-pick, drop/reword, and AI compose. It is not available during a merge or rebase or after a push. | [link](https://help.gitkraken.com/gitkraken-desktop/undo-and-redo/) |
| Review and undo agent changes | GitKraken |  | Shift-click a range to see combined diffs, compare the working directory to another branch, and use Hunk or Split diffs, Blame and History. Undo paths: discard or revert hunks, soft, mixed or hard reset, revert pushed commits, restore a file from an earlier commit, or remove the worktree and branch. | [link](https://help.gitkraken.com/gitkraken-desktop/review-and-undo-agent-changes/) |
| Reflog (lost commits) | Fork |  | Show lost commits from reflog in the commit list, toggled with Cmd+Shift+. to recover them. | [link](https://git-fork.com/releasenotes) |
| Reflog / lost commits view | Fork |  | Show lost (unreachable) commits from the reflog in the commit list (1.0.69); Cmd+Shift+. toggles reflog visibility (2.61). | [link](https://git-fork.com/releasenotes) |
| Remove index.lock helper | Fork |  | Option to remove stale index.lock when the repository is locked (1.0.79). | [link](https://git-fork.com/releasenotes) |
| Reset branch / checkout revision | Fork |  | 'Reset Current Branch to Here' (1.0.10), checkout specific revision (1.0.12), reset HEAD in detached HEAD (2.4), warning when committing in detached HEAD (1.0.73). | [link](https://git-fork.com/releasenotes) |

### workspaces/multi-repo (13)

| Feature | Producto | Pago | Descripción | Fuente |
|---|---|---|---|---|
| Repo tabs | GitKraken |  | Multiple repos open in tabs (Cmd+1..9, Cmd+T, Cmd+W) that can be reordered by drag. Worktree tabs are grouped with their repo, tabs can have aliases, and Remember tabs restores them. | [link](https://help.gitkraken.com/gitkraken-desktop/interface/) |
| Open/clone/init repos | GitKraken |  | Clone by URL or from integrations. Shallow clone by depth, date or branch, and sparse checkout with a toolbar editor. Init with .gitignore template, license and README, or init directly on GitHub or Bitbucket. Open from the CLI with the gitkraken command. | [link](https://help.gitkraken.com/gitkraken-desktop/open-clone-init/) |
| Repository Management and favorites | GitKraken |  | Repo Management tab grouping open repos, workspaces and favorites, with groups that can be reordered and colored, a README panel, and open in VS Code. | [link](https://help.gitkraken.com/gitkraken-desktop/open-clone-init/) |
| Workspaces (local/cloud) | GitKraken |  | Group repos and run bulk clone, fetch, pull, open, locate and remove on them. Cloud workspaces sync across machines and teams and show PRs across all their repos. Local workspaces are not shared. | [link](https://help.gitkraken.com/gitkraken-desktop/workspaces/) |
| Local Workspaces | GitKraken |  | Group repos on your machine only: pick individual repos, a folder of repos, or a VS Code .code-workspace file. 'Sync with local directory' adds every repo in a folder automatically. Each workspace can have its own icon, color and description, and workspaces can be hidden or reordered. No integration needed. | [link](https://help.gitkraken.com/gitkraken-desktop/workspaces/) |
| Cloud Workspaces (shared) | GitKraken | sí | Workspaces tied to the GitKraken account and a hosting integration, available on any machine and shareable with teams or users, with permissions set in Edit Workspace. A Local Workspace can be converted to a Cloud one. | [link](https://help.gitkraken.com/gitkraken-desktop/workspaces/) |
| Workspace bulk actions (Fetch/Pull/Clone/Open/Locate) | GitKraken |  | Select repos in a workspace with checkboxes, then Fetch or Pull all of them at once (pull behavior set from a dropdown). Clone All clones only the repos missing locally, over HTTPS or SSH. Open launches them in GitKraken or an editor, and Locate fixes local paths. | [link](https://help.gitkraken.com/gitkraken-desktop/workspaces/) |
| GitKraken CLI Work Items (multi-repo) | GitKraken | sí | gk work start creates a work item for an issue across one or more repos, with a branch in each. gk work commit (with --ai) commits in all of them at once, gk work push pushes, gk work pr create (with --ai) opens PRs, and gk work end returns repos to their default branch and deletes temporary branches. | [link](https://www.gitkraken.com/cli) |
| GitKraken CLI workspaces, PRs and git passthrough | GitKraken |  | gk ws list shows workspaces with repo counts, type and sharing. PRs, WIPs and issues across hosts are available in the terminal. Ordinary git commands pass through gk, and the CLI shares account, integrations and workspaces with Desktop and GitLens. | [link](https://www.gitkraken.com/cli) |
| Repository manager | Fork |  | Create, clone, add repos, open recent, folders, remote details, pin, multiple source directories, auto-reveal new repos, copy repository path. | [link](https://git-fork.com/) |
| Workspaces | Fork |  | Organize many repositories into workspaces, per-window workspaces, open workspace in new window. | [link](https://git-fork.com/releasenotes) |
| Repository Manager with categories and color tags | Fork |  | Folders for repos (1.0.16), color tags, subcategories, reorderable categories and renaming (1.0.35), auto-scan source directories (1.0.79/1.0.80), multiple source dirs (2.60), README rendering (1.0.86). | [link](https://git-fork.com/releasenotes) |
| Workspaces | Fork |  | Workspaces group many repos (2.26), nested with '/' (2.27), accessible via Quick Launch, per-window workspaces and Cmd+click to open in new window (2.71). | [link](https://git-fork.com/releasenotes) |
