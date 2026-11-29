import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { CustomCommand, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { runCustomCommand, useCommandList } from '../lib/commands'
import { useCatalog } from '../lib/queries'
import { useStore, type GitIntent, type GitView, type Tab } from '../lib/store'
import { SETTINGS_SECTIONS } from './SettingsView'

const IS_MAC = /Mac/i.test(navigator.userAgent)

type GitAction = Extract<GitIntent, { kind: 'action' }>['action']

interface Item {
  id: string
  group: string
  label: string
  /** Texto secundario (también se busca, con menos peso). */
  hint?: string
  shortcut?: string
  /** Mantiene la paleta abierta (abre una subvista). */
  keep?: boolean
  run: () => void
}

/** Minúsculas y sin tildes, para comparar «Información» con «informacion». */
const norm = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()

const BOUNDARY = /[\s\-_/.·:()[\]]/

/**
 * Búsqueda difusa por subsecuencia: cada letra de la consulta debe aparecer en orden.
 * Puntúan más el comienzo del texto, los comienzos de palabra y las letras seguidas.
 * Devuelve null si no hay coincidencia.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = norm(query).replace(/\s+/g, '')
  if (!q) return 0
  const t = norm(text)
  let score = 0
  let ti = 0
  let prev = -2
  // ¿El resto de la consulta (desde qi) aún cabe en el texto a partir de start?
  const fits = (qi: number, start: number): boolean => {
    let j = start
    for (let k = qi; k < q.length; k++) {
      j = t.indexOf(q[k], j)
      if (j < 0) return false
      j++
    }
    return true
  }
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi]
    let found = -1
    // Preferir una letra seguida o un comienzo de palabra más adelante antes que la primera
    // aparición suelta, siempre que el resto de la consulta siga cabiendo.
    for (let i = ti; i < t.length; i++) {
      if (t[i] !== ch) continue
      if (found < 0) found = i
      if ((i === prev + 1 || i === 0 || BOUNDARY.test(t[i - 1])) && fits(qi + 1, i + 1)) {
        found = i
        break
      }
    }
    if (found < 0) return null
    let s = 1
    if (found === 0) s += 6
    else if (BOUNDARY.test(t[found - 1])) s += 4
    if (found === prev + 1) s += 3
    s -= Math.min(found - ti, 10) * 0.15
    score += s
    prev = found
    ti = found + 1
  }
  if (t.startsWith(q)) score += 8
  // Entre empates, los textos cortos ganan.
  return score - t.length * 0.01
}

function rank(items: Item[], query: string): Item[] {
  if (!query.trim()) return items
  const scored: { it: Item; s: number }[] = []
  for (const it of items) {
    const a = fuzzyScore(query, it.label)
    const b = it.hint ? fuzzyScore(query, it.hint) : null
    const c = fuzzyScore(query, `${it.group} ${it.label}`)
    const best = Math.max(a ?? -Infinity, b != null ? b * 0.5 : -Infinity, c != null ? c * 0.7 : -Infinity)
    if (best > -Infinity) scored.push({ it, s: best })
  }
  scored.sort((x, y) => y.s - x.s)
  // Se agrupan por categoría en el orden de su mejor resultado.
  const order: string[] = []
  for (const { it } of scored) if (!order.includes(it.group)) order.push(it.group)
  return order.flatMap((g) => scored.filter((x) => x.it.group === g).map((x) => x.it))
}

const TABS: { tab: Tab; label: string }[] = [
  { tab: 'agente', label: 'Agente' },
  { tab: 'terminal', label: 'Terminal' },
  { tab: 'git', label: 'Git' },
  { tab: 'info', label: 'Info' }
]

const VIEWS: { view: GitView; label: string }[] = [
  { view: 'cambios', label: 'Cambios' },
  { view: 'historial', label: 'Historial' },
  { view: 'grafo', label: 'Grafo' },
  { view: 'ramas', label: 'Ramas' },
  { view: 'stash', label: 'Stash' },
  { view: 'worktrees', label: 'Worktrees' },
  { view: 'submodulos', label: 'Submódulos' },
  { view: 'lfs', label: 'Git LFS' },
  { view: 'comparar', label: 'Comparar' },
  { view: 'remotos', label: 'Remotos' },
  { view: 'actividad', label: 'Actividad' }
]

const ACTIONS: { action: GitAction; label: string; hint?: string; shortcut?: string }[] = [
  // ⌘L / ⌘⇧L / ⌘B solo existen con ⌘ (GitTab y App miran metaKey).
  { action: 'fetch', label: 'Fetch', hint: 'Traer cambios de los remotos', shortcut: IS_MAC ? '⌘L' : undefined },
  { action: 'pull', label: 'Pull', hint: 'Traer e integrar la rama remota', shortcut: IS_MAC ? '⌘⇧L' : undefined },
  { action: 'push', label: 'Push', hint: 'Enviar la rama al remoto' },
  { action: 'commitFocus', label: 'Escribir mensaje de commit', hint: 'Ir a la caja de commit' },
  { action: 'compose', label: 'Dividir cambios en commits…', hint: 'Repartir lo pendiente en varios commits' },
  { action: 'review', label: 'Revisar con IA antes del push…', hint: 'Hallazgos de los commits que aún no están en la base' },
  { action: 'prText', label: 'Crear PR con texto de IA…' },
  { action: 'undo', label: 'Deshacer última acción git' },
  { action: 'redo', label: 'Rehacer acción git' }
]

const SCOPE: Record<CustomCommand['scope'], string> = {
  global: 'global',
  group: 'grupo',
  project: 'proyecto',
  repo: 'repo'
}

function PaletteBody({ onClose }: { onClose: (restore: boolean) => void }) {
  const { data } = useCatalog()
  const selectedId = useStore((s) => s.selectedId)
  const theme = useStore((s) => s.theme)
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed)
  const projects = useMemo(() => data?.projects ?? [], [data])
  const selected: Project | null = projects.find((p) => p.id === selectedId) ?? null
  const commands = useCommandList(selectedId)
  const [mode, setMode] = useState<'root' | 'branches'>('root')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  const branches = useQuery({
    queryKey: ['git', selected?.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: selected!.id }),
    enabled: mode === 'branches' && !!selected?.hasGit
  })

  useEffect(() => input.current?.focus(), [mode])

  const items = useMemo<Item[]>(() => {
    const st = useStore.getState()
    if (mode === 'branches') {
      if (!selected) return []
      return (branches.data ?? []).map((b) => ({
        id: `branch:${b}`,
        group: 'Ramas locales',
        label: b,
        hint: b === selected.branch ? 'rama actual' : undefined,
        run: () => {
          // El campo extra lo lee GitToolbar; sin él solo abre el menú de ramas.
          const intent: GitIntent = { kind: 'action', action: 'switchBranch', branch: b }
          st.openGit(selected.id, intent)
        }
      }))
    }
    const out: Item[] = []
    if (selected) {
      const p = selected
      for (const t of TABS)
        out.push({ id: `tab:${t.tab}`, group: p.name, label: `Pestaña ${t.label}`, run: () => st.select(p.id, t.tab) })
      if (p.hasGit) {
        for (const v of VIEWS)
          out.push({ id: `view:${v.view}`, group: `Git · ${p.name}`, label: `Git: ${v.label}`, run: () => st.openGit(p.id, { kind: 'view', view: v.view }) })
        for (const a of ACTIONS)
          out.push({
            id: `action:${a.action}`,
            group: `Git · ${p.name}`,
            label: a.label,
            hint: a.hint,
            shortcut: a.shortcut,
            run: () => {
              // La caja de commit solo existe en la vista Cambios.
              if (a.action === 'commitFocus' || a.action === 'compose') st.set({ gitView: 'cambios' })
              st.openGit(p.id, { kind: 'action', action: a.action })
            }
          })
        out.push({
          id: 'action:switchBranch',
          group: `Git · ${p.name}`,
          label: 'Cambiar a rama…',
          hint: p.branch ? `ahora en ${p.branch}` : undefined,
          keep: true,
          run: () => {
            setMode('branches')
            setQuery('')
            setActive(0)
          }
        })
      }
      for (const c of commands.data?.commands ?? [])
        out.push({
          id: `cmd:${c.scope}:${c.id ?? c.index}`,
          group: 'Comandos personalizados',
          label: c.name,
          hint: `${SCOPE[c.scope]} · ${c.command}`,
          run: () => {
            runCustomCommand(c, p).catch((e) => st.toast(errText(e), 'error'))
          }
        })
    }
    out.push(
      { id: 'g:env', group: 'Acciones', label: 'Nuevo entorno', run: () => st.set({ adding: 'entorno' }) },
      { id: 'g:add', group: 'Acciones', label: 'Agregar proyecto', run: () => st.set({ adding: 'proyecto' }) },
      { id: 'g:search', group: 'Acciones', label: 'Buscar en todos los proyectos', run: () => st.set({ rail: 'buscar' }) },
      { id: 'g:changes', group: 'Acciones', label: 'Estado git de todos los proyectos', run: () => st.set({ rail: 'cambios' }) },
      { id: 'g:settings', group: 'Acciones', label: 'Ajustes', run: () => st.set({ settings: 'general' }) },
      ...SETTINGS_SECTIONS.filter((x) => x.id !== 'general').map((x) => ({
        id: `g:settings:${x.id}`,
        group: 'Acciones',
        label: `Ajustes: ${x.label}`,
        run: () => st.set({ settings: x.id })
      })),
      {
        id: 'g:sidebar',
        group: 'Acciones',
        label: sidebarCollapsed ? 'Mostrar barra lateral' : 'Contraer barra lateral',
        shortcut: IS_MAC ? '⌘B' : undefined,
        run: () => st.set({ sidebarCollapsed: !useStore.getState().sidebarCollapsed })
      },
      ...(['light', 'dark', 'system'] as const).map((t) => ({
        id: `g:theme:${t}`,
        group: 'Acciones',
        label: `Tema: ${t === 'light' ? 'claro' : t === 'dark' ? 'oscuro' : 'del sistema'}`,
        hint: theme === t ? 'actual' : undefined,
        run: () => st.set({ theme: t })
      }))
    )
    for (const p of projects)
      out.push({
        id: `p:${p.id}`,
        group: 'Proyectos',
        label: p.name,
        hint: [p.groupName, p.branch].filter(Boolean).join(' · ') || undefined,
        run: () => st.select(p.id)
      })
    return out
  }, [mode, selected, projects, branches.data, commands.data, theme, sidebarCollapsed])

  const shown = useMemo(() => rank(items, query), [items, query])
  const idx = Math.min(active, Math.max(shown.length - 1, 0))

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-idx="${idx}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [idx])

  const exec = (it: Item | undefined): void => {
    if (!it) return
    if (!it.keep) onClose(false)
    it.run()
  }

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    // Nada de lo que se teclea aquí debe llegar a los atajos de las vistas de abajo.
    e.stopPropagation()
    if (e.key === 'Tab') {
      e.preventDefault()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive(shown.length ? (idx + 1) % shown.length : 0)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive(shown.length ? (idx - 1 + shown.length) % shown.length : 0)
    } else if (e.key === 'PageDown' || e.key === 'End') {
      e.preventDefault()
      setActive(e.key === 'End' ? shown.length - 1 : Math.min(idx + 8, shown.length - 1))
    } else if (e.key === 'PageUp' || e.key === 'Home') {
      e.preventDefault()
      setActive(e.key === 'Home' ? 0 : Math.max(idx - 8, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      exec(shown[idx])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (mode !== 'root') {
        setMode('root')
        setQuery('')
        setActive(0)
      } else onClose(true)
    } else if (e.key === 'Backspace' && !query && mode !== 'root') {
      e.preventDefault()
      setMode('root')
      setActive(0)
    }
  }

  const activeId = shown[idx] ? `palette-opt-${idx}` : undefined
  let lastGroup = ''

  return (
    <div className="fixed inset-0 z-[60] flex justify-center bg-[rgba(20,24,30,.32)] px-5 pt-[12vh]" onMouseDown={() => onClose(true)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Paleta de comandos"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex h-fit max-h-[70vh] w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-line bg-card text-ink shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="flex flex-none items-center gap-2 border-b border-line px-4 py-3">
          {mode === 'branches' ? (
            <button
              type="button"
              aria-label="Volver"
              onClick={() => {
                setMode('root')
                setQuery('')
                setActive(0)
              }}
              className="-ml-1 flex rounded-md border-0 bg-transparent p-0.5 text-muted hover:bg-hover focus-visible:outline-2 focus-visible:outline-focus"
            >
              <ChevronLeft size={16} />
            </button>
          ) : (
            <Search size={15} className="flex-none text-muted" aria-hidden />
          )}
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            aria-label={mode === 'branches' ? 'Buscar rama' : 'Buscar comando o proyecto'}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKey}
            placeholder={mode === 'branches' ? `Cambiar a rama en ${selected?.name ?? ''}…` : 'Busca un proyecto, una vista o una acción…'}
            spellCheck={false}
            className="min-w-0 flex-1 border-0 bg-transparent text-[14px] outline-none placeholder:text-muted"
          />
        </div>
        <div
          ref={list}
          id="palette-list"
          role="listbox"
          aria-label="Resultados"
          // El foco se queda siempre en el campo de búsqueda.
          onMouseDown={(e) => e.preventDefault()}
          className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {mode === 'branches' && branches.isLoading && <div className="px-3 py-2 text-[12.5px] text-muted">Cargando ramas…</div>}
          {mode === 'branches' && branches.error && <div className="px-3 py-2 text-[12.5px] text-danger">{errText(branches.error)}</div>}
          {shown.length === 0 && !(mode === 'branches' && branches.isLoading) && (
            <div className="px-3 py-2 text-[12.5px] text-muted">Sin resultados</div>
          )}
          {shown.map((it, i) => {
            const header = it.group !== lastGroup
            lastGroup = it.group
            return (
              <div key={it.id}>
                {header && (
                  <div role="presentation" className="px-2.5 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
                    {it.group}
                  </div>
                )}
                <div
                  id={`palette-opt-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === idx}
                  onMouseMove={() => i !== idx && setActive(i)}
                  onClick={() => exec(it)}
                  className={`flex cursor-default items-center gap-3 rounded-lg px-2.5 py-[7px] text-[12.5px] ${i === idx ? 'bg-seg' : ''}`}
                >
                  <span className={`min-w-0 shrink truncate ${mode === 'branches' ? 'font-mono' : ''}`}>{it.label}</span>
                  {it.hint && <span className="min-w-0 flex-1 basis-0 truncate text-[11.5px] text-muted">{it.hint}</span>}
                  {!it.hint && <span className="flex-1" />}
                  {it.shortcut && (
                    <kbd className="flex-none rounded border border-line bg-panel px-1.5 py-px font-sans text-[11px] text-sub">{it.shortcut}</kbd>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <div onMouseDown={(e) => e.preventDefault()} className="flex flex-none gap-3 border-t border-line px-4 py-2 text-[11px] text-muted">
          <span>↑↓ navegar</span>
          <span>↩ ejecutar</span>
          <span>esc {mode === 'root' ? 'cerrar' : 'volver'}</span>
        </div>
      </div>
    </div>
  )
}

/** Paleta de comandos (⌘K / ⌘P; Ctrl en Windows y Linux). No se abre desde una terminal. */
export default function CommandPalette() {
  const [open, setOpen] = useState(false)
  const restoreTo = useRef<HTMLElement | null>(null)
  const openRef = useRef(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      const k = e.key.toLowerCase()
      if (!mod || e.shiftKey || e.altKey || (k !== 'k' && k !== 'p')) return
      // En la terminal ⌘K/Ctrl+K y Ctrl+P son de la shell.
      if (e.target instanceof Element && e.target.closest('.xterm')) return
      e.preventDefault()
      if (openRef.current) {
        openRef.current = false
        setOpen(false)
        restoreTo.current?.focus()
        restoreTo.current = null
      } else {
        restoreTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        openRef.current = true
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  if (!open) return null
  return (
    <PaletteBody
      onClose={(restore) => {
        openRef.current = false
        setOpen(false)
        if (restore) restoreTo.current?.focus()
        restoreTo.current = null
      }}
    />
  )
}
