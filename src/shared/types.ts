export type ProjectStatus = 'activo' | 'pausado' | 'archivado'

export interface Project {
  id: number
  path: string
  name: string
  relPath: string
  groupName: string
  tech: string
  description: string | null
  hasGit: boolean
  branch: string | null
  dirtyCount: number
  lastCommitAt: number | null
  lastCommitMsg: string | null
  modifiedAt: number | null
  status: ProjectStatus
  pinned: boolean
  notes: string
  missing: boolean
  upstream: string | null
  ahead: number
  behind: number
  lastFetchAt: number | null
  opState: GitOpState | null
  stashCount: number
  /** Comandos (uno por línea) que se ejecutan en cada worktree nuevo de este proyecto. */
  setupCommands: string
  /** Carpeta git compartida (la del repo principal si es un worktree). */
  commonDir: string | null
  isWorktree: boolean
}

export type GitOpState = 'merge' | 'rebase' | 'am' | 'cherry-pick' | 'revert' | 'bisect'

export interface Group {
  name: string
  color: string
  /** Entorno que lo contiene; null = entorno de primer nivel. */
  parent: string | null
  /** Creado a mano: se conserva aunque no tenga proyectos. */
  custom: boolean
  /** Carpeta raíz si el entorno se importó desde una carpeta. */
  path: string | null
}

export interface Root {
  id: number
  path: string
}

export interface FileChange {
  path: string
  origPath: string | null
  kind: 'M' | 'A' | 'D' | 'R' | '?' | 'U'
  add: number | null
  del: number | null
  /** Cambio preparado en el índice, si lo hay. */
  staged: 'M' | 'A' | 'D' | 'R' | 'U' | null
  /** Cambio sin preparar en el árbol de trabajo, si lo hay. */
  unstaged: 'M' | 'D' | '?' | 'U' | null
  binary: boolean
  /** Bytes en disco, solo si el archivo es grande (≥ 1 MB). */
  size: number | null
  lfs: boolean
  /** Tipo de conflicto (UU, AA, DU, UD, AU, UA, DD) si está en conflicto. */
  conflict: string | null
}

export interface CommitInfo {
  lastMessage: string
  recent: string[]
  template: string | null
  hooks: string[]
}

export interface IgnoredEntry {
  path: string
  rule: string | null
}

export interface CommitOpts {
  amend?: boolean
  all?: boolean
  noVerify?: boolean
  signoff?: boolean
  sign?: boolean | null
  trailers?: string[]
}

export interface GitStatus {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  hasCommits: boolean
  files: FileChange[]
  opState: GitOpState | null
  /** Segundos desde que existe un index.lock (posible lock huérfano). */
  indexLockAge: number | null
  /** Clon superficial (historia incompleta). */
  shallow: boolean
  /** Tiene submódulos (.gitmodules). */
  hasSubmodules: boolean
  /** Declara patrones de Git LFS en .gitattributes. */
  usesLfs: boolean
}

export interface GitActivity {
  id: number
  repo: string
  command: string
  kind: 'write' | 'net'
  auto: boolean
  startedAt: number
  ms: number | null
  status: 'running' | 'ok' | 'error' | 'cancelled' | 'timeout'
  code: number | null
  stdout: string
  stderr: string
}

export interface GitProgress {
  id: number
  repo: string
  phase: string
  percent: number
}

export interface Commit {
  hash: string
  short: string
  subject: string
  author: string
  at: number
}

export interface Provider {
  id: 'claude' | 'codex' | 'ollama'
  name: string
  command: string
  available: boolean
  models: string[]
}

export interface SkillResource {
  name: string
  description: string
  scope: string
  enabled: boolean
}

export interface McpResource {
  name: string
  kind: string
  scope: string
  enabled: boolean
  /** false si el nombre tiene caracteres que no se pueden pasar a la CLI. */
  usable: boolean
}

export interface Resources {
  skills: SkillResource[]
  mcp: McpResource[]
  instructions: string[]
}

export interface AgentSession {
  id: number
  projectId: number
  title: string
  canEdit: boolean
  updatedAt: number
  /** Sesión aislada en su propia rama: active | merged | discarded (null: trabaja en el proyecto). */
  isoState: 'active' | 'merged' | 'discarded' | null
  branch: string | null
}

export interface AgentTool {
  id: string
  failed: boolean
  name: string
  detail: string
}

export interface AgentMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  tools: AgentTool[]
  status: 'running' | 'done' | 'error' | 'stopped'
  error: string | null
  createdAt: number
}

export interface AppInfo {
  version: string
  git: string | null
  /** La ruta de git guardada en Ajustes ya no funciona (se usa la del PATH). */
  gitPathError?: string | null
  providers: Provider[]
}

export interface EngineEvent {
  method: string
  params: any
}

export interface ConfirmOptions {
  message: string
  detail?: string
  confirmLabel: string
  danger?: boolean
}

/** 'grafito' y 'pizarra' son variantes del tema oscuro. */
export type Theme = 'system' | 'light' | 'dark' | 'grafito' | 'pizarra'

export interface KerberoApi {
  rpc(method: string, params?: unknown): Promise<{ ok: true; result: any } | { ok: false; error: string }>
  onEvent(cb: (e: EngineEvent) => void): () => void
  pickFolder(): Promise<string | null>
  /** Diálogo nativo «Guardar como»; devuelve la ruta elegida o null. */
  saveDialog(defaultName: string): Promise<string | null>
  reveal(path: string): Promise<void>
  openPath(path: string): Promise<void>
  openInEditor(path: string): Promise<string | null>
  confirm(opts: ConfirmOptions): Promise<boolean>
  setTheme?(theme: Theme): Promise<void>
  /** Editores externos instalados (lista blanca). */
  listEditors(): Promise<EditorInfo[]>
  /** Abre la carpeta del proyecto, o un archivo (en una línea) en el editor; devuelve el error o null. */
  openIn(req: { editor: string; root: string; file?: string; line?: number }): Promise<string | null>
  /** Nivel de zoom (0 = normal; pasos de 0,5). Se guarda. */
  setZoom(level: number): Promise<void>
  getZoom(): Promise<number>
  /** Diálogo para elegir un archivo (patches); devuelve la ruta o null. */
  pickFile(): Promise<string | null>
  /** Ruta en disco de un `File` soltado desde Finder ('' si no tiene). */
  pathForFile(file: File): string
}

export interface EditorInfo {
  id: string
  name: string
}

export interface GitRemote {
  name: string
  fetchUrl: string
  pushUrl: string
}

export interface HostingCli {
  id: 'gh' | 'glab'
  installed: boolean
  authed: boolean
  detail: string | null
}

export interface GitIdentity {
  name: string | null
  email: string | null
  /** local | global | system | command … (de dónde sale el email). */
  scope: string | null
}

export type PullMode = 'ff-only' | 'merge' | 'rebase'

export interface GitPrefs {
  autoFetch: boolean
  autoFetchMinutes: number
  autoFetchScope: 'all' | 'pinned'
  pullMode: PullMode
  autostash: boolean
  notify: boolean
  identities: Record<string, { name: string; email: string }>
  /** Ruta del ejecutable de git; vacío = el del PATH. */
  gitPath: string
  /** Instrucciones para la IA de mensajes de commit; vacío = las de Kerbero. */
  commitPrompt: string
  /** Copia de los cambios en el stash antes de cada turno del agente con permiso de edición. */
  snapshotBeforeAgent: boolean
}

export interface BulkItem {
  bulkId: string
  projectId: number
  status: 'running' | 'ok' | 'error' | 'skipped'
  message: string
  project: Project | null
}

// ── Historial (Fase 3) ─────────────────────────────────────────────────

/** Firma de un commit: G buena, B mala, U desconocida, X/Y caducada, R revocada, E no verificable, N sin firma. */
export type SigStatus = 'G' | 'B' | 'U' | 'X' | 'Y' | 'R' | 'E' | 'N' | ''

export interface LogEntry {
  hash: string
  short: string
  parents: string[]
  /** Tal cual git: 'HEAD -> main', 'origin/main', 'tag: v1'. */
  refs: string[]
  author: string
  email: string
  at: number
  sig: SigStatus
  subject: string
}

export interface LogQuery {
  skip?: number
  limit?: number
  all?: boolean
  firstParent?: boolean
  grep?: string
  author?: string
  /** Pickaxe (-S): commits que agregan o quitan este texto. */
  text?: string
  file?: string
  follow?: boolean
  rev?: string
}

export interface ChangedFile {
  path: string
  origPath: string | null
  /** A, M, D, R, C, T */
  status: string
  add: number | null
  del: number | null
  binary: boolean
}

export interface CommitDetail {
  hash: string
  parents: string[]
  refs: string[]
  author: string
  email: string
  at: number
  committer: string
  committedAt: number
  subject: string
  body: string
  sig: SigStatus
  signer: string | null
  files: ChangedFile[]
  branches: string[]
  tags: string[]
}

/** Parámetros de git.diffText. */
export interface DiffQuery {
  /** Base. Vacía con `b` = padre de `b` (diff de un commit). */
  a?: string
  /** Destino. Vacío = árbol de trabajo (o índice con `staged`). */
  b?: string
  staged?: boolean
  files?: string[]
  ignoreWs?: boolean
  context?: number
}

export interface TreeEntry {
  name: string
  path: string
  kind: 'blob' | 'tree' | 'commit'
  size: number | null
}

export interface BlameLine {
  line: number
  hash: string
  author: string
  at: number
  summary: string
  text: string
}

export interface LineHistory {
  commit: LogEntry
  patch: string
}

export interface ReflogEntry {
  hash: string
  selector: string
  action: string
  at: number
}

// ── Ramas, tags, stash y worktrees (Fase 4) ────────────────────────────

export interface Branch {
  /** Nombre corto: 'main', 'origin/main'. */
  name: string
  remote: boolean
  current: boolean
  upstream: string | null
  ahead: number
  behind: number
  /** Su rama remota ya no existe. */
  gone: boolean
  hash: string
  at: number
  author: string
  subject: string
  /** Carpeta del worktree que la tiene abierta (si es otra). */
  worktree: string | null
}

export interface Tag {
  name: string
  hash: string
  annotated: boolean
  message: string
  at: number
}

export interface Refs {
  branches: Branch[]
  tags: Tag[]
  defaultBranch: string | null
}

export interface StaleBranch {
  name: string
  reason: 'gone' | 'merged'
  worktree: string | null
}

export interface StashEntry {
  index: number
  selector: string
  hash: string
  message: string
  branch: string | null
  at: number
  files: number
}

export interface Worktree {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
  bare: boolean
  main: boolean
  locked: string | null
  prunable: boolean
  current: boolean
  dirty: number | null
}

// ── Grafo (Fase 5) ─────────────────────────────────────────────────────

/** Tramo de línea en una fila del grafo, entre columnas. */
export interface GraphSegment {
  from: number
  to: number
  /** Índice de color (usar módulo de una paleta). */
  color: number
  /** 'top': borde superior → centro de la fila; 'bottom': centro → borde inferior; 'through': de arriba abajo. */
  kind: 'top' | 'bottom' | 'through'
}

/** Fila del grafo: un commit (campos de LogEntry) o la fila WIP de cambios sin commitear. */
export interface GraphRow extends Partial<LogEntry> {
  wip: boolean
  col: number
  color: number
  segments: GraphSegment[]
  ahead: boolean
  behind: boolean
  head: boolean
  stashes: string[]
}

export interface GraphPage {
  rows: GraphRow[]
  width: number
  more: boolean
}

export interface GraphQuery {
  skip?: number
  limit?: number
  only?: string[]
  hide?: string[]
  firstParent?: boolean
  author?: string
  wip?: boolean
}

// ── Merge, rebase y conflictos (Fase 6) ────────────────────────────────

export interface MergePrediction {
  clean: boolean
  files: string[]
  upToDate: boolean
  fastForward: boolean
}

export interface ConflictFile {
  path: string
  /** UU, AA, DU, UD, AU, UA, DD */
  kind: string
  base: string | null
  ours: string | null
  theirs: string | null
  /** Archivo en disco con marcadores, si existe. */
  worktree: string | null
  binary: boolean
  /** Submódulo en conflicto: solo se elige un lado. */
  submodule: boolean
  /** El texto no es UTF-8 válido: editarlo aquí lo corrompería. */
  lossy: boolean
  oursLabel: string
  theirsLabel: string
}

export interface PlanCommit {
  hash: string
  short: string
  subject: string
  message: string
}

export type TodoAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop'

export interface TodoItem {
  action: TodoAction
  hash: string
  message?: string
}

export interface BisectState {
  active: boolean
  current: string | null
  currentSubject: string | null
  remaining: number | null
  culprit: string | null
  log: string[]
}

export interface UndoInfo {
  undo: string | null
  redo: string | null
}

// ── Fase 7: IA y agente sobre git ─────────────────────────────────────

/** Rango de una rama para explicar, revisar o describir un PR. */
export interface AiRange {
  base: string
  head: string
  mergeBase: string
  commits: number
}

export interface AiExplain {
  text: string
  range?: AiRange
}

export interface ReviewFinding {
  file: string
  /** Línea del archivo nuevo dentro del diff; null = hallazgo del archivo. */
  line: number | null
  severity: 'alta' | 'media' | 'baja'
  note: string
}

export interface AiReview {
  range: AiRange
  summary: string
  findings: ReviewFinding[]
  /** Archivos que no entraron en la revisión por tamaño. */
  dropped: string[]
}

export interface AiPrText {
  title: string
  body: string
  range: AiRange
  /** Página de comparación del hosting para abrir el PR (null si no se reconoce). */
  url: string | null
}

export interface ComposeUnit {
  id: string
  file: string
  kind: 'hunk' | 'file'
  /** Cabecera del hunk (@@ …) o qué le pasa al archivo. */
  label: string
  added: number
  removed: number
  preview: string
}

export interface ComposeGroup {
  message: string
  units: string[]
}

export interface ComposeUnits {
  fingerprint: string
  units: ComposeUnit[]
  /** Cambios que no se incluyen (submódulos, repos anidados). */
  excluded: string[]
}

export interface ComposePlan extends ComposeUnits {
  commits: ComposeGroup[]
}

export interface AgentIsolation {
  sessionId: number
  state: 'active' | 'merged' | 'discarded'
  branch: string
  worktree: string
  exists: boolean
  baseSha: string
  baseBranch: string | null
  /** Rama actual del proyecto (donde se fusionaría). */
  targetBranch: string | null
  commits: number
  files: ChangedFile[]
  /** Cambios del agente aún sin commitear en su worktree. */
  pending: number
  merged: boolean
  /** Hay un merge de esta rama en curso en el proyecto (conflictos por resolver). */
  merging: boolean
}

// ── Fase 9: productividad ──────────────────────────────────────────────

export interface CustomCommand {
  /** Id en la base; null en los del repo. */
  id: number | null
  scope: 'global' | 'group' | 'project' | 'repo'
  /** Grupo o id de proyecto ('' en global). */
  target: string
  name: string
  command: string
  /** Posición en .kerbero/commands.json (solo repo). */
  index: number | null
}

export interface CommandList {
  commands: CustomCommand[]
  repoFile: boolean
  repoHash: string | null
  repoTrusted: boolean
  repoError: string | null
}

export interface CommandTemplate {
  name: string
  command: string
}

export interface ResolvedCommand {
  command: string
  cwd: string | null
  template: string
}

export interface SearchMatch {
  file: string
  line: number
  text: string
}

export interface SearchCommit {
  hash: string
  short: string
  author: string
  email: string
  date: number
  subject: string
}

/** Evento search.hits: resultados de un proyecto. */
export interface SearchHits {
  searchId: string
  projectId: number
  projectName: string
  matches?: SearchMatch[]
  commits?: SearchCommit[]
  truncated?: boolean
  error?: string
}

export interface SearchDone {
  searchId: string
  total: number
  cancelled: boolean
  capped?: boolean
}

export interface LfsPattern {
  pattern: string
  source: string
}

export interface LfsFile {
  name: string
  size: number
  downloaded: boolean
  checkout: boolean
  oid: string
}

export interface LfsInfo {
  installed: boolean
  version: string | null
  used: boolean
  /** Filtros de LFS activos para el repo (config global o local). */
  configured: boolean
  patterns: LfsPattern[]
  files: LfsFile[]
  /** Archivos que en disco son solo el puntero. */
  pending: number
  totalSize: number
}

export interface LfsLock {
  id: string
  path: string
  owner: string
  lockedAt: string
}

/** Subcarpeta candidata a proyecto (fs.listDirs). */
export interface DirEntry {
  name: string
  path: string
  isProject: boolean
  hasGit: boolean
  tech: string
  /** Entorno en el que ya está en la lista ('' = sin entorno); null/undefined si no está. */
  inGroup?: string | null
}

export interface DirListing {
  path: string
  name: string
  /** La carpeta misma parece un proyecto (tiene package.json, .git…). */
  isProject: boolean
  inGroup?: string | null
  /** Entorno que ya tiene esta carpeta como raíz (una carpeta es raíz de un solo entorno). */
  rootOf?: string | null
  dirs: DirEntry[]
}
