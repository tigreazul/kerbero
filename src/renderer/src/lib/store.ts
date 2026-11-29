import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { DiffColors, Theme } from './theme'

export type Rail = 'proyectos' | 'cambios' | 'buscar'
/** Sección del diálogo de Ajustes. */
export type SettingsSection = 'general' | 'carpetas' | 'git' | 'ia' | 'ssh' | 'comandos' | 'acerca'
export type Tab = 'agente' | 'terminal' | 'git' | 'info'
export type View = 'todos' | 'activo' | 'pausado' | 'archivado' | 'dirty' | 'enviar' | 'traer' | 'sinremoto' | 'operacion'
export type Sort = 'reciente' | 'nombre'
/** Qué abre «Agregar»: entorno nuevo o una de las formas de agregar un proyecto. */
export type AddMode = 'entorno' | 'proyecto' | 'clonar' | 'nuevo'
export type GitView =
  | 'cambios'
  | 'historial'
  | 'grafo'
  | 'ramas'
  | 'stash'
  | 'worktrees'
  | 'submodulos'
  | 'lfs'
  | 'comparar'
  | 'archivo'
  | 'remotos'
  | 'actividad'

/** Algo que la pestaña Git del proyecto debe abrir o hacer (desde la paleta, la búsqueda…). */
export type GitIntent =
  | { kind: 'commit'; hash: string }
  | { kind: 'file'; file: string; rev?: string; line?: number }
  | { kind: 'compare'; a?: string; b?: string; file?: string; line?: number | null }
  | { kind: 'view'; view: GitView }
  | {
      kind: 'action'
      action: 'fetch' | 'pull' | 'push' | 'switchBranch' | 'review' | 'prText' | 'commitFocus' | 'compose' | 'undo' | 'redo'
      /** switchBranch: rama a la que cambiar (sin ella se abre el menú). */
      branch?: string
    }

/** Un pedido para Git más viejo que esto ya no se atiende (el usuario siguió con otra cosa). */
export const INTENT_TTL = 5000

export interface TermSession {
  id: string
  projectId: number
  label: string
  exited: boolean
}

export interface ToastAction {
  label: string
  run: () => void
}

interface Toast {
  id: number
  text: string
  kind: 'ok' | 'error'
  action?: ToastAction
}

interface State {
  rail: Rail
  /** Diálogo de Ajustes abierto en esa sección (null = cerrado). */
  settings: SettingsSection | null
  tab: Tab
  selectedId: number | null
  view: View
  sort: Sort
  q: string
  collapsed: Record<string, boolean>
  /** Entorno abierto en el acordeón de la barra (null = sección Proyectos). */
  envOpen: string | null
  /** Proyectos-carpeta desplegados (muestran su historial de sesiones). */
  projOpen: Record<number, boolean>
  provider: string | null
  ollamaModel: string | null
  /** Diálogo de agregar abierto (false = cerrado). */
  adding: false | AddMode
  sessions: TermSession[]
  activeSession: Record<number, string>
  /** Sesión de agente abierta por proyecto (null = nueva sesión). */
  agentSession: Record<number, number | null>
  agentModel: string
  /** Adjuntar contexto git a cada mensaje del agente, por proyecto. */
  agentGitContext: Record<number, boolean>
  theme: Theme
  /** Paleta de colores del diff. */
  diffColors: DiffColors
  sidebarCollapsed: boolean
  panelCollapsed: boolean
  /** Subvista de la pestaña Git. */
  gitView: GitView
  /** Ancho (px) del panel de archivos en Git › Cambios. */
  gitSplit: number
  /** Cómo se listan los archivos con cambios: árbol de carpetas o lista plana. */
  gitFileLayout: 'tree' | 'list'
  toasts: Toast[]
  /** Pedido pendiente para la pestaña Git (cada consumidor atiende sus tipos y lo borra). */
  gitIntent: { projectId: number; n: number; at: number; intent: GitIntent } | null
  /** Abre el proyecto en Git y deja el pedido para que lo atienda. */
  openGit: (projectId: number, intent?: GitIntent) => void
  set: (p: Partial<State>) => void
  select: (id: number, tab?: Tab) => void
  toggleGroup: (name: string) => void
  toast: (text: string, kind?: 'ok' | 'error', action?: ToastAction) => void
  dismissToast: (id: number) => void
}

let toastId = 0

export const useStore = create<State>()(
  persist(
    (set, get) => ({
      rail: 'proyectos',
      settings: null,
      tab: 'agente',
      selectedId: null,
      view: 'todos',
      sort: 'reciente',
      q: '',
      collapsed: {},
      envOpen: null,
      projOpen: {},
      provider: null,
      ollamaModel: null,
      adding: false,
      sessions: [],
      activeSession: {},
      agentSession: {},
      agentModel: '',
      agentGitContext: {},
      theme: 'system',
      diffColors: 'suave',
      sidebarCollapsed: false,
      panelCollapsed: false,
      gitView: 'cambios',
      gitSplit: 400,
      gitFileLayout: 'tree',
      toasts: [],
      gitIntent: null,
      openGit: (projectId, intent) =>
        set({
          selectedId: projectId,
          rail: 'proyectos',
          tab: 'git',
          gitIntent: intent ? { projectId, n: (get().gitIntent?.n ?? 0) + 1, at: Date.now(), intent } : null
        }),
      set: (p) => set(p),
      // Cambiar de proyecto descarta un pedido pendiente para Git (no debe dispararse después).
      select: (id, tab) => set({ selectedId: id, rail: 'proyectos', gitIntent: null, ...(tab ? { tab } : {}) }),
      toggleGroup: (name) => set({ collapsed: { ...get().collapsed, [name]: !get().collapsed[name] } }),
      toast: (text, kind = 'ok', action) => {
        const id = ++toastId
        set({ toasts: [...get().toasts, { id, text, kind, action }] })
        // Con acción se deja más tiempo para poder pulsarla.
        const ms = action ? 15000 : kind === 'error' ? 7000 : 3200
        setTimeout(() => get().dismissToast(id), ms)
      },
      dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) })
    }),
    {
      name: 'kerbero-ui',
      version: 1,
      partialize: (s) => ({
        tab: s.tab,
        selectedId: s.selectedId,
        view: s.view,
        sort: s.sort,
        collapsed: s.collapsed,
        envOpen: s.envOpen,
        projOpen: s.projOpen,
        provider: s.provider,
        ollamaModel: s.ollamaModel,
        agentSession: s.agentSession,
        agentModel: s.agentModel,
        agentGitContext: s.agentGitContext,
        theme: s.theme,
        diffColors: s.diffColors,
        sidebarCollapsed: s.sidebarCollapsed,
        panelCollapsed: s.panelCollapsed,
        gitView: s.gitView,
        gitSplit: s.gitSplit,
        gitFileLayout: s.gitFileLayout
      })
    }
  )
)
