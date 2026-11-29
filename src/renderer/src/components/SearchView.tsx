import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Project, SearchCommit, SearchDone, SearchHits, SearchMatch } from '@shared/types'
import { errText, fmtAgo, fmtDate, rpc } from '../lib/api'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import { openProjectIn } from '../lib/editors'
import { queryClient } from '../lib/qc'
import { Button, Segmented } from './ui'
import { groupOptions } from '../lib/groups'

type Kind = 'grep' | 'commits'
type CommitMode = 'message' | 'author' | 'pickaxe'
type Scope = 'all' | 'group' | 'project'

const field =
  'rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

/** Parámetros con los que se lanzó una búsqueda (para resaltar y abrir resultados). */
interface Query {
  kind: Kind
  text: string
  regex: boolean
  ignoreCase: boolean
  rev: string
  mode: CommitMode
}

interface Run {
  id: string
  q: Query
  /** Proyectos que abarca (null mientras search.start no responde). */
  projects: number | null
  /** Resultados por proyecto en orden de llegada. */
  hits: SearchHits[]
  done: SearchDone | null
  error: string | null
}

/** Formulario y última búsqueda: sobreviven al desmontar la vista (p. ej. al abrir un resultado). */
interface Saved {
  kind: Kind
  text: string
  ignoreCase: boolean
  regex: boolean
  rev: string
  mode: CommitMode
  scope: Scope
  group: string
  run: Run | null
  closed: Record<number, boolean>
}
let saved: Saved = {
  kind: 'grep',
  text: '',
  ignoreCase: true,
  regex: false,
  rev: '',
  mode: 'message',
  scope: 'all',
  group: '',
  run: null,
  closed: {}
}

let seq = 0

/** Proyecto del catálogo en caché (para abrir el editor sin re-render). */
function projectById(id: number): Project | undefined {
  return queryClient.getQueryData<{ projects: Project[] }>(['catalog'])?.projects.find((x) => x.id === id)
}
const newId = (): string => `s${Date.now().toString(36)}-${++seq}`

/** Parte `text` en trozos marcando las coincidencias (sin innerHTML). Regex inválida → sin resaltar. */
function highlight(text: string, q: Query): ReactNode {
  if (!q.text) return text
  const ranges: [number, number][] = []
  // Con expresión regular no se resalta: una regex patológica congelaría la ventana.
  if (q.regex) return text
  {
    const hay = q.ignoreCase ? text.toLowerCase() : text
    const needle = q.ignoreCase ? q.text.toLowerCase() : q.text
    let i = hay.indexOf(needle)
    while (i >= 0 && ranges.length < 50) {
      ranges.push([i, i + needle.length])
      i = hay.indexOf(needle, i + needle.length)
    }
  }
  if (!ranges.length) return text
  const out: ReactNode[] = []
  let pos = 0
  ranges.forEach(([a, b], k) => {
    if (a > pos) out.push(text.slice(pos, a))
    out.push(
      <mark key={k} className="rounded-[3px] bg-warn/30 text-ink">
        {text.slice(a, b)}
      </mark>
    )
    pos = b
  })
  if (pos < text.length) out.push(text.slice(pos))
  return out
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex items-center gap-1.5 text-[12.5px] text-sub">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-ink" />
      {children}
    </label>
  )
}

/** Archivo con sus líneas coincidentes. */
function FileMatches({ projectId, file, matches, q }: { projectId: number; file: string; matches: SearchMatch[]; q: Query }) {
  return (
    <div className="border-t border-line-soft first:border-t-0">
      <div className="selectable truncate px-3.5 pt-2 pb-1 font-mono text-[12px] font-medium text-ink" title={file}>
        {file}
      </div>
      <ul className="m-0 list-none p-0 pb-1.5">
        {matches.map((m, i) => (
          <li key={`${m.line}-${i}`}>
            <button
              type="button"
              onClick={() => {
                // Sin revisión se buscó en el árbol de trabajo: se abre en el editor (que ve el disco).
                // Con revisión, Blame de esa revisión: los números de línea coinciden.
                if (q.rev) useStore.getState().openGit(projectId, { kind: 'file', file, line: m.line, rev: q.rev })
                else {
                  const p = projectById(projectId)
                  if (p) void openProjectIn(p, { file, line: m.line })
                }
              }}
              title={q.rev ? `Ver ${file} en ${q.rev}, línea ${m.line}` : `Abrir ${file} en el editor, línea ${m.line}`}
              className="flex w-full items-baseline gap-2.5 border-0 bg-transparent px-3.5 py-[3px] text-left hover:bg-hover focus-visible:bg-hover"
            >
              <span className="w-[5ch] flex-none text-right font-mono text-[11px] text-muted">{m.line}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] whitespace-pre text-sub">
                {highlight(m.text.length > 500 ? m.text.slice(0, 500) : m.text, q)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CommitHit({ projectId, c, q }: { projectId: number; c: SearchCommit; q: Query }) {
  return (
    <li>
      <button
        type="button"
        onClick={() => useStore.getState().openGit(projectId, { kind: 'commit', hash: c.hash })}
        className="flex w-full items-baseline gap-2.5 border-0 border-t border-line-soft bg-transparent px-3.5 py-[7px] text-left first:border-t-0 hover:bg-hover focus-visible:bg-hover"
      >
        <span className="flex-none font-mono text-[11.5px] text-muted">{c.short}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">
          {q.mode === 'message' ? highlight(c.subject || '(sin asunto)', q) : c.subject || '(sin asunto)'}
        </span>
        <span className="max-w-[180px] flex-none truncate text-[12px] text-sub" title={c.email}>
          {q.mode === 'author' ? highlight(c.author, q) : c.author}
        </span>
        <span className="w-[92px] flex-none text-right text-[11.5px] text-muted" title={fmtDate(c.date)}>
          {fmtAgo(c.date)}
        </span>
      </button>
    </li>
  )
}

function ProjectGroup({ h, q, open, onToggle }: { h: SearchHits; q: Query; open: boolean; onToggle: () => void }) {
  const count = q.kind === 'grep' ? (h.matches?.length ?? 0) : (h.commits?.length ?? 0)
  const files = useMemo(() => {
    const map = new Map<string, SearchMatch[]>()
    for (const m of h.matches ?? []) {
      const l = map.get(m.file)
      if (l) l.push(m)
      else map.set(m.file, [m])
    }
    return [...map]
  }, [h.matches])
  const bodyId = `search-${h.searchId}-${h.projectId}`
  return (
    <section className="overflow-hidden rounded-[10px] border border-line bg-card">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={bodyId}
        className="flex w-full items-center gap-2 border-0 bg-transparent px-3 py-2 text-left hover:bg-hover"
      >
        {open ? <ChevronDown size={14} className="text-muted" /> : <ChevronRight size={14} className="text-muted" />}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{h.projectName}</span>
        {h.truncated && <span className="flex-none text-[11.5px] text-warn-ink">resultados recortados</span>}
        {h.error ? (
          <span className="flex-none text-[11.5px] text-danger">error</span>
        ) : (
          <span className="flex-none rounded-full bg-seg px-2 py-[1px] text-[11.5px] text-sub">
            {count}
            {q.kind === 'grep' && files.length > 1 ? ` en ${files.length} archivos` : ''}
          </span>
        )}
      </button>
      {open && (
        <div id={bodyId} className="border-t border-line-soft">
          {h.error ? (
            <div className="selectable bg-danger-bg px-3.5 py-2 font-mono text-[11.5px] break-words whitespace-pre-wrap text-danger">
              {h.error}
            </div>
          ) : q.kind === 'grep' ? (
            files.map(([file, ms]) => <FileMatches key={file} projectId={h.projectId} file={file} matches={ms} q={q} />)
          ) : (
            <ul className="m-0 list-none p-0">
              {(h.commits ?? []).map((c) => (
                <CommitHit key={c.hash} projectId={h.projectId} c={c} q={q} />
              ))}
            </ul>
          )}
          {h.truncated && (
            <div className="border-t border-line-soft px-3.5 py-1.5 text-[11.5px] text-warn-ink">
              {q.kind === 'grep'
                ? 'Se muestran las primeras coincidencias de este proyecto (máx. 20 por archivo y 200 por proyecto).'
                : 'Se muestran los 50 commits más recientes de este proyecto.'}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

/** Búsqueda entre proyectos: código (git grep) y commits (mensaje, autor o contenido). */
export default function SearchView() {
  const { data } = useCatalog()
  const selectedId = useStore((s) => s.selectedId)
  const groups = data?.groups ?? []
  const current = data?.projects.find((p) => p.id === selectedId) ?? null

  const [kind, setKind] = useState<Kind>(saved.kind)
  const [text, setText] = useState(saved.text)
  const [ignoreCase, setIgnoreCase] = useState(saved.ignoreCase)
  const [regex, setRegex] = useState(saved.regex)
  const [rev, setRev] = useState(saved.rev)
  const [mode, setMode] = useState<CommitMode>(saved.mode)
  const [scope, setScope] = useState<Scope>(saved.scope)
  const [group, setGroup] = useState(saved.group)
  // Una búsqueda que seguía en curso al salir se canceló: se restaura como cancelada.
  const [run, setRun] = useState<Run | null>(() => {
    const r = saved.run
    if (!r || r.done || r.error) return r
    const total = r.hits.reduce((n, h) => n + (h.matches?.length ?? h.commits?.length ?? 0), 0)
    return { ...r, done: { searchId: r.id, total, cancelled: true } }
  })
  const [closed, setClosed] = useState<Record<number, boolean>>(saved.closed)
  const runRef = useRef<Run | null>(null)
  runRef.current = run
  saved = { kind, text, ignoreCase, regex, rev, mode, scope, group, run, closed }

  // Si el grupo elegido deja de existir (o aún no hay ninguno), usa el primero.
  useEffect(() => {
    if (groups.length && !groups.some((g) => g.name === group)) setGroup(groups[0]!.name)
  }, [groups, group])
  useEffect(() => {
    if (scope === 'project' && !current) setScope('all')
  }, [scope, current])

  // Eventos del motor: solo los de la búsqueda vigente.
  useEffect(() => {
    const off = window.kerbero.onEvent((ev) => {
      if (ev.method !== 'search.hits' && ev.method !== 'search.done') return
      const p = ev.params as { searchId?: string }
      setRun((r) => {
        if (!r || r.id !== p.searchId) return r
        if (ev.method === 'search.hits') return { ...r, hits: [...r.hits, ev.params as SearchHits] }
        return { ...r, done: ev.params as SearchDone }
      })
    })
    return off
  }, [])

  // Al salir de la vista, cancela la búsqueda en curso.
  useEffect(
    () => () => {
      const r = runRef.current
      if (r && !r.done && !r.error) void rpc('search.cancel', { searchId: r.id }).catch(() => {})
    },
    []
  )

  const running = !!run && !run.done && !run.error

  const cancel = (): void => {
    if (run && running) void rpc('search.cancel', { searchId: run.id }).catch(() => {})
  }

  const start = async (): Promise<void> => {
    const t = text.trim()
    if (!t) return
    if (scope === 'group' && !group) return
    cancel()
    const q: Query = { kind, text: t, regex, ignoreCase, rev: rev.trim(), mode }
    const id = newId()
    setClosed({})
    setRun({ id, q, projects: null, hits: [], done: null, error: null })
    const params: Record<string, unknown> = { searchId: id, kind, text: t, regex, ignoreCase, scope }
    if (kind === 'grep' && q.rev) params.rev = q.rev
    if (kind === 'commits') params.mode = mode
    if (scope === 'group') params.group = group
    if (scope === 'project' && current) params.projectId = current.id
    try {
      const r = await rpc<{ projects: number }>('search.start', params)
      setRun((cur) => {
        if (!cur || cur.id !== id) return cur
        // Sin proyectos que buscar puede que no llegue ningún evento: se da por terminada.
        const done = cur.done ?? (r.projects === 0 ? { searchId: id, total: 0, cancelled: false } : null)
        return { ...cur, projects: r.projects, done }
      })
    } catch (e) {
      setRun((cur) => (cur && cur.id === id ? { ...cur, error: errText(e) } : cur))
    }
  }

  const q = run?.q
  const count = (h: SearchHits): number => (q?.kind === 'grep' ? (h.matches?.length ?? 0) : (h.commits?.length ?? 0))
  const total = run ? (run.done?.total ?? run.hits.reduce((n, h) => n + count(h), 0)) : 0
  const shown = run ? run.hits.filter((h) => h.error || count(h) > 0) : []
  const errors = run ? run.hits.filter((h) => h.error).length : 0
  const unit = q?.kind === 'grep' ? (total === 1 ? 'coincidencia' : 'coincidencias') : total === 1 ? 'commit' : 'commits'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center gap-3 border-b border-line-soft px-[22px] text-[14px] font-semibold">
        <span className="flex-1">Buscar en los proyectos</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-[22px]">
        <div className="mx-auto flex max-w-[960px] flex-col gap-3.5">
          <form
            role="search"
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              void start()
            }}
          >
            <Segmented<Kind>
              value={kind}
              onChange={setKind}
              options={[
                { value: 'grep', label: 'Código' },
                { value: 'commits', label: 'Commits' }
              ]}
            />
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search size={14} aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
                <input
                  autoFocus
                  type="search"
                  aria-label={kind === 'grep' ? 'Texto a buscar en el código' : 'Texto a buscar en los commits'}
                  value={text}
                  spellCheck={false}
                  placeholder={
                    kind === 'grep'
                      ? 'Buscar en el código…'
                      : mode === 'author'
                        ? 'Nombre o correo del autor…'
                        : mode === 'pickaxe'
                          ? 'Texto añadido o quitado en el código…'
                          : 'Buscar en los mensajes…'
                  }
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && running) {
                      e.preventDefault()
                      cancel()
                    }
                  }}
                  className={`${field} w-full py-[8px] pl-8 font-mono`}
                />
              </div>
              {running ? (
                <Button onClick={cancel}>Cancelar</Button>
              ) : (
                <Button type="submit" variant="primary" disabled={!text.trim() || (scope === 'group' && !group)}>
                  Buscar
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Check checked={ignoreCase} onChange={setIgnoreCase}>
                Ignorar mayúsculas
              </Check>
              <Check checked={regex} onChange={setRegex}>
                Expresión regular
              </Check>
              {kind === 'grep' ? (
                <label className="flex items-center gap-2 text-[12.5px] text-sub">
                  Revisión
                  <input
                    value={rev}
                    spellCheck={false}
                    placeholder="árbol de trabajo"
                    onChange={(e) => setRev(e.target.value)}
                    className={`${field} w-[160px] font-mono`}
                  />
                </label>
              ) : (
                <label className="flex items-center gap-2 text-[12.5px] text-sub">
                  Buscar en
                  <select value={mode} onChange={(e) => setMode(e.target.value as CommitMode)} className={field}>
                    <option value="message">Mensaje</option>
                    <option value="author">Autor</option>
                    <option value="pickaxe">Contenido (pickaxe)</option>
                  </select>
                </label>
              )}
              <label className="ml-auto flex items-center gap-2 text-[12.5px] text-sub">
                Ámbito
                <select value={scope} onChange={(e) => setScope(e.target.value as Scope)} className={field}>
                  <option value="all">Todos los proyectos</option>
                  <option value="group" disabled={!groups.length}>
                    Grupo
                  </option>
                  {current && <option value="project">Proyecto actual ({current.name})</option>}
                </select>
              </label>
              {scope === 'group' && (
                <select aria-label="Grupo" value={group} onChange={(e) => setGroup(e.target.value)} className={field}>
                  {groupOptions(groups).map((g) => (
                    <option key={g.name} value={g.name}>
                      {g.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </form>

          {run && (
            <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-sub">
              {run.error ? (
                <span className="text-danger">No se pudo buscar: {run.error}</span>
              ) : running ? (
                <span>
                  Buscando…{' '}
                  {run.projects != null ? `${Math.min(run.hits.length, run.projects)} de ${run.projects} proyectos` : ''}
                  {total > 0 ? ` · ${total} ${unit}` : ''}
                </span>
              ) : (
                <span>
                  {run.done?.cancelled ? 'Búsqueda cancelada · ' : ''}
                  {total} {unit}
                  {shown.length ? ` en ${shown.filter((h) => !h.error).length} proyecto(s)` : ''}
                  {run.projects != null ? ` · ${run.projects} proyecto(s) revisados` : ''}
                </span>
              )}
              {errors > 0 && <span className="text-danger">{errors} con error</span>}
            </div>
          )}

          {run?.done?.capped && (
            <div className="rounded-[10px] border border-line bg-panel px-3.5 py-2 text-[12.5px] text-warn-ink">
              Se alcanzó el límite de 2000 resultados; afina la búsqueda para ver el resto.
            </div>
          )}

          {run && !running && !run.error && run.done && !run.done.cancelled && total === 0 && errors === 0 && (
            <div className="py-10 text-center text-[13px] text-muted">
              {run.projects === 0 ? 'No hay proyectos con git en este ámbito.' : 'Sin resultados.'}
            </div>
          )}

          {q &&
            shown.map((h) => (
              <ProjectGroup
                key={h.projectId}
                h={h}
                q={q}
                open={!closed[h.projectId]}
                onToggle={() => setClosed((c) => ({ ...c, [h.projectId]: !c[h.projectId] }))}
              />
            ))}

          {!run && (
            <div className="py-10 text-center text-[13px] text-muted">
              {kind === 'grep'
                ? 'Busca texto en el código de todos tus repos con git grep.'
                : 'Busca commits por mensaje, autor o por el código que añadieron o quitaron.'}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
