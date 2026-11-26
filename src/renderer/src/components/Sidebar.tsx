import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Folder, GitBranch, ListFilter, Plus, RefreshCw, Search, SlidersHorizontal } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { AgentSession, Project } from '@shared/types'
import { rpc } from '../lib/api'
import { useAgentSessions, useCatalog, useScan } from '../lib/queries'
import { pinnedShortcutMap } from '../lib/shortcuts'
import { type Sort, type View, useStore } from '../lib/store'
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

function Row({
  p,
  color,
  indent,
  sessions = [],
  shortcut
}: {
  p: Project
  color?: string
  indent: boolean
  sessions?: AgentSession[]
  /** Número del atajo ⌘N (solo en Fijados). */
  shortcut?: number
}) {
  const { selectedId, rail, tab, agentSession, select, set } = useStore()
  const on = rail === 'proyectos' && selectedId === p.id
  return (
    <>
    <button
      type="button"
      onClick={() => select(p.id)}
      title={p.path}
      className={`flex w-full items-center gap-2 rounded-[7px] border-0 py-1.5 pr-2 text-left ${
        indent ? 'pl-[34px]' : 'pl-2'
      } ${on ? 'bg-sel' : 'bg-transparent hover:bg-hover'}`}
    >
      {color && <Dot color={color} />}
      <span
        className={`min-w-0 flex-1 truncate text-[13px] ${on ? 'font-semibold' : ''} ${
          p.status === 'archivado' || p.missing ? 'text-muted' : 'text-ink'
        }`}
      >
        {p.name}
        {p.relPath && (
          <span className="ml-1.5 text-[11.5px] font-normal text-muted">{p.relPath.split('/').pop()}</span>
        )}
      </span>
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
      {p.dirtyCount > 0 && (
        <span role="img" aria-label="sin commitear" className="size-[7px] flex-none rounded-full bg-warn" />
      )}
      {shortcut != null && (
        <kbd
          aria-label={`Atajo Comando ${shortcut}`}
          title={`⌘${shortcut} abre este proyecto`}
          className="flex-none font-sans text-[11px] text-muted"
        >
          ⌘{shortcut}
        </kbd>
      )}
    </button>
    {sessions.map((se) => (
      <button
        key={se.id}
        type="button"
        title={se.title}
        onClick={() => {
          set({ agentSession: { ...agentSession, [p.id]: se.id } })
          select(p.id, 'agente')
        }}
        className={`block w-full truncate rounded-[7px] border-0 py-[5px] pr-2 pl-[46px] text-left text-[12.5px] text-ink-2 ${
          on && tab === 'agente' && agentSession[p.id] === se.id ? 'bg-sel-soft' : 'bg-transparent hover:bg-hover'
        }`}
      >
        {se.title}
      </button>
    ))}
    </>
  )
}

/** `rail`: columna de iconos, siempre visible. `list`: panel de proyectos, se oculta al contraer. */
export default function Sidebar({ slot }: { slot: 'rail' | 'list' }) {
  const { data } = useCatalog()
  const scan = useScan()
  const agent = useAgentSessions()
  const { rail, view, sort, q, collapsed, sidebarCollapsed, set, toggleGroup } = useStore()
  const [showFilter, setShowFilter] = useState(false)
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

  const filtering = !!query || view !== 'todos'
  const pinned = visible.filter((p) => p.pinned)
  const shortcuts = useMemo(() => pinnedShortcutMap(projects, sort), [projects, sort])
  const anyDirty = projects.some(needsGit)
  const color = (g: string): string => groups.find((x) => x.name === g)?.color ?? '#636b78'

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
        <RailButton label="Ajustes" active={rail === 'ajustes'} onClick={() => set({ rail: 'ajustes' })}>
          <SlidersHorizontal size={18} strokeWidth={1.8} />
        </RailButton>
      </nav>
    )
  }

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
          <div className="flex-none px-2 pb-1.5">
            <button
              type="button"
              onClick={() => set({ adding: true })}
              className="flex w-full items-center gap-2 rounded-[7px] border-0 bg-transparent px-2 py-[7px] text-left text-[13px] font-medium hover:bg-hover"
            >
              <Plus size={15} strokeWidth={1.8} />
              Agregar proyecto
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {pinned.length > 0 && (
              <>
                <div className="px-2 pt-2.5 pb-1 text-[12px] font-medium text-muted">Fijados</div>
                {pinned.map((p) => (
                  <Row key={p.id} p={p} color={color(p.groupName)} indent={false} shortcut={shortcuts.get(p.id)} />
                ))}
              </>
            )}
            <div className="px-2 pt-3.5 pb-1 text-[12px] font-medium text-muted">Proyectos · {visible.length}</div>
            {groups.map((g) => {
              const items = visible.filter((p) => p.groupName === g.name)
              if (!items.length) return null
              const open = filtering || !collapsed[g.name]
              return (
                <div key={g.name}>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggleGroup(g.name)}
                    className="flex w-full items-center gap-[7px] rounded-[7px] border-0 bg-transparent px-2 py-1.5 text-left hover:bg-hover"
                  >
                    <ChevronRight
                      size={11}
                      strokeWidth={2.4}
                      className={`flex-none text-muted transition-transform ${open ? 'rotate-90' : ''}`}
                    />
                    <Dot color={g.color} />
                    <span className="flex-1 truncate text-[12.5px] font-semibold tracking-[.01em]">{g.name}</span>
                    <span className="font-mono text-[11.5px] font-medium text-muted">{items.length}</span>
                  </button>
                  {open &&
                    items.map((p) => (
                      <Row
                        key={p.id}
                        p={p}
                        indent
                        sessions={(agent.data?.sessions ?? []).filter((x) => x.projectId === p.id).slice(0, 5)}
                      />
                    ))}
                </div>
              )
            })}
            {visible.length === 0 && (
              <div className="px-2 py-3.5 text-[12.5px] leading-normal text-muted">
                {projects.length ? 'Ningún proyecto coincide con el filtro.' : 'Todavía no hay proyectos.'}
              </div>
            )}
          </div>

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
