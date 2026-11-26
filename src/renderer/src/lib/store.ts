import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Theme } from './theme'

export type Rail = 'proyectos' | 'cambios' | 'ajustes'
export type Tab = 'agente' | 'terminal' | 'git' | 'info'
export type View = 'todos' | 'activo' | 'pausado' | 'archivado' | 'dirty' | 'enviar' | 'traer' | 'sinremoto' | 'operacion'
export type Sort = 'reciente' | 'nombre'
export type GitView = 'cambios' | 'historial' | 'grafo' | 'ramas' | 'stash' | 'worktrees' | 'comparar' | 'archivo' | 'remotos' | 'actividad'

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
  tab: Tab
  selectedId: number | null
  view: View
  sort: Sort
  q: string
  collapsed: Record<string, boolean>
  provider: string | null
  ollamaModel: string | null
  adding: boolean
  sessions: TermSession[]
  activeSession: Record<number, string>
  /** Sesión de agente abierta por proyecto (null = nueva sesión). */
  agentSession: Record<number, number | null>
  agentModel: string
  /** Adjuntar contexto git a cada mensaje del agente, por proyecto. */
  agentGitContext: Record<number, boolean>
  theme: Theme
  sidebarCollapsed: boolean
  panelCollapsed: boolean
  /** Subvista de la pestaña Git. */
  gitView: GitView
  /** Ancho (px) del panel de archivos en Git › Cambios. */
  gitSplit: number
  toasts: Toast[]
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
      tab: 'agente',
      selectedId: null,
      view: 'todos',
      sort: 'reciente',
      q: '',
      collapsed: {},
      provider: null,
      ollamaModel: null,
      adding: false,
      sessions: [],
      activeSession: {},
      agentSession: {},
      agentModel: '',
      agentGitContext: {},
      theme: 'system',
      sidebarCollapsed: false,
      panelCollapsed: false,
      gitView: 'cambios',
      gitSplit: 400,
      toasts: [],
      set: (p) => set(p),
      select: (id, tab) => set({ selectedId: id, rail: 'proyectos', ...(tab ? { tab } : {}) }),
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
        provider: s.provider,
        ollamaModel: s.ollamaModel,
        agentSession: s.agentSession,
        agentModel: s.agentModel,
        agentGitContext: s.agentGitContext,
        theme: s.theme,
        sidebarCollapsed: s.sidebarCollapsed,
        panelCollapsed: s.panelCollapsed,
        gitView: s.gitView,
        gitSplit: s.gitSplit
      })
    }
  )
)
