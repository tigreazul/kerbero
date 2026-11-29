import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderX,
  GitBranch,
  ListFilter,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentSession, Group, Project } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { PALETTE, groupColor, useGroupOp } from '../lib/groups'
import { useAgentSessions, useCatalog, useScan, useUpdateProject } from '../lib/queries'
import { pinnedShortcutMap } from '../lib/shortcuts'
import { type AddMode, type Sort, type View, useStore } from '../lib/store'
import { AddProjectsDialog, RemoveGroupDialog } from './GroupDialog'
import { Dot } from './ui'

const VIEWS: { id: View; label: string; test: (p: Project) => boolean }[] = [
  { id: 'todos', label: 'Todos', test: () => true },
  { id: 'activo', label: 'Activos', test: (p) => p.status === 'activo' },
  { id: 'pausado', label: 'Pausados', test: (p) => p.status === 'pausado' },
  { id: 'archivado', label: 'Archivados', test: (p) => p.status === 'archivado' },
  { id: 'dirty', label: 'Sin commitear', test: (p) => p.dirtyCount > 0 },
  { id: 'enviar', label: 'Por enviar', test: (p) => p.ahead > 0 },
  { id: 'traer', label: 'Atrasados', test: (p) => p.behind > 0 },
  { id: 'operacion', label: 'Con conflicto u operación', test: (p) => p.opState != null },
  { id: 'sinremoto', label: 'Sin upstream', test: (p) => p.hasGit && !p.upstream }
]

/** Necesita atención en git: algo que commitear, enviar, traer o terminar. */
export const needsGit = (p: Project): boolean => p.dirtyCount > 0 || p.ahead > 0 || p.behind > 0 || p.opState != null

const SORTS: { id: Sort; label: string }[] = [
  { id: 'reciente', label: 'Modificado reciente' },
  { id: 'nombre', label: 'Nombre' }
]

/** Proyecto arrastrado dentro de la barra (para moverlo de entorno). */
const DRAG_PROJECT = 'application/x-kerbero-project'
/** Sección donde empezó el arrastre ('' = Proyectos): soltar ahí mismo no hace nada. */
const DRAG_ORIGIN = 'application/x-kerbero-origin'
/** Carpetas arrastradas desde Finder. */
const FILES = 'Files'

const hasType = (e: React.DragEvent, t: string): boolean => e.dataTransfer.types.includes(t)

/** Rutas de las carpetas soltadas desde Finder. */
function droppedPaths(e: React.DragEvent): string[] {
  return [...e.dataTransfer.files].map((f) => window.kerbero.pathForFile(f)).filter(Boolean)
}

function RailButton(props: { label: string; active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      onClick={props.onClick}
      className={`relative flex size-9 items-center justify-center rounded-[10px] border-0 ${
        props.active ? 'bg-sel text-ink' : 'bg-transparent text-sub hover:bg-hover'
      }`}
    >
      {props.children}
    </button>
  )
}

/** Estado git y del proyecto, a la derecha de su fila. */
function Badges({ p }: { p: Project }) {
  return (
    <>
      {p.missing ? (
        <span className="flex-none text-[11px] text-muted">no disponible</span>
      ) : (
        p.status !== 'activo' && <span className="flex-none text-[11px] text-muted">{p.status}</span>
      )}
      {p.isWorktree && (
        <span className="flex-none rounded bg-seg px-1 text-[10.5px] text-muted" title="Worktree de otro repositorio">
          worktree
        </span>
      )}
      {p.opState && (
        <span className="flex-none rounded bg-danger-bg px-1 font-mono text-[10.5px] font-medium text-danger" title={`${p.opState} en curso`}>
          {p.opState}
        </span>
      )}
      {(p.ahead > 0 || p.behind > 0) && (
        <span
          className="flex-none font-mono text-[11px] text-muted"
          title={`${p.ahead} por enviar, ${p.behind} por traer${p.upstream ? ` (${p.upstream})` : ''}`}
        >
          {p.ahead > 0 && `↑${p.ahead}`}
          {p.ahead > 0 && p.behind > 0 && ' '}
          {p.behind > 0 && <span className="text-link">↓{p.behind}</span>}
        </span>
      )}
      {p.dirtyCount > 0 && <span role="img" aria-label="sin commitear" className="size-[7px] flex-none rounded-full bg-warn" />}
    </>
  )
}

/** Fila simple de proyecto (Fijados, sin entorno y resultados de búsqueda). */
function Row({ p, color, shortcut, onMenu }: { p: Project; color?: string; shortcut?: number; onMenu?: ProjectMenuOpener }) {
  const { selectedId, rail, select } = useStore()
  const on = rail === 'proyectos' && selectedId === p.id
  return (
    <button
      type="button"
      onClick={() => select(p.id)}
      onContextMenu={
        onMenu
          ? (e) => {
              e.preventDefault()
              onMenu(p, e.clientX, e.clientY)
            }
          : undefined
      }
      title={p.path}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_PROJECT, String(p.id))
        e.dataTransfer.setData(DRAG_ORIGIN, '')
        e.dataTransfer.effectAllowed = 'move'
      }}
      className={`flex w-full items-center gap-2 rounded-[7px] border-0 py-1.5 pr-2 pl-2 text-left ${
        on ? 'bg-sel' : 'bg-transparent hover:bg-hover'
      }`}
    >
      {color ? <Dot color={color} /> : <Folder size={14} strokeWidth={1.8} aria-hidden className="flex-none text-sub" />}
      <span
        className={`min-w-0 flex-1 truncate text-[13px] ${on ? 'font-semibold' : ''} ${
          p.status === 'archivado' || p.missing ? 'text-muted' : 'text-ink'
        }`}
      >
        {p.name}
      </span>
      <Badges p={p} />
      {shortcut != null && (
        <kbd aria-label={`Atajo Comando ${shortcut}`} title={`⌘${shortcut} abre este proyecto`} className="flex-none font-sans text-[11px] text-muted">
          ⌘{shortcut}
        </kbd>
      )}
    </button>
  )
}

/**
 * Proyecto dentro de un entorno: una carpeta que, al desplegarse, lista su historial de sesiones
 * del agente (cada fila abre esa sesión con sus pestañas Agente, Terminal, Git e Info).
 */
/** Abre el menú de un proyecto en (x, y). */
type ProjectMenuOpener = (p: Project, x: number, y: number) => void

function ProjectFolder({ p, sessions, running, onMenu }: { p: Project; sessions: AgentSession[]; running: number[]; onMenu: ProjectMenuOpener }) {
  const { selectedId, rail, tab, agentSession, projOpen, select, set } = useStore()
  const open = !!projOpen[p.id]
  const on = rail === 'proyectos' && selectedId === p.id
  const toggle = (v = !open): void => set({ projOpen: { ...useStore.getState().projOpen, [p.id]: v } })
  const openSession = (id: number | null): void => {
    set({ agentSession: { ...useStore.getState().agentSession, [p.id]: id } })
    select(p.id, 'agente')
  }
  // Sesión abierta (null = nueva). Una sesión que ya no existe cuenta como nueva, igual que en AgentTab.
  const wanted = agentSession[p.id] ?? null
  const current = on && tab === 'agente' ? (wanted != null && sessions.some((s) => s.id === wanted) ? wanted : null) : undefined
  return (
    <div>
      <div
        className={`group/p relative flex items-center rounded-[7px] ${on && current === undefined ? 'bg-sel' : 'hover:bg-hover'}`}
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu(p, e.clientX, e.clientY)
        }}
      >
        <button
          type="button"
          aria-label={open ? `Plegar ${p.name}` : `Desplegar ${p.name}`}
          aria-expanded={open}
          onClick={() => toggle()}
          className="flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent pl-1 text-muted"
        >
          <ChevronRight size={11} strokeWidth={2.4} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
        <button
          type="button"
          title={p.path}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(DRAG_PROJECT, String(p.id))
            e.dataTransfer.setData(DRAG_ORIGIN, p.groupName)
            e.dataTransfer.effectAllowed = 'move'
          }}
          onClick={() => {
            select(p.id)
            if (!open) toggle(true)
          }}
          className="flex min-w-0 flex-1 items-center gap-[7px] border-0 bg-transparent py-1.5 pr-2 text-left"
        >
          {open ? (
            <FolderOpen size={15} strokeWidth={1.8} aria-hidden className="flex-none text-sub" />
          ) : (
            <Folder size={15} strokeWidth={1.8} aria-hidden className="flex-none text-sub" />
          )}
          <span
            className={`min-w-0 flex-1 truncate text-[13px] ${on ? 'font-semibold' : ''} ${
              p.status === 'archivado' || p.missing ? 'text-muted' : 'text-ink'
            }`}
          >
            {p.name}
          </span>
          <Badges p={p} />
          {!open && sessions.length > 0 && (
            <span className="flex-none font-mono text-[11px] text-muted group-hover/p:invisible" title={`${sessions.length} sesiones`}>
              {sessions.length}
            </span>
          )}
          <span className="w-5 flex-none" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={`Opciones de ${p.name}`}
          title="Opciones"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onMenu(p, r.right, r.bottom + 2)
          }}
          className="absolute right-1 flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub opacity-0 group-hover/p:opacity-100 hover:bg-sel focus-visible:opacity-100"
        >
          <MoreHorizontal size={14} strokeWidth={1.8} />
        </button>
      </div>
      {open && (
        <div role="group" aria-label={`Sesiones de ${p.name}`}>
          {sessions.map((se) => (
            <button
              key={se.id}
              type="button"
              title={se.title}
              onClick={() => openSession(se.id)}
              className={`flex w-full items-center gap-2 rounded-[7px] border-0 py-[5px] pr-2 pl-[30px] text-left text-[12.5px] ${
                current === se.id ? 'bg-sel font-medium text-ink' : 'bg-transparent text-ink-2 hover:bg-hover'
              }`}
            >
              {running.includes(se.id) ? (
                <span role="img" aria-label="en curso" className="size-[7px] flex-none animate-pulse rounded-full bg-link" />
              ) : (
                <MessageSquare size={12} strokeWidth={1.8} aria-hidden className="flex-none text-muted" />
              )}
              <span className="min-w-0 flex-1 truncate">{se.title}</span>
              <span className="flex-none text-[11px] text-muted">{fmtAgo(se.updatedAt)}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => openSession(null)}
            className={`flex w-full items-center gap-2 rounded-[7px] border-0 py-[5px] pr-2 pl-[30px] text-left text-[12.5px] ${
              current === null ? 'bg-sel font-medium text-ink' : 'bg-transparent text-muted hover:bg-hover'
            }`}
          >
            <Plus size={12} strokeWidth={2} aria-hidden className="flex-none" />
            Nueva sesión
          </button>
        </div>
      )}
    </div>
  )
}

const menuItem =
  'flex w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent'

/** Menú de un entorno: importar, color y quitar de la lista. */
function EnvMenu({
  g,
  x,
  y,
  onClose,
  onImport,
  onRemove
}: {
  g: Group
  x: number
  y: number
  onClose: () => void
  onImport: () => void
  onRemove: () => void
}) {
  const op = useGroupOp()
  const ref = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(0)
  useLayoutEffect(() => {
    if (ref.current) setH(ref.current.offsetHeight)
  }, [g])
  // Escape cierra; el foco entra al menú para poder usarlo con teclado.
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const left = Math.min(x - 210, window.innerWidth - 222)
  const top = Math.min(y, window.innerHeight - h - 8)
  return (
    <>
      <div
        className="fixed inset-0 z-30"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div
        ref={ref}
        role="menu"
        aria-label={`Opciones de ${g.name}`}
        style={{ left: Math.max(8, left), top: Math.max(8, top), maxHeight: 'calc(100vh - 16px)' }}
        className="fixed z-40 flex w-[214px] flex-col gap-0.5 overflow-y-auto rounded-[10px] border border-field bg-card p-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
      >
        <button
          type="button"
          role="menuitem"
          className={menuItem}
          onClick={() => {
            onClose()
            onImport()
          }}
        >
          <FolderPlus size={14} strokeWidth={1.8} className="text-sub" />
          Agregar proyectos…
        </button>
        {g.path && (
          <button
            type="button"
            role="menuitem"
            className={menuItem}
            onClick={() => {
              onClose()
              void window.kerbero.reveal(g.path!)
            }}
          >
            <Folder size={14} strokeWidth={1.8} className="text-sub" />
            Mostrar en Finder
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className={menuItem}
          title={g.path ?? 'Sin carpeta raíz'}
          onClick={async () => {
            onClose()
            const p = await window.kerbero.pickFolder()
            if (p) op.mutate({ op: 'update', name: g.name, path: p })
          }}
        >
          <FolderInput size={14} strokeWidth={1.8} className="text-sub" />
          {g.path ? 'Cambiar carpeta raíz…' : 'Elegir carpeta raíz…'}
        </button>
        {g.path && (
          <button
            type="button"
            role="menuitem"
            className={menuItem}
            onClick={() => {
              onClose()
              op.mutate({ op: 'update', name: g.name, path: null })
            }}
          >
            <FolderX size={14} strokeWidth={1.8} className="text-sub" />
            Quitar carpeta raíz
          </button>
        )}
        <div className="my-1 h-px bg-line-soft" />
        <div className="px-2 pt-0.5 pb-1 text-[11.5px] font-medium text-muted">Color</div>
        <div className="flex flex-wrap gap-1 px-1.5 pb-1">
          {PALETTE.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              aria-pressed={g.color === c}
              onClick={() => {
                op.mutate({ op: 'update', name: g.name, color: c })
                onClose()
              }}
              className={`flex size-[22px] items-center justify-center rounded-full border-2 bg-transparent ${
                g.color === c ? 'border-ink' : 'border-transparent'
              }`}
            >
              <span className="size-3.5 rounded-full" style={{ background: c }} />
            </button>
          ))}
        </div>
        <div className="my-1 h-px bg-line-soft" />
        <button
          type="button"
          role="menuitem"
          className={`${menuItem} text-danger`}
          onClick={() => {
            onClose()
            onRemove()
          }}
        >
          Quitar entorno de la lista…
        </button>
      </div>
    </>
  )
}

/** Menú de un proyecto de la barra: Finder, sacar del entorno y quitar de la lista (nada se borra en disco). */
function ProjectMenu({
  p,
  inEnv,
  x,
  y,
  onClose,
  onLoose,
  onHide
}: {
  p: Project
  /** Pertenece a un entorno (si no, no hay «sacar del entorno»). */
  inEnv: boolean
  x: number
  y: number
  onClose: () => void
  onLoose: () => void
  onHide: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(0)
  useLayoutEffect(() => {
    if (ref.current) setH(ref.current.offsetHeight)
  }, [p])
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const left = Math.min(x - 210, window.innerWidth - 222)
  const top = Math.min(y, window.innerHeight - h - 8)
  const item = (label: string, run: () => void, danger = false): React.ReactNode => (
    <button
      type="button"
      role="menuitem"
      className={`${menuItem} ${danger ? 'text-danger' : ''}`}
      onClick={() => {
        onClose()
        run()
      }}
    >
      {label}
    </button>
  )
  return (
    <>
      <div
        className="fixed inset-0 z-30"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div
        ref={ref}
        role="menu"
        aria-label={`Opciones de ${p.name}`}
        style={{ left: Math.max(8, left), top: Math.max(8, top) }}
        className="fixed z-40 flex w-[214px] flex-col gap-0.5 rounded-[10px] border border-field bg-card p-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
      >
        {!p.missing && item('Mostrar en Finder', () => void window.kerbero.reveal(p.path))}
        {inEnv && item(`Sacar de «${p.groupName}»`, onLoose)}
        <div className="my-1 h-px bg-line-soft" />
        {item('Quitar de la lista…', onHide, true)}
      </div>
    </>
  )
}

const ADD_OPTIONS: { mode: AddMode; label: string; hint: string; icon: React.ReactNode }[] = [
  { mode: 'entorno', label: 'Entorno', hint: 'Una carpeta y los proyectos que elijas de ella', icon: <FolderPlus size={15} strokeWidth={1.8} /> },
  { mode: 'proyecto', label: 'Proyecto existente', hint: 'Una carpeta que ya está en disco', icon: <Folder size={15} strokeWidth={1.8} /> },
  { mode: 'clonar', label: 'Clonar repositorio', hint: 'git clone en la carpeta que elijas', icon: <GitBranch size={15} strokeWidth={1.8} /> },
  { mode: 'nuevo', label: 'Proyecto nuevo', hint: 'Crea una carpeta vacía (con git opcional)', icon: <Plus size={15} strokeWidth={1.8} /> }
]

/** Menú del botón «Agregar»: entorno o las formas de agregar un proyecto. */
function AddMenu({ onClose, onPick }: { onClose: () => void; onPick: (m: AddMode) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button')?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} />
      <div
        ref={ref}
        role="menu"
        aria-label="Agregar"
        className="absolute top-full right-2 left-2 z-40 flex flex-col gap-0.5 rounded-[10px] border border-field bg-card p-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
      >
        {ADD_OPTIONS.map((o, i) => (
          <div key={o.mode}>
            {i === 1 && <div className="my-1 h-px bg-line-soft" />}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose()
                onPick(o.mode)
              }}
              className="flex w-full items-start gap-2.5 rounded-md border-0 bg-transparent px-2 py-1.5 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              <span className="mt-px flex-none text-sub">{o.icon}</span>
              <span className="min-w-0">
                <span className="block text-[13px] font-medium">{o.label}</span>
                <span className="block text-[11.5px] leading-snug text-muted">{o.hint}</span>
              </span>
            </button>
          </div>
        ))}
      </div>
    </>
  )
}

/** Cabecera de una sección del acordeón (estilo panel: mayúsculas, chevron). */
function SectionHeader({
  label,
  open,
  count,
  color,
  onToggle,
  onMenu,
  actions
}: {
  label: string
  open: boolean
  count: number
  color?: string
  onToggle: () => void
  onMenu?: (x: number, y: number) => void
  actions?: React.ReactNode
}) {
  return (
    <div
      className="group/s relative flex flex-none items-center border-t border-line-soft"
      onContextMenu={
        onMenu
          ? (e) => {
              e.preventDefault()
              onMenu(e.clientX, e.clientY)
            }
          : undefined
      }
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-w-0 flex-1 items-center gap-[7px] border-0 bg-transparent py-[7px] pr-16 pl-3 text-left hover:bg-hover"
      >
        <ChevronRight size={11} strokeWidth={2.6} className={`flex-none text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
        {color && <Dot color={color} />}
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-bold tracking-[.06em] uppercase">{label}</span>
        <span className="font-mono text-[11px] font-medium text-muted group-hover/s:invisible">{count}</span>
      </button>
      {actions && <div className="absolute right-1.5 flex items-center gap-0.5 opacity-0 group-hover/s:opacity-100 focus-within:opacity-100">{actions}</div>}
    </div>
  )
}

const iconBtn = 'flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-sel'

/** `rail`: columna de iconos, siempre visible. `list`: panel de proyectos, se oculta al contraer. */
export default function Sidebar({ slot }: { slot: 'rail' | 'list' }) {
  const qc = useQueryClient()
  const { data } = useCatalog()
  const scan = useScan()
  const agent = useAgentSessions()
  const update = useUpdateProject()
  const { rail, settings, view, sort, q, sidebarCollapsed, envOpen, selectedId, set, toast } = useStore()
  const [showFilter, setShowFilter] = useState(false)
  const [addMenu, setAddMenu] = useState(false)
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [projMenu, setProjMenu] = useState<{ id: number; x: number; y: number } | null>(null)
  const openProjMenu: ProjectMenuOpener = (p, x, y) => setProjMenu({ id: p.id, x, y })
  // Sección sobre la que se arrastra algo ('' = Proyectos).
  const [dropOn, setDropOn] = useState<string | null>(null)
  const projects = data?.projects ?? []
  const groups = data?.groups ?? []
  const query = q.trim()

  // Búsqueda de texto completo (FTS5) en el motor.
  const search = useQuery({
    queryKey: ['search', query],
    queryFn: () => rpc<number[]>('projects.search', { q: query }),
    enabled: query.length > 0,
    placeholderData: (prev) => prev
  })

  const visible = useMemo(() => {
    const test = VIEWS.find((v) => v.id === view)!.test
    let list = projects.filter(test)
    if (query) {
      const rank = new Map((search.data ?? []).map((id, i) => [id, i]))
      list = list.filter((p) => rank.has(p.id))
    }
    return [...list].sort(
      sort === 'nombre'
        ? (a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
        : (a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
    )
  }, [projects, view, sort, query, search.data])

  const envs = useMemo(
    () => [...groups].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })),
    [groups]
  )
  const envNames = useMemo(() => new Set(groups.map((g) => g.name)), [groups])
  /** Sin entorno: grupo vacío o que ya no existe (así nada queda invisible). */
  const isLoose = (p: Project): boolean => !envNames.has(p.groupName)

  const filtering = !!query || view !== 'todos'
  const pinned = visible.filter((p) => p.pinned)
  const loose = visible.filter((p) => !p.pinned && isLoose(p))
  const shortcuts = useMemo(() => pinnedShortcutMap(projects, sort), [projects, sort])
  const anyDirty = projects.some(needsGit)
  const color = (g: string): string => groupColor(groups, g)
  const sessionsOf = (id: number): AgentSession[] => (agent.data?.sessions ?? []).filter((x) => x.projectId === id)
  const running = agent.data?.running ?? []
  const open = envOpen && envNames.has(envOpen) ? envOpen : null
  // «Proyectos» (Fijados y sin entorno) solo aparece si tiene algo, o si aún no hay entornos.
  const showProjects = pinned.length + loose.length > 0 || envs.length === 0

  // Al abrir un proyecto desde fuera (⌘N, paleta, búsqueda) se despliega su entorno.
  useEffect(() => {
    const p = projects.find((x) => x.id === selectedId)
    if (!p) return
    const st = useStore.getState()
    const cur = st.envOpen && envNames.has(st.envOpen) ? st.envOpen : null
    // Sin entorno o fijado: se ve en la sección Proyectos.
    if (isLoose(p) || (cur == null && p.pinned)) {
      if (cur != null && isLoose(p)) set({ envOpen: null })
      return
    }
    if (cur !== p.groupName) set({ envOpen: p.groupName })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  const importFolders = useMutation({
    mutationFn: async ({ paths, group }: { paths: string[]; group: string | null }) => {
      const out: { group: string; ids: number[] }[] = []
      const failed: string[] = []
      for (const path of paths) {
        try {
          out.push(await rpc<{ group: string; ids: number[] }>('projects.import', { path, group }))
        } catch (e) {
          failed.push(`${path.split('/').pop()}: ${errText(e)}`)
        }
      }
      return { out, failed }
    },
    onSuccess: ({ out, failed }) => {
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      void qc.invalidateQueries({ queryKey: ['agent', 'sessions'] })
      const n = out.reduce((s, r) => s + r.ids.length, 0)
      const last = out[out.length - 1]
      if (last?.group) set({ envOpen: last.group })
      const ok = n ? `${n} ${n === 1 ? 'proyecto importado' : 'proyectos importados'}${last?.group ? ` en ${last.group}` : ''}` : ''
      if (failed.length) toast([ok, `No se pudo importar ${failed.join(' · ')}`].filter(Boolean).join('. '), 'error')
      else if (ok) toast(ok)
    },
    onError: (e) => toast(errText(e), 'error')
  })

  // Diálogo «Agregar proyectos» del entorno (lista sus subcarpetas para elegir).
  const [addingTo, setAddingTo] = useState<string | null>(null)
  const pickInto = (group: string): void => setAddingTo(group)
  /** Quitar de la lista: se oculta en Kerbero; la carpeta y sus archivos no se tocan. */
  const hideProject = async (p: Project): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Quitar "${p.name}" de la lista?`,
      detail: 'Solo se oculta en Kerbero. La carpeta y sus archivos no se tocan. Para recuperarlo, agrégalo de nuevo.',
      confirmLabel: 'Quitar'
    })
    if (!ok) return
    update.mutate({ id: p.id, hidden: true })
    if (useStore.getState().selectedId === p.id) set({ selectedId: null })
  }
  const moveProject = (id: number, groupName: string): void => {
    const p = projects.find((x) => x.id === id)
    if (p && p.groupName !== groupName) update.mutate({ id, groupName })
  }

  /** Arrastrar sobre una sección: carpetas de Finder o un proyecto de la barra. */
  const dropProps = (key: string, onFolders: (paths: string[]) => void, onProject: (id: number) => void) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!hasType(e, FILES) && !hasType(e, DRAG_PROJECT)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = hasType(e, FILES) ? 'copy' : 'move'
      if (dropOn !== key) setDropOn(key)
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOn((d) => (d === key ? null : d))
    },
    onDrop: (e: React.DragEvent) => {
      setDropOn(null)
      const pid = e.dataTransfer.getData(DRAG_PROJECT)
      if (pid) {
        e.preventDefault()
        e.stopPropagation()
        if (!(hasType(e, DRAG_ORIGIN) && e.dataTransfer.getData(DRAG_ORIGIN) === key)) onProject(Number(pid))
        return
      }
      if (hasType(e, FILES)) {
        e.preventDefault()
        e.stopPropagation()
        const paths = droppedPaths(e)
        if (paths.length) onFolders(paths)
        else toast('Suelta carpetas del disco (desde Finder)', 'error')
      }
    }
  })

  if (slot === 'rail') {
    return (
      <nav aria-label="Secciones" className="flex w-[52px] flex-none flex-col items-center gap-2 pt-2 pb-3">
        <RailButton
          label="Proyectos"
          active={rail === 'proyectos'}
          onClick={() => set(rail === 'proyectos' && sidebarCollapsed ? { sidebarCollapsed: false } : { rail: 'proyectos' })}
        >
          <Folder size={18} strokeWidth={1.8} />
        </RailButton>
        <RailButton label="Estado git de los proyectos" active={rail === 'cambios'} onClick={() => set({ rail: 'cambios' })}>
          <GitBranch size={18} strokeWidth={1.8} />
          {anyDirty && (
            <span aria-hidden className="absolute top-1.5 right-1.5 size-[7px] rounded-full border-[1.5px] border-panel bg-warn" />
          )}
        </RailButton>
        <RailButton label="Buscar en todos los proyectos" active={rail === 'buscar'} onClick={() => set({ rail: 'buscar' })}>
          <Search size={18} strokeWidth={1.8} />
        </RailButton>
        <span className="flex-1" />
        <RailButton label="Ajustes (⌘,)" active={settings != null} onClick={() => set({ settings: 'general' })}>
          <SlidersHorizontal size={18} strokeWidth={1.8} />
        </RailButton>
      </nav>
    )
  }

  const dropRing = (key: string): string => (dropOn === key ? 'bg-sel-soft outline-1 -outline-offset-1 outline-focus' : '')

  return (
    <aside aria-label="Mis Proyectos" className="relative flex w-[286px] flex-none flex-col overflow-hidden rounded-tl-[12px] border-t border-l border-line bg-sidebar">
      <div className="flex flex-none items-center gap-1 px-3 pt-3 pb-2.5 pl-4">
        <span className="flex-1 text-[17px] font-semibold tracking-tight">Mis Proyectos</span>
        <button
          type="button"
          aria-label="Volver a escanear"
          title="Volver a escanear"
          onClick={() => scan.mutate()}
          disabled={scan.isPending}
          className="flex size-7 items-center justify-center rounded-[7px] border-0 bg-transparent text-sub hover:bg-hover"
        >
          <RefreshCw size={14} strokeWidth={1.8} className={scan.isPending ? 'animate-spin' : ''} />
        </button>
        <button
          type="button"
          aria-label="Filtrar y ordenar"
          title="Filtrar y ordenar"
          aria-expanded={showFilter}
          onClick={() => setShowFilter(!showFilter)}
          className={`flex size-7 items-center justify-center rounded-[7px] border-0 text-sub ${
            showFilter || view !== 'todos' ? 'bg-sel' : 'bg-transparent hover:bg-hover'
          }`}
        >
          <ListFilter size={15} strokeWidth={1.8} />
        </button>
      </div>
      <div className="flex-none px-3 pb-2">
        <input
          aria-label="Buscar proyecto"
          placeholder="Buscar proyecto"
          value={q}
          onChange={(e) => set({ q: e.target.value })}
          className="w-full rounded-lg border border-field bg-card px-2.5 py-[7px] text-[13px] outline-none placeholder:text-muted focus:border-focus"
        />
      </div>
      <div className="relative flex-none px-2 pb-1.5">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={addMenu}
          onClick={() => setAddMenu(!addMenu)}
          className={`flex w-full items-center gap-2 rounded-[7px] border-0 px-2 py-[7px] text-left text-[13px] font-medium ${
            addMenu ? 'bg-sel' : 'bg-transparent hover:bg-hover'
          }`}
        >
          <Plus size={15} strokeWidth={1.8} />
          Agregar
        </button>
        {addMenu && <AddMenu onClose={() => setAddMenu(false)} onPick={(m) => set({ adding: m })} />}
      </div>

      {filtering ? (
        // Al buscar o filtrar: resultados de todos los entornos a la vez.
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line-soft px-2 pb-3">
          <div className="px-2 pt-2.5 pb-1 text-[12px] font-medium text-muted">Resultados · {visible.length}</div>
          {envs.map((g) => {
            const items = visible.filter((p) => p.groupName === g.name)
            if (!items.length) return null
            return (
              <div key={g.name}>
                <div className="flex items-center gap-[7px] px-2 pt-2 pb-0.5 text-[11.5px] font-bold tracking-[.06em] text-muted uppercase">
                  <Dot color={g.color} />
                  {g.name}
                </div>
                {items.map((p) => (
                  <Row key={p.id} p={p} onMenu={openProjMenu} />
                ))}
              </div>
            )
          })}
          {visible.some(isLoose) && (
            <div>
              <div className="px-2 pt-2 pb-0.5 text-[11.5px] font-bold tracking-[.06em] text-muted uppercase">Sin entorno</div>
              {visible.filter(isLoose).map((p) => (
                <Row key={p.id} p={p} onMenu={openProjMenu} />
              ))}
            </div>
          )}
          {visible.length === 0 && (
            <div className="px-2 py-3.5 text-[12.5px] leading-normal text-muted">Ningún proyecto coincide con el filtro.</div>
          )}
        </div>
      ) : (
        // Acordeón: Proyectos arriba (solo si tiene algo) y los entornos apilados abajo; la sección
        // abierta ocupa el alto. Soltar una carpeta fuera de un entorno crea uno nuevo.
        <div
          className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${showProjects ? '' : dropRing('')}`}
          {...dropProps(
            '',
            (paths) => importFolders.mutate({ paths, group: null }),
            (id) => moveProject(id, '')
          )}
        >
          {showProjects && (
          <section
            aria-label="Proyectos"
            className={`flex flex-col ${open == null ? 'min-h-[120px] flex-1' : 'flex-none'} ${dropRing('')}`}
            {...dropProps(
              '',
              (paths) => importFolders.mutate({ paths, group: null }),
              (id) => moveProject(id, '')
            )}
          >
            <SectionHeader label="Proyectos" open={open == null} count={pinned.length + loose.length} onToggle={() => set({ envOpen: null })} />
            {open == null && (
              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {pinned.length > 0 && (
                  <>
                    <div className="px-2 pt-1.5 pb-1 text-[12px] font-medium text-muted">Fijados</div>
                    {pinned.map((p) => (
                      <Row key={p.id} p={p} color={color(p.groupName)} shortcut={shortcuts.get(p.id)} onMenu={openProjMenu} />
                    ))}
                  </>
                )}
                {loose.length > 0 && (
                  <>
                    <div className="px-2 pt-2.5 pb-1 text-[12px] font-medium text-muted">Sin entorno</div>
                    {loose.map((p) => (
                      <Row key={p.id} p={p} onMenu={openProjMenu} />
                    ))}
                  </>
                )}
                {!pinned.length && !loose.length && (
                  <div className="px-2 py-3 text-[12.5px] leading-normal text-muted">
                    {projects.length
                      ? 'Tus entornos están abajo. Arrastra aquí una carpeta desde Finder para crear un entorno enlazado a ella.'
                      : 'Usa «Agregar» para crear tu primer entorno, o arrastra aquí una carpeta desde Finder.'}
                  </div>
                )}
              </div>
            )}
          </section>
          )}

          {envs.map((g) => {
            const items = visible.filter((p) => p.groupName === g.name)
            const isOpen = open === g.name
            return (
              <section
                key={g.name}
                aria-label={`Entorno ${g.name}`}
                className={`flex flex-col ${isOpen ? 'min-h-[160px] flex-1' : 'flex-none'} ${dropRing(g.name)}`}
                {...dropProps(
                  g.name,
                  (paths) => importFolders.mutate({ paths, group: g.name }),
                  (id) => moveProject(id, g.name)
                )}
              >
                <SectionHeader
                  label={g.name}
                  color={g.color}
                  open={isOpen}
                  count={items.length}
                  onToggle={() => set({ envOpen: isOpen ? null : g.name })}
                  onMenu={(x, y) => setMenu({ name: g.name, x, y })}
                  actions={
                    <>
                      <button type="button" aria-label={`Agregar proyectos a ${g.name}`} title="Agregar proyectos" onClick={() => pickInto(g.name)} className={iconBtn}>
                        <FolderPlus size={14} strokeWidth={1.8} />
                      </button>
                      <button
                        type="button"
                        aria-label={`Opciones de ${g.name}`}
                        title="Opciones"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect()
                          setMenu({ name: g.name, x: r.right, y: r.bottom + 2 })
                        }}
                        className={iconBtn}
                      >
                        <MoreHorizontal size={14} strokeWidth={1.8} />
                      </button>
                    </>
                  }
                />
                {isOpen && (
                  <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
                    {items.map((p) => (
                      <ProjectFolder key={p.id} p={p} sessions={sessionsOf(p.id)} running={running} onMenu={openProjMenu} />
                    ))}
                    {!items.length && (
                      <div className="px-3 pt-3 pb-1 text-[12.5px] leading-normal text-muted">
                        Sin proyectos todavía. Elige carpetas o arrástralas aquí desde Finder.
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => pickInto(g.name)}
                      className="mt-0.5 flex w-full items-center gap-2 rounded-[7px] border-0 bg-transparent py-1.5 pr-2 pl-2 text-left text-[12.5px] text-muted hover:bg-hover hover:text-ink"
                    >
                      <Plus size={14} strokeWidth={1.8} aria-hidden className="flex-none" />
                      Agregar proyectos
                    </button>
                  </div>
                )}
              </section>
            )
          })}
          {!showProjects && open == null && (
            <div className="flex flex-1 items-end px-4 pt-6 pb-4 text-[12px] leading-normal text-muted">
              Abre un entorno, o arrastra aquí una carpeta desde Finder para crear otro.
            </div>
          )}
        </div>
      )}

      {importFolders.isPending && (
        <div className="flex-none border-t border-line-soft px-4 py-2 text-[12px] text-muted">Importando carpetas…</div>
      )}

      {menu && groups.some((g) => g.name === menu.name) && (
        <EnvMenu
          g={groups.find((g) => g.name === menu.name)!}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onImport={() => pickInto(menu.name)}
          onRemove={() => setRemoving(menu.name)}
        />
      )}
      {projMenu &&
        (() => {
          const p = projects.find((x) => x.id === projMenu.id)
          return p ? (
            <ProjectMenu
              p={p}
              inEnv={!isLoose(p)}
              x={projMenu.x}
              y={projMenu.y}
              onClose={() => setProjMenu(null)}
              onLoose={() => moveProject(p.id, '')}
              onHide={() => void hideProject(p)}
            />
          ) : null
        })()}
      {addingTo && groups.some((g) => g.name === addingTo) && (
        <AddProjectsDialog group={groups.find((g) => g.name === addingTo)!} onClose={() => setAddingTo(null)} />
      )}
      {removing && groups.some((g) => g.name === removing) && (
        <RemoveGroupDialog
          group={groups.find((g) => g.name === removing)!}
          count={projects.filter((p) => p.groupName === removing).length}
          onClose={() => setRemoving(null)}
        />
      )}
      {showFilter && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setShowFilter(false)} />
          <div className="absolute top-[46px] right-2.5 z-20 flex w-[200px] flex-col gap-0.5 rounded-[10px] border border-field bg-card p-2 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]">
            <div className="px-2 py-1 text-[11.5px] font-medium text-muted">Mostrar</div>
            {VIEWS.map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => {
                  set({ view: v.id })
                  setShowFilter(false)
                }}
                className={`flex w-full items-center gap-2 rounded-md border-0 px-2 py-1.5 text-left text-[12.5px] ${
                  view === v.id ? 'bg-seg font-semibold' : 'bg-transparent hover:bg-hover'
                }`}
              >
                <span className="flex-1">{v.label}</span>
                <span className="font-mono text-[11px] font-medium text-muted">{projects.filter(v.test).length}</span>
              </button>
            ))}
            <div className="my-1.5 h-px bg-line-soft" />
            <div className="px-2 py-1 text-[11.5px] font-medium text-muted">Ordenar por</div>
            {SORTS.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  set({ sort: s.id })
                  setShowFilter(false)
                }}
                className={`w-full rounded-md border-0 px-2 py-1.5 text-left text-[12.5px] ${
                  sort === s.id ? 'bg-seg font-semibold' : 'bg-transparent hover:bg-hover'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </>
      )}
    </aside>
  )
}
