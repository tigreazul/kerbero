import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  GitBranch,
  GitMerge,
  History,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Undo2,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import type { ChangedFile, CommitDetail, GitStatus, LogEntry, LogQuery, Project, ReflogEntry, SigStatus, TreeEntry } from '@shared/types'
import { errText, fmtAgo, fmtDate, rpc } from '../lib/api'
import { useDiffPrefs } from '../lib/diff'
import { useStore } from '../lib/store'
import AiExplainDialog from './AiExplainDialog'
import DiffViewer from './DiffViewer'
import { fmtSize } from './GitChanges'
import type { RunGit } from './GitToolbar'
import { Avatar, Button, Segmented } from './ui'

type Props = {
  p: Project
  run: RunGit
  busy: boolean
  onOpenFile: (file: string, rev?: string) => void
  onCompare: (a: string, b?: string) => void
  /** Commit a mostrar (p. ej. desde la vista de un archivo); `n` cambia en cada pedido. */
  focus?: { hash: string; n: number } | null
}

type SearchMode = 'grep' | 'author' | 'text' | 'file'

const ROW = 44
const PAGE = 200
const OVERSCAN = 12

const MODE_LABEL: Record<SearchMode, string> = {
  grep: 'Mensaje',
  author: 'Autor',
  text: 'Contenido (-S)',
  file: 'Archivo'
}

const STATUS_LABEL: Record<string, string> = {
  A: 'agregado', M: 'modificado', D: 'eliminado', R: 'renombrado', C: 'copiado', T: 'cambio de tipo'
}

const statusColor = (s: string): string =>
  s === 'A' || s === 'C' ? 'text-ok' : s === 'D' ? 'text-danger' : s === 'R' ? 'text-link' : 'text-warn-ink'

const fmtTime = (ts: number): string => {
  const d = new Date(ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const fmtFull = (ts: number): string => `${fmtDate(ts)}, ${fmtTime(ts)}`

const baseName = (path: string): string => path.split('/').pop() ?? path

// ───────────────────────── refs ─────────────────────────

type RefKind = 'head' | 'local' | 'remote' | 'tag'
interface RefChip {
  kind: RefKind
  name: string
}

/** Convierte las decoraciones de git ('HEAD -> main', 'tag: v1', 'origin/main') en chips. */
function parseRefs(refs: string[], locals: Set<string>): RefChip[] {
  const out: RefChip[] = []
  for (const r of refs) {
    if (r.startsWith('HEAD -> ')) {
      out.push({ kind: 'head', name: 'HEAD' }, { kind: 'local', name: r.slice(8) })
    } else if (r === 'HEAD') {
      out.push({ kind: 'head', name: 'HEAD' })
    } else if (r.startsWith('tag: ')) {
      out.push({ kind: 'tag', name: r.slice(5) })
    } else if (locals.has(r) || !r.includes('/')) {
      out.push({ kind: 'local', name: r })
    } else {
      out.push({ kind: 'remote', name: r })
    }
  }
  return out
}

const CHIP_STYLE: Record<RefKind, string> = {
  head: 'border-primary bg-primary text-primary-ink',
  local: 'border-ok-line bg-ok-bg text-ok',
  remote: 'border-line-strong bg-seg text-sub',
  tag: 'border-warn bg-card text-warn-ink'
}

function Chip({ c }: { c: RefChip }) {
  return (
    <span
      title={c.kind === 'tag' ? `tag: ${c.name}` : c.kind === 'remote' ? `remota: ${c.name}` : c.name}
      className={`inline-flex max-w-[160px] flex-none items-center truncate rounded-[5px] border px-1.5 py-px font-mono text-[10.5px] leading-[15px] ${CHIP_STYLE[c.kind]}`}
    >
      {c.kind === 'tag' && 'tag: '}
      {c.name}
    </span>
  )
}

function SigBadge({ sig, signer, compact }: { sig: SigStatus; signer?: string | null; compact?: boolean }) {
  if (!sig || sig === 'N') return null
  const good = sig === 'G'
  const bad = sig === 'B' || sig === 'E' || sig === 'R'
  const label = good ? 'Firma verificada' : bad ? 'Firma con problema' : 'Firma sin confianza o caducada'
  const cls = good ? 'border-ok-line bg-ok-bg text-ok' : bad ? 'border-danger-line bg-danger-bg text-danger' : 'border-line-strong bg-seg text-warn-ink'
  const Icon = good ? ShieldCheck : ShieldAlert
  const title = signer ? `${label} · ${signer}` : label
  if (compact) {
    return (
      <span title={title} aria-label={title} className={`inline-flex flex-none items-center ${good ? 'text-ok' : bad ? 'text-danger' : 'text-warn-ink'}`}>
        <Icon size={12} />
      </span>
    )
  }
  return (
    <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11.5px] ${cls}`}>
      <Icon size={12} />
      {label}
      {signer && <span className="text-muted">· {signer}</span>}
    </span>
  )
}

// ───────────────────────── menús y utilidades ─────────────────────────

function Popover({ onClose, children, className = 'top-9 right-0 w-72' }: { onClose: () => void; children: ReactNode; className?: string }) {
  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div
        role="menu"
        className={`absolute z-20 rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)] ${className}`}
      >
        {children}
      </div>
    </>
  )
}

function MenuItem({ children, hint, onClick, danger }: { children: ReactNode; hint?: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`block w-full rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] hover:bg-hover ${danger ? 'text-danger' : ''}`}
    >
      {children}
      {hint && <span className="mt-0.5 block text-[11.5px] text-muted">{hint}</span>}
    </button>
  )
}

const RESET_MODES: { mode: 'soft' | 'mixed' | 'hard'; label: string; hint: string }[] = [
  { mode: 'soft', label: 'Soft', hint: 'Mueve la rama; los cambios quedan preparados.' },
  { mode: 'mixed', label: 'Mixed', hint: 'Mueve la rama; los cambios quedan sin preparar en tu disco.' },
  { mode: 'hard', label: 'Hard', hint: 'Mueve la rama y descarta todos los cambios locales y de los commits posteriores.' }
]

/** Menú de reset soft/mixed/hard con confirmación; el motor crea un respaldo antes. */
function ResetMenu({ rev, short, run, onClose, className, projectId }: { rev: string; short: string; run: RunGit; onClose: () => void; className?: string; projectId: number }) {
  const apply = async (mode: 'soft' | 'mixed' | 'hard'): Promise<void> => {
    onClose()
    const info = RESET_MODES.find((m) => m.mode === mode)!
    // El respaldo (refs/kerbero/backup) guarda los commits, no los cambios sin commitear.
    let lost = ''
    if (mode === 'hard') {
      const dirty = await rpc<GitStatus>('git.status', { projectId }).then((s) => s.files.length).catch(() => 0)
      if (dirty) lost = ` Tus ${dirty} archivo(s) con cambios sin commitear se PIERDEN y no se pueden recuperar.`
    }
    const ok = await window.kerbero.confirm({
      message: `¿Reset ${mode} de la rama actual a ${short}?`,
      detail: `${info.hint} Los commits actuales quedan respaldados en refs/kerbero/backup (se pueden recuperar).${lost}`,
      confirmLabel: `Reset ${mode}`,
      danger: mode === 'hard'
    })
    if (ok) run('git.reset', { rev, mode }, `Reset ${mode} a ${short} hecho (commits respaldados en refs/kerbero/backup)`)
  }
  return (
    <Popover onClose={onClose} className={className}>
      {RESET_MODES.map((m) => (
        <MenuItem key={m.mode} hint={m.hint} danger={m.mode === 'hard'} onClick={() => void apply(m.mode)}>
          Reset {m.label}
        </MenuItem>
      ))}
      <div className="px-2 pt-1 pb-0.5 text-[11px] text-muted">Los commits se respaldan en refs/kerbero/backup; los cambios sin commitear no.</div>
    </Popover>
  )
}

/** Campo inline para crear una rama en un commit. */
function BranchInput({ rev, run, onClose }: { rev: string; run: RunGit; onClose: () => void }) {
  const [name, setName] = useState('')
  const submit = (): void => {
    const n = name.trim()
    if (!n) return
    onClose()
    run('git.branchAt', { name: n, rev }, `Rama ${n} creada`)
  }
  return (
    <span className="inline-flex items-center gap-1">
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') onClose()
        }}
        placeholder="nombre-de-rama"
        aria-label="Nombre de la nueva rama"
        className="w-40 rounded-lg border border-line-strong bg-card px-2 py-[4px] font-mono text-[12px] outline-none focus:border-focus"
      />
      <Button size="sm" variant="primary" disabled={!name.trim()} onClick={submit}>
        Crear
      </Button>
      <button type="button" aria-label="Cancelar" onClick={onClose} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover">
        <X size={13} />
      </button>
    </span>
  )
}

function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="selectable m-3 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] text-danger">{children}</div>
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-muted">{children}</div>
}

/** Acciones de archivo compartidas: guardar una versión y restaurarla en el árbol de trabajo. */
function useFileActions(p: Project, run: RunGit) {
  const toast = useStore((s) => s.toast)
  const saveAs = async (rev: string, file: string): Promise<void> => {
    const dest = await window.kerbero.saveDialog(baseName(file))
    if (!dest) return
    try {
      await rpc('git.saveBlob', { projectId: p.id, rev, file, dest })
      toast(`${baseName(file)} guardado`)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }
  const restore = async (rev: string, file: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Restaurar ${file} a la versión de ${rev.slice(0, 7)}?`,
      detail: 'Se reemplaza el archivo en tu árbol de trabajo y en el índice. Los cambios locales sin commit de ese archivo se pierden.',
      confirmLabel: 'Restaurar',
      danger: true
    })
    if (ok) run('git.restoreFiles', { rev, files: [file] }, `${baseName(file)} restaurado a ${rev.slice(0, 7)}`)
  }
  return { saveAs, restore }
}

// ───────────────────────── lista virtualizada ─────────────────────────

/** Viewport con scroll y altura medida; renderiza solo las filas visibles. */
function useViewport() {
  const ref = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(0)
  const [height, setHeight] = useState(600)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    setHeight(el.clientHeight)
    return () => ro.disconnect()
  }, [])
  return { ref, top, height, onScroll: () => setTop(ref.current?.scrollTop ?? 0) }
}

/** Desplaza lo mínimo para que la fila `i` quede visible. */
function scrollIntoRow(el: HTMLDivElement | null, i: number): void {
  if (!el) return
  const y = i * ROW
  if (y < el.scrollTop) el.scrollTop = y
  else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight
}

function CommitRow({ c, locals, active, onPick }: { c: LogEntry; locals: Set<string>; active: boolean; onPick: () => void }) {
  const chips = c.refs.length ? parseRefs(c.refs, locals) : []
  return (
    <div
      id={`hist-${c.hash}`}
      role="option"
      aria-selected={active}
      onClick={onPick}
      style={{ height: ROW }}
      className={`flex cursor-default items-center gap-2.5 border-b border-line-soft px-3 ${active ? 'bg-sel' : 'hover:bg-hover'}`}
    >
      <Avatar name={c.author} email={c.email} size={22} />
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-[3px]">
        <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          {c.parents.length > 1 && (
            <span title="Merge" className="flex-none text-muted">
              <GitMerge size={12} />
            </span>
          )}
          {chips.map((ch, i) => (
            <Chip key={i} c={ch} />
          ))}
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{c.subject}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px] leading-[14px] text-muted">
          <span className="min-w-0 truncate">{c.author}</span>
          <span className="flex-none">· {fmtAgo(c.at)}</span>
        </div>
      </div>
      <SigBadge sig={c.sig} compact />
      <span className="flex-none font-mono text-[11px] text-muted">{c.short}</span>
    </div>
  )
}

function CommitList({
  p,
  query,
  locals,
  selected,
  onSelect
}: {
  p: Project
  query: LogQuery
  locals: Set<string>
  selected: string | null
  onSelect: (hash: string) => void
}) {
  const vp = useViewport()
  const hist = useInfiniteQuery({
    queryKey: ['git', p.id, 'history', query],
    queryFn: ({ pageParam }) => rpc<LogEntry[]>('git.history', { projectId: p.id, ...query, limit: PAGE, skip: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.length < PAGE ? undefined : all.length * PAGE)
  })
  const rows = useMemo(() => hist.data?.pages.flat() ?? [], [hist.data])

  // Filtros nuevos: vuelve arriba.
  const qKey = JSON.stringify(query)
  useEffect(() => {
    if (vp.ref.current) vp.ref.current.scrollTop = 0
    vp.onScroll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qKey])

  const first = Math.max(0, Math.floor(vp.top / ROW) - OVERSCAN)
  const last = Math.min(rows.length, Math.ceil((vp.top + vp.height) / ROW) + OVERSCAN)

  // Scroll infinito: pide la página siguiente al acercarse al final.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = hist
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && last >= rows.length - OVERSCAN) void fetchNextPage()
  }, [last, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage])

  const idx = selected ? rows.findIndex((r) => r.hash === selected) : -1

  // Sin selección: el primer commit de la lista.
  const firstHash = rows[0]?.hash
  useEffect(() => {
    if (!selected && firstHash) onSelect(firstHash)
  }, [selected, firstHash, onSelect])

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!rows.length) return
    let next = -1
    if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, idx + 1)
    else if (e.key === 'ArrowUp') next = Math.max(0, idx < 0 ? 0 : idx - 1)
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = rows.length - 1
    else if (e.key === 'PageDown') next = Math.min(rows.length - 1, Math.max(0, idx) + Math.floor(vp.height / ROW))
    else if (e.key === 'PageUp') next = Math.max(0, idx - Math.floor(vp.height / ROW))
    if (next < 0) return
    e.preventDefault()
    onSelect(rows[next].hash)
    scrollIntoRow(vp.ref.current, next)
  }

  if (hist.isError) return <ErrorBox>{errText(hist.error)}</ErrorBox>
  return (
    <div
      ref={vp.ref}
      onScroll={vp.onScroll}
      tabIndex={0}
      role="listbox"
      aria-label="Commits"
      aria-activedescendant={idx >= 0 ? `hist-${rows[idx].hash}` : undefined}
      onKeyDown={onKey}
      className="relative min-h-0 flex-1 overflow-auto outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-focus)]"
    >
      {hist.isLoading ? (
        <Empty>Cargando historial…</Empty>
      ) : !rows.length ? (
        <Empty>No hay commits que coincidan</Empty>
      ) : (
        <div style={{ height: rows.length * ROW + (hasNextPage ? ROW : 0), position: 'relative' }}>
          <div style={{ position: 'absolute', top: first * ROW, left: 0, right: 0 }}>
            {rows.slice(first, last).map((c) => (
              <CommitRow key={c.hash} c={c} locals={locals} active={c.hash === selected} onPick={() => onSelect(c.hash)} />
            ))}
          </div>
          {hasNextPage && (
            <div style={{ position: 'absolute', top: rows.length * ROW, height: ROW, left: 0, right: 0 }} className="flex items-center justify-center text-[12px] text-muted">
              Cargando más…
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ReflogList({
  p,
  run,
  busy,
  selected,
  onSelect
}: {
  p: Project
  run: RunGit
  busy: boolean
  selected: string | null
  onSelect: (hash: string, selector: string) => void
}) {
  const reflog = useQuery({
    queryKey: ['git', p.id, 'reflog'],
    queryFn: () => rpc<ReflogEntry[]>('git.reflog', { projectId: p.id, limit: 300 })
  })
  const [menu, setMenu] = useState<{ kind: 'reset' | 'branch'; sel: string } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const rows = reflog.data ?? []
  // La selección se guarda por hash + fecha: HEAD@{n} se corre con cada operación nueva.
  const keyOf = (r: ReflogEntry): string => `${r.hash}@${r.at}`
  const idx = selected ? rows.findIndex((r) => keyOf(r) === selected) : -1

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!rows.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
    if ((e.target as HTMLElement).tagName === 'INPUT') return
    e.preventDefault()
    const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1)
    onSelect(rows[next].hash, keyOf(rows[next]))
    scrollIntoRow(listRef.current, next)
  }

  if (reflog.isError) return <ErrorBox>{errText(reflog.error)}</ErrorBox>
  if (reflog.isLoading) return <Empty>Cargando reflog…</Empty>
  if (!rows.length) return <Empty>El reflog está vacío</Empty>
  return (
    <div
      ref={listRef}
      tabIndex={0}
      role="listbox"
      aria-label="Reflog"
      aria-activedescendant={idx >= 0 ? `reflog-${idx}` : undefined}
      onKeyDown={onKey}
      className="relative min-h-0 flex-1 overflow-auto outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-focus)]"
    >
      {rows.map((r, i) => {
        const active = keyOf(r) === selected
        const open = menu?.sel === r.selector
        return (
          <div
            key={r.selector}
            id={`reflog-${i}`}
            role="option"
            aria-selected={active}
            onClick={() => onSelect(r.hash, keyOf(r))}
            style={{ minHeight: ROW }}
            className={`group relative flex cursor-default items-center gap-2.5 border-b border-line-soft px-3 ${active ? 'bg-sel' : 'hover:bg-hover'}`}
          >
            <span className="flex-none font-mono text-[11px] text-muted">{r.selector}</span>
            <div className="flex min-w-0 flex-1 flex-col py-1">
              {open && menu.kind === 'branch' ? (
                <span onClick={(e) => e.stopPropagation()}>
                  <BranchInput rev={r.hash} run={run} onClose={() => setMenu(null)} />
                </span>
              ) : (
                <span className="truncate text-[12.5px] text-ink" title={r.action}>
                  {r.action}
                </span>
              )}
              <span className="text-[11px] text-muted">
                {r.hash.slice(0, 7)} · {fmtFull(r.at)}
              </span>
            </div>
            <span className={`${open ? 'flex' : 'hidden'} flex-none items-center gap-0.5 group-focus-within:flex group-hover:flex`} onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                aria-label="Crear rama aquí"
                title="Crear rama aquí"
                disabled={busy}
                onClick={() => setMenu({ kind: 'branch', sel: r.selector })}
                className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-card"
              >
                <GitBranch size={13} />
              </button>
              <button
                type="button"
                aria-label="Reset aquí"
                title="Reset aquí"
                aria-haspopup="menu"
                disabled={busy}
                onClick={() => setMenu({ kind: 'reset', sel: r.selector })}
                className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-card"
              >
                <RotateCcw size={13} />
              </button>
            </span>
            {open && menu.kind === 'reset' && (
              <span onClick={(e) => e.stopPropagation()}>
                <ResetMenu rev={r.hash} short={r.selector} run={run} projectId={p.id} onClose={() => setMenu(null)} className="top-9 right-2 w-72" />
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ───────────────────────── explorador de archivos ─────────────────────────

function TreeDir({
  p,
  rev,
  dir,
  depth,
  picked,
  onPick
}: {
  p: Project
  rev: string
  dir: string
  depth: number
  picked: string | null
  onPick: (e: TreeEntry) => void
}) {
  const tree = useQuery({
    queryKey: ['git', p.id, 'tree', rev, dir],
    queryFn: () => rpc<TreeEntry[]>('git.tree', { projectId: p.id, rev, dir })
  })
  const [open, setOpen] = useState<Set<string>>(new Set())
  const pad = { paddingLeft: 8 + depth * 14 }
  if (tree.isLoading) return <div style={pad} className="py-1 text-[12px] text-muted">Cargando…</div>
  if (tree.isError) return <div style={pad} className="py-1 text-[12px] text-danger">{errText(tree.error)}</div>
  const list = [...(tree.data ?? [])].sort((a, b) => (a.kind === 'tree') === (b.kind === 'tree') ? a.name.localeCompare(b.name) : a.kind === 'tree' ? -1 : 1)
  return (
    <>
      {list.map((e) => {
        if (e.kind === 'tree') {
          const isOpen = open.has(e.path)
          return (
            <div key={e.path}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() =>
                  setOpen((s) => {
                    const n = new Set(s)
                    if (n.has(e.path)) n.delete(e.path)
                    else n.add(e.path)
                    return n
                  })
                }
                style={pad}
                className="flex w-full items-center gap-1.5 border-0 bg-transparent py-[3px] pr-2 text-left text-[12.5px] hover:bg-hover"
              >
                {isOpen ? <ChevronDown size={12} className="flex-none text-muted" /> : <ChevronRight size={12} className="flex-none text-muted" />}
                <Folder size={13} className="flex-none text-muted" />
                <span className="truncate">{e.name}</span>
              </button>
              {isOpen && <TreeDir p={p} rev={rev} dir={e.path} depth={depth + 1} picked={picked} onPick={onPick} />}
            </div>
          )
        }
        const sub = e.kind === 'commit'
        return (
          <button
            key={e.path}
            type="button"
            disabled={sub}
            title={sub ? 'Submódulo' : e.path}
            onClick={() => onPick(e)}
            style={{ paddingLeft: 8 + depth * 14 + 18 }}
            className={`flex w-full items-center gap-1.5 border-0 py-[3px] pr-2 text-left text-[12.5px] disabled:text-muted ${picked === e.path ? 'bg-sel' : 'bg-transparent enabled:hover:bg-hover'}`}
          >
            <FileText size={13} className="flex-none text-muted" />
            <span className="min-w-0 flex-1 truncate">{e.name}</span>
            {sub ? <span className="flex-none text-[10.5px] text-muted">submódulo</span> : e.size != null && <span className="flex-none text-[10.5px] text-muted">{fmtSize(e.size)}</span>}
          </button>
        )
      })}
      {!list.length && <div style={pad} className="py-1 text-[12px] text-muted">Carpeta vacía</div>}
    </>
  )
}

function Explorer({ p, rev, run, busy, onClose }: { p: Project; rev: string; run: RunGit; busy: boolean; onClose: () => void }) {
  const [picked, setPicked] = useState<TreeEntry | null>(null)
  const { saveAs, restore } = useFileActions(p, run)
  const blob = useQuery({
    queryKey: ['git', p.id, 'blob', rev, picked?.path],
    queryFn: () => rpc<string>('git.blobText', { projectId: p.id, rev, file: picked!.path }),
    enabled: !!picked,
    retry: false
  })
  useEffect(() => {
    const k = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-6" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Explorar archivos"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex h-full max-h-[760px] w-full max-w-[1100px] flex-col overflow-hidden rounded-2xl bg-card shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="flex flex-none items-center gap-2 border-b border-line px-4 py-3">
          <span className="text-[15px] font-semibold tracking-tight">Archivos en</span>
          <span className="font-mono text-[12.5px] text-sub">{rev.slice(0, 10)}</span>
          <span className="flex-1" />
          <button type="button" aria-label="Cerrar" onClick={onClose} className="flex size-7 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover">
            <X size={15} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="w-[300px] flex-none overflow-auto border-r border-line py-1.5">
            <TreeDir p={p} rev={rev} dir="" depth={0} picked={picked?.path ?? null} onPick={setPicked} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            {!picked ? (
              <Empty>Elige un archivo para ver su contenido</Empty>
            ) : (
              <>
                <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">{picked.path}</span>
                  <Button size="sm" onClick={() => void saveAs(rev, picked.path)}>
                    <Save size={13} /> Guardar como…
                  </Button>
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => void restore(rev, picked.path)}>
                    <Undo2 size={13} /> Restaurar esta versión
                  </Button>
                </div>
                {blob.isLoading ? (
                  <Empty>Cargando…</Empty>
                ) : blob.isError ? (
                  <ErrorBox>
                    No se puede previsualizar: {errText(blob.error)}. Usa «Guardar como…» para obtener el archivo.
                  </ErrorBox>
                ) : (
                  <pre className="selectable m-0 min-h-0 flex-1 overflow-auto bg-code px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.55] text-ink">
                    {blob.data || 'Archivo vacío'}
                  </pre>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ───────────────────────── detalle ─────────────────────────

function RefGroup({ title, items, mono = true }: { title: string; items: string[]; mono?: boolean }) {
  const [all, setAll] = useState(false)
  const MAX = 8
  if (!items.length) return null
  const shown = all ? items : items.slice(0, MAX)
  return (
    <div className="flex items-start gap-2 text-[12px]">
      <span className="w-[120px] flex-none text-muted">{title}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {shown.map((b) => (
          <span key={b} className={`rounded-[5px] border border-line-strong bg-seg px-1.5 py-px text-[11px] text-sub ${mono ? 'font-mono' : ''}`}>
            {b}
          </span>
        ))}
        {items.length > MAX && (
          <button type="button" onClick={() => setAll(!all)} className="border-0 bg-transparent p-0 text-[11.5px] text-link hover:underline">
            {all ? 'ver menos' : `ver ${items.length - MAX} más`}
          </button>
        )}
      </div>
    </div>
  )
}

function FileRow({
  f,
  active,
  onPick,
  onKey
}: {
  f: ChangedFile
  active: boolean
  onPick: () => void
  onKey: (e: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : ''
  return (
    <div className={`flex items-center gap-2 px-3 py-[5px] ${active ? 'bg-sel' : 'hover:bg-hover'}`}>
      <span title={STATUS_LABEL[f.status] ?? f.status} className={`w-3.5 flex-none text-center font-mono text-[12px] font-semibold ${statusColor(f.status)}`}>
        {f.status}
      </span>
      <button
        type="button"
        data-hist-file
        onClick={onPick}
        onKeyDown={onKey}
        title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-mono text-[12.5px] outline-none focus-visible:underline"
      >
        {f.origPath && <span className="text-muted">{f.origPath} → </span>}
        {dir && <span className="text-muted">{dir}</span>}
        {baseName(f.path)}
      </button>
      {f.binary ? (
        <span className="flex-none rounded bg-seg px-1 text-[10.5px] text-muted">bin</span>
      ) : (
        f.add != null && (
          <span className="flex-none font-mono text-[11px] text-muted">
            <span className="text-ok">+{f.add}</span> <span className="text-danger">−{f.del ?? 0}</span>
          </span>
        )
      )}
    </div>
  )
}

function CommitDiff({ p, hash, f, merge }: { p: Project; hash: string; f: ChangedFile; merge: boolean }) {
  const prefs = useDiffPrefs()
  const ignoreWs: boolean = prefs.ignoreWs
  const context: number = prefs.context
  // Un renombrado necesita ambas rutas para que git lo empareje.
  const files = f.origPath ? [f.path, f.origPath] : [f.path]
  const diff = useQuery({
    queryKey: ['git', p.id, 'diffText', hash, files, ignoreWs, context],
    queryFn: () => rpc<string>('git.diffText', { projectId: p.id, b: hash, files, ignoreWs, context })
  })
  return (
    <DiffViewer
      text={diff.data ?? ''}
      loading={diff.isLoading}
      error={diff.isError ? errText(diff.error) : undefined}
      title={merge ? `${f.path} · contra el primer padre` : f.path}
      path={f.path}
      imageCtx={{ projectId: p.id, b: hash }}
      emptyText={f.binary ? 'Archivo binario: sin diff de texto' : 'Sin diferencias de texto'}
    />
  )
}

function Detail({ p, hash, run, busy, locals, onSelect, onOpenFile, onCompare }: Omit<Props, 'p'> & {
  p: Project
  hash: string
  locals: Set<string>
  onSelect: (hash: string) => void
}) {
  const toast = useStore((s) => s.toast)
  const { saveAs, restore } = useFileActions(p, run)
  const show = useQuery({
    queryKey: ['git', p.id, 'show', hash],
    queryFn: () => rpc<CommitDetail>('git.show', { projectId: p.id, rev: hash })
  })
  const [pickedFile, setPickedFile] = useState<string | null>(null)
  const [menu, setMenu] = useState<'reset' | null>(null)
  const [branching, setBranching] = useState(false)
  const [exploring, setExploring] = useState(false)
  const [explaining, setExplaining] = useState(false)
  const [diffH, setDiffH] = useState(340)
  const paneRef = useRef<HTMLDivElement>(null)

  // Al cambiar de commit se limpia la selección local.
  useEffect(() => {
    setPickedFile(null)
    setMenu(null)
    setBranching(false)
    setExplaining(false)
  }, [hash])

  const copy = async (text: string, done: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      toast(done)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const copyPatch = async (): Promise<void> => {
    try {
      const text = await rpc<string>('git.formatPatch', { projectId: p.id, revs: [hash] })
      await copy(text, 'Patch copiado al portapapeles')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const openWeb = async (): Promise<void> => {
    try {
      const url = await rpc<string>('git.webUrl', { projectId: p.id, kind: 'commit', target: hash })
      window.open(url, '_blank')
    } catch (e) {
      toast(`No se pudo abrir en el navegador: ${errText(e)}`, 'error')
    }
  }

  const revert = async (d: CommitDetail): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Revertir ${d.hash.slice(0, 7)}?`,
      detail: `Se crea un commit nuevo que deshace «${d.subject}».${d.parents.length > 1 ? ' Es un merge: se revierte respecto al primer padre.' : ''}`,
      confirmLabel: 'Revertir'
    })
    if (ok) run('git.revert', { rev: d.hash }, `Commit ${d.hash.slice(0, 7)} revertido`)
  }

  // Arrastre del separador entre la cabecera y el diff.
  const startDrag = (e: RPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startY = e.clientY
    const startH = diffH
    const total = paneRef.current?.clientHeight ?? 800
    const move = (ev: PointerEvent): void => setDiffH(Math.max(120, Math.min(total - 120, startH - (ev.clientY - startY))))
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  if (show.isLoading) return <Empty>Cargando commit…</Empty>
  if (show.isError) return <ErrorBox>{errText(show.error)}</ErrorBox>
  const d = show.data
  if (!d) return <Empty>Elige un commit</Empty>

  const merge = d.parents.length > 1
  const short = d.hash.slice(0, 7)
  const chips = parseRefs(d.refs, locals)
  const file = d.files.find((f) => f.path === pickedFile) ?? null
  const message = d.body.trim() ? `${d.subject}\n\n${d.body.trim()}` : d.subject
  const committerDiffers = !!d.committer && d.committer !== d.author

  const onFileKey = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const i = d.files.findIndex((f) => f.path === pickedFile)
    const next = e.key === 'ArrowDown' ? Math.min(d.files.length - 1, i + 1) : Math.max(0, i - 1)
    const target = d.files[next]
    if (!target) return
    setPickedFile(target.path)
    const btns = paneRef.current?.querySelectorAll<HTMLButtonElement>('[data-hist-file]')
    btns?.[next]?.focus()
  }

  return (
    <div ref={paneRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-3 border-b border-line-soft px-4 py-3.5">
          <div className="flex items-start gap-2">
            <h3 className="selectable m-0 min-w-0 flex-1 text-[15px] leading-snug font-semibold tracking-tight">{d.subject}</h3>
            {merge && (
              <span className="inline-flex flex-none items-center gap-1 rounded-md border border-line-strong bg-seg px-1.5 py-0.5 text-[11.5px] text-sub">
                <GitMerge size={12} /> Merge
              </span>
            )}
          </div>
          {chips.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {chips.map((c, i) => (
                <Chip key={i} c={c} />
              ))}
            </div>
          )}
          {d.body.trim() && (
            <pre className="selectable m-0 font-sans text-[12.5px] leading-relaxed whitespace-pre-wrap text-ink-2">{d.body.trim()}</pre>
          )}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2 text-[12.5px]">
              <Avatar name={d.author} email={d.email} size={22} />
              <span className="font-medium">{d.author}</span>
              <span className="selectable truncate text-muted">&lt;{d.email}&gt;</span>
              <span className="flex-none text-muted">· {fmtFull(d.at)}</span>
            </div>
            {committerDiffers && (
              <div className="text-[12px] text-muted">
                Commit de {d.committer} · {fmtFull(d.committedAt)}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              <span className="selectable font-mono text-sub">{d.hash}</span>
              <button
                type="button"
                aria-label="Copiar SHA"
                title="Copiar SHA"
                onClick={() => void copy(d.hash, 'SHA copiado')}
                className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover"
              >
                <Copy size={13} />
              </button>
              <button
                type="button"
                onClick={() => void copy(message, 'Mensaje copiado')}
                className="rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[12px] text-link hover:bg-hover"
              >
                Copiar mensaje
              </button>
              <button
                type="button"
                onClick={() => void copyPatch()}
                title="Copia el commit en formato git format-patch, listo para git am"
                className="rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[12px] text-link hover:bg-hover"
              >
                Copiar como patch
              </button>
              <SigBadge sig={d.sig} signer={d.signer} />
            </div>
            {d.parents.length > 0 && (
              <div className="flex items-center gap-2 text-[12px]">
                <span className="w-[120px] flex-none text-muted">{merge ? 'Padres' : 'Padre'}</span>
                <div className="flex flex-wrap gap-1.5">
                  {d.parents.map((ph, i) => (
                    <button
                      key={ph}
                      type="button"
                      onClick={() => onSelect(ph)}
                      title={merge && i === 0 ? 'Primer padre' : undefined}
                      className="border-0 bg-transparent p-0 font-mono text-[12px] text-link hover:underline"
                    >
                      {ph.slice(0, 7)}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <RefGroup title="Contenido en ramas" items={d.branches} />
            <RefGroup title="Tags" items={d.tags} />
          </div>

          <div className="relative flex flex-wrap items-center gap-1.5">
            <Button size="sm" onClick={() => void openWeb()}>
              <ExternalLink size={13} /> Abrir en el navegador
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void revert(d)}>
              <Undo2 size={13} /> Revert
            </Button>
            <span className="relative">
              <Button size="sm" disabled={busy} aria-haspopup="menu" aria-expanded={menu === 'reset'} onClick={() => setMenu(menu === 'reset' ? null : 'reset')}>
                <RotateCcw size={13} /> Reset <ChevronDown size={12} />
              </Button>
              {menu === 'reset' && <ResetMenu rev={d.hash} short={short} run={run} projectId={p.id} onClose={() => setMenu(null)} className="top-8 left-0 w-72" />}
            </span>
            {branching ? (
              <BranchInput rev={d.hash} run={run} onClose={() => setBranching(false)} />
            ) : (
              <Button size="sm" disabled={busy} onClick={() => setBranching(true)}>
                <GitBranch size={13} /> Crear rama aquí
              </Button>
            )}
            <Button size="sm" onClick={() => onCompare(d.hash)}>
              Comparar con…
            </Button>
            <Button size="sm" onClick={() => setExploring(true)}>
              <Folder size={13} /> Explorar archivos
            </Button>
            <Button size="sm" onClick={() => setExplaining(true)}>
              <Sparkles size={13} /> Explicar con IA
            </Button>
          </div>
        </div>

        <div className="px-1 py-2">
          <div className="flex items-center justify-between px-3 pb-1.5 text-[12px] text-muted">
            <span>
              {d.files.length} {d.files.length === 1 ? 'archivo cambiado' : 'archivos cambiados'}
            </span>
            {merge && <span>Diff contra el primer padre</span>}
          </div>
          {!d.files.length && <div className="px-3 py-2 text-[12.5px] text-muted">Sin cambios de archivos{merge ? ' respecto al primer padre' : ''}</div>}
          {d.files.map((f) => (
            <FileRow key={f.path} f={f} active={f.path === pickedFile} onPick={() => setPickedFile(f.path)} onKey={onFileKey} />
          ))}
        </div>
      </div>

      {file && (
        <>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Cambiar el tamaño del diff"
            onPointerDown={startDrag}
            className="h-[5px] flex-none cursor-row-resize border-t border-line bg-panel hover:bg-hover"
          />
          <div style={{ height: diffH }} className="flex min-h-0 flex-none flex-col">
            <div className="flex flex-none flex-wrap items-center gap-1.5 border-b border-line-soft px-3 py-1.5">
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium" title={file.path}>
                {file.path}
              </span>
              <Button size="sm" onClick={() => onOpenFile(file.path, d.hash)}>
                <History size={13} /> Historial del archivo / Blame
              </Button>
              <Button size="sm" disabled={file.status === 'D'} title={file.status === 'D' ? 'El archivo no existe en este commit' : undefined} onClick={() => void saveAs(d.hash, file.path)}>
                <Save size={13} /> Guardar como…
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy || file.status === 'D'}
                title={file.status === 'D' ? 'El archivo no existe en este commit' : undefined}
                onClick={() => void restore(d.hash, file.path)}
              >
                <Undo2 size={13} /> Restaurar esta versión
              </Button>
              <button type="button" aria-label="Cerrar diff" onClick={() => setPickedFile(null)} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover">
                <X size={13} />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <CommitDiff p={p} hash={d.hash} f={file} merge={merge} />
            </div>
          </div>
        </>
      )}

      {exploring && <Explorer p={p} rev={d.hash} run={run} busy={busy} onClose={() => setExploring(false)} />}
      {explaining && <AiExplainDialog p={p} target={{ kind: 'commit', rev: d.hash, title: d.subject }} onClose={() => setExplaining(false)} />}
    </div>
  )
}

// ───────────────────────── vista principal ─────────────────────────

export default function GitHistory({ p, run, busy, onOpenFile, onCompare, focus }: Props) {
  const [view, setView] = useState<'log' | 'reflog'>('log')
  const [mode, setMode] = useState<SearchMode>('grep')
  const [text, setText] = useState('')
  const [debounced, setDebounced] = useState('')
  const [all, setAll] = useState(false)
  const [firstParent, setFirstParent] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [reflogSel, setReflogSel] = useState<string | null>(null)
  useEffect(() => {
    if (focus) {
      setView('log')
      setSelected(focus.hash)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n])

  useEffect(() => {
    const t = setTimeout(() => setDebounced(text.trim()), 300)
    return () => clearTimeout(t)
  }, [text])

  const branches = useQuery({
    queryKey: ['git', p.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: p.id })
  })
  const locals = useMemo(() => new Set(branches.data ?? []), [branches.data])

  const query = useMemo<LogQuery>(() => {
    const q: LogQuery = {}
    if (all) q.all = true
    if (firstParent) q.firstParent = true
    if (debounced) {
      if (mode === 'file') {
        q.file = debounced
        q.follow = true
      } else q[mode] = debounced
    }
    return q
  }, [all, firstParent, debounced, mode])

  const shown = selected

  const toggle = (on: boolean, label: string, set: (v: boolean) => void, title: string): ReactNode => (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={() => set(!on)}
      className={`rounded-md border px-2 py-[3px] text-[11.5px] whitespace-nowrap ${on ? 'border-primary bg-primary text-primary-ink' : 'border-line-strong bg-card text-sub hover:bg-hover'}`}
    >
      {label}
    </button>
  )

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 w-[45%] min-w-[320px] flex-none flex-col border-r border-line">
        <div className="flex flex-none flex-col gap-2 border-b border-line-soft px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Segmented
              value={view}
              onChange={setView}
              options={[
                { value: 'log', label: 'Historial' },
                { value: 'reflog', label: 'Reflog' }
              ]}
            />
          </div>
          {view === 'log' && (
            <>
              <div className="flex items-center gap-1.5 rounded-[10px] border border-line-strong bg-card pl-2.5 focus-within:border-focus">
                <Search size={13} className="flex-none text-muted" />
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setText('')
                  }}
                  placeholder={mode === 'file' ? 'ruta/del/archivo' : mode === 'text' ? 'texto agregado o quitado' : mode === 'author' ? 'nombre o email' : 'buscar en mensajes'}
                  aria-label="Buscar commits"
                  className="min-w-0 flex-1 border-0 bg-transparent py-[6px] text-[12.5px] outline-none"
                />
                {text && (
                  <button type="button" aria-label="Limpiar búsqueda" onClick={() => setText('')} className="flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent text-muted hover:bg-hover">
                    <X size={12} />
                  </button>
                )}
                <select
                  value={mode}
                  onChange={(e) => setMode(e.target.value as SearchMode)}
                  aria-label="Buscar por"
                  className="flex-none rounded-r-[10px] border-0 border-l border-line-soft bg-transparent px-2 py-[6px] text-[12px] text-sub outline-none"
                >
                  {(Object.keys(MODE_LABEL) as SearchMode[]).map((m) => (
                    <option key={m} value={m}>
                      {MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {toggle(all, 'Todas las ramas', setAll, 'Incluye todas las ramas, remotas y tags (--all)')}
                {toggle(firstParent, 'Solo primer padre', setFirstParent, 'Sigue solo el primer padre de cada merge (--first-parent)')}
              </div>
            </>
          )}
        </div>
        {view === 'log' ? (
          <CommitList p={p} query={query} locals={locals} selected={selected} onSelect={setSelected} />
        ) : (
          <ReflogList
            p={p}
            run={run}
            busy={busy}
            selected={reflogSel}
            onSelect={(h, sel) => {
              setReflogSel(sel)
              setSelected(h)
            }}
          />
        )}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {shown ? (
          <Detail
            p={p}
            hash={shown}
            run={run}
            busy={busy}
            locals={locals}
            onSelect={setSelected}
            onOpenFile={onOpenFile}
            onCompare={onCompare}
          />
        ) : (
          <Empty>Elige un commit para ver sus detalles</Empty>
        )}
      </div>
    </div>
  )
}
