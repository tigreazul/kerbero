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
}

export type GitOpState = 'merge' | 'rebase' | 'am' | 'cherry-pick' | 'revert' | 'bisect'

export interface Group {
  name: string
  color: string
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

export interface KerberoApi {
  rpc(method: string, params?: unknown): Promise<{ ok: true; result: any } | { ok: false; error: string }>
  onEvent(cb: (e: EngineEvent) => void): () => void
  pickFolder(): Promise<string | null>
  reveal(path: string): Promise<void>
  openPath(path: string): Promise<void>
  openInEditor(path: string): Promise<string | null>
  confirm(opts: ConfirmOptions): Promise<boolean>
  setTheme?(theme: 'system' | 'light' | 'dark'): Promise<void>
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
}

export interface BulkItem {
  bulkId: string
  projectId: number
  status: 'running' | 'ok' | 'error' | 'skipped'
  message: string
  project: Project | null
}
