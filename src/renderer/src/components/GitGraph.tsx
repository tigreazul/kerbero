import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ChevronDown, Copy, GitBranch, MoreHorizontal, RotateCw, Search, Sparkles, Tag as TagIcon, X } from 'lucide-react'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as RMouseEvent,
  type ReactNode
} from 'react'
import type { GraphPage, GraphRow, LogEntry, Project, Refs } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import AiExplainDialog from './AiExplainDialog'
import type { RunGit } from './GitToolbar'
import { Avatar, Button, Segmented } from './ui'

type Props = {
  p: Project
  run: RunGit
  busy: boolean
  /** Archivos con cambios sin commitear (para la fila WIP y el aviso de reset hard). */
  dirty: number
  onShowCommit: (hash: string) => void
  onCompare: (a: string, b?: string) => void
  /** Rebase interactivo de los commits posteriores a `base`. */
  onInteractive?: (base: string) => void
  /** Empieza un bisect con `good` como último commit bueno y HEAD como malo. */
  onBisect?: (good: string) => void
}

/** Fila de commit (no WIP): con todos los campos de LogEntry. */
type CRow = GraphRow & LogEntry

const ROW = 28
const LANE = 14
const MAX_COLS = 16
const PAGE = 300
const OVERSCAN = 15

// Paleta de carriles: tonos medios legibles sobre fondo claro y oscuro.
const PALETTE = ['#3b82f6', '#e5484d', '#30a46c', '#e29a0c', '#8e4ec6', '#12a594', '#e93d82', '#f76b15', '#5b5bd6', '#8a9a2b']
const laneColor = (i: number): string => PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length]

const isCommit = (r: GraphRow): r is CRow => !r.wip && typeof r.hash === 'string'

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
    if (r.startsWith('HEAD -> ')) out.push({ kind: 'head', name: 'HEAD' }, { kind: 'local', name: r.slice(8) })
    else if (r === 'HEAD') out.push({ kind: 'head', name: 'HEAD' })
    else if (r.startsWith('tag: ')) out.push({ kind: 'tag', name: r.slice(5) })
    else if (locals.has(r) || !r.includes('/')) out.push({ kind: 'local', name: r })
    else out.push({ kind: 'remote', name: r })
  }
  return out
}

const CHIP_STYLE: Record<RefKind, string> = {
  head: 'border-primary bg-primary text-primary-ink',
  local: 'border-ok-line bg-ok-bg text-ok',
  remote: 'border-line-strong bg-seg text-sub',
  tag: 'border-warn bg-card text-warn-ink'
}

function Chip({ c, color }: { c: RefChip; color: string }) {
  return (
    <span
      title={c.kind === 'tag' ? `tag: ${c.name}` : c.kind === 'remote' ? `remota: ${c.name}` : c.kind === 'head' ? 'HEAD' : `rama: ${c.name}`}
      style={{ borderLeftColor: color, borderLeftWidth: 3 }}
      className={`inline-flex max-w-[150px] flex-none items-center truncate rounded-[5px] border px-1.5 py-px font-mono text-[10.5px] leading-[14px] ${CHIP_STYLE[c.kind]}`}
    >
      {c.kind === 'tag' && <TagIcon size={9} className="mr-0.5 flex-none" aria-hidden />}
      {c.kind === 'remote' && <span className="mr-0.5 opacity-70">⇅</span>}
      <span className="truncate">{c.name}</span>
    </span>
  )
}

// ───────────────────────── menús ─────────────────────────

type Anchor = { left: number; right: number; top: number; bottom: number }

/** Menú con position:fixed (no se recorta); se abre hacia donde haya más sitio. */
function FloatMenu({ at, align = 'left', onClose, children, width = 264 }: { at: Anchor; align?: 'left' | 'right'; onClose: () => void; children: ReactNode; width?: number }) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const spaceBelow = window.innerHeight - at.bottom - 12
  const spaceAbove = at.top - 12
  const below = spaceBelow >= 360 || spaceBelow >= spaceAbove
  const x = align === 'right' ? at.right - width : at.left
  const style = {
    left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    width,
    maxHeight: Math.max(120, below ? spaceBelow : spaceAbove),
    ...(below ? { top: at.bottom + 4 } : { bottom: window.innerHeight - at.top + 4 })
  }
  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      <div
        role="menu"
        style={style}
        className="fixed z-40 overflow-y-auto rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
      >
        {children}
      </div>
    </>
  )
}

function MenuItem({ children, hint, onClick, danger, disabled }: { children: ReactNode; hint?: string; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      aria-disabled={disabled}
      onClick={onClick}
      className={`block w-full rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] enabled:hover:bg-hover disabled:opacity-55 ${danger ? 'text-danger' : ''}`}
    >
      {children}
      {hint && <span className="mt-0.5 block text-[11.5px] text-muted">{hint}</span>}
    </button>
  )
}

const Sep = () => <div role="separator" className="my-1 border-t border-line-soft" />

function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="selectable m-3 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap text-danger">{children}</div>
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-muted">{children}</div>
}

const rectOf = (el: Element): Anchor => {
  const r = el.getBoundingClientRect()
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
}

// ───────────────────────── dibujo del grafo ─────────────────────────

const xOf = (col: number): number => col * LANE + LANE / 2

/** Paths SVG de una fila agrupados por color (un <path> por color). */
function rowPaths(row: GraphRow): { color: number; d: string }[] {
  const mid = ROW / 2
  const by = new Map<number, string>()
  for (const s of row.segments) {
    const [y0, y1] = s.kind === 'top' ? [0, mid] : s.kind === 'bottom' ? [mid, ROW] : [0, ROW]
    const x0 = xOf(s.from)
    const x1 = xOf(s.to)
    let d: string
    if (s.from === s.to) d = `M${x0} ${y0}L${x1} ${y1}`
    else {
      // Curva suave: tangentes verticales en ambos extremos.
      const ym = (y0 + y1) / 2
      d = `M${x0} ${y0}C${x0} ${ym} ${x1} ${ym} ${x1} ${y1}`
    }
    by.set(s.color, (by.get(s.color) ?? '') + d)
  }
  return [...by].map(([color, d]) => ({ color, d }))
}

const GraphCell = memo(function GraphCell({ row, cols }: { row: GraphRow; cols: number }) {
  const paths = useMemo(() => rowPaths(row), [row])
  const w = cols * LANE
  const color = laneColor(row.color)
  const cx = xOf(row.col)
  const cy = ROW / 2
  const clipped = row.col >= cols
  const merge = (row.parents?.length ?? 0) > 1
  return (
    <svg width={w} height={ROW} viewBox={`0 0 ${w} ${ROW}`} aria-hidden className="block flex-none" style={{ overflow: 'hidden' }}>
      {paths.map((pt) => (
        <path key={pt.color} d={pt.d} stroke={laneColor(pt.color)} strokeWidth={1.6} fill="none" strokeLinecap="round" />
      ))}
      {clipped ? (
        // Nodo fuera del ancho visible: marca en el borde derecho.
        <path d={`M${w - 6} ${cy - 3}L${w - 2} ${cy}L${w - 6} ${cy + 3}`} stroke={color} strokeWidth={1.6} fill="none" />
      ) : row.wip ? (
        <circle cx={cx} cy={cy} r={4.2} fill="var(--color-surface)" stroke={color} strokeWidth={1.6} strokeDasharray="2.2 1.6" />
      ) : row.head ? (
        <>
          <circle cx={cx} cy={cy} r={6} fill="var(--color-surface)" stroke={color} strokeWidth={1.6} />
          <circle cx={cx} cy={cy} r={3.4} fill={color} />
        </>
      ) : merge ? (
        <circle cx={cx} cy={cy} r={3.2} fill="var(--color-surface)" stroke={color} strokeWidth={1.8} />
      ) : (
        <circle cx={cx} cy={cy} r={4} fill={color} />
      )}
    </svg>
  )
})

// ───────────────────────── fila ─────────────────────────

type RowHandlers = {
  click: (i: number, e: RMouseEvent) => void
  dbl: (i: number) => void
  menu: (i: number, at: Anchor) => void
}

const GraphRowView = memo(function GraphRowView({
  row,
  index,
  cols,
  selected,
  locals,
  dirty,
  h
}: {
  row: GraphRow
  index: number
  cols: number
  selected: boolean
  locals: Set<string>
  dirty: number
  h: RowHandlers
}) {
  const color = laneColor(row.color)
  if (!isCommit(row)) {
    return (
      <div style={{ height: ROW }} className="flex items-center gap-2 border-b border-line-soft pr-3 pl-1">
        <GraphCell row={row} cols={cols} />
        <span className="truncate text-[12.5px] text-sub italic">Cambios sin commitear ({dirty})</span>
      </div>
    )
  }
  const chips = row.refs.length ? parseRefs(row.refs, locals) : []
  const shown = chips.slice(0, 3)
  const extra = chips.slice(3)
  const tint = !selected && row.ahead ? { background: 'color-mix(in srgb, var(--color-link) 7%, transparent)' } : undefined
  return (
    <div
      id={`graph-${row.hash}`}
      role="option"
      aria-selected={selected}
      onClick={(e) => h.click(index, e)}
      onDoubleClick={() => h.dbl(index)}
      onContextMenu={(e) => {
        e.preventDefault()
        h.menu(index, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY })
      }}
      style={{ height: ROW, ...tint }}
      title={row.subject}
      className={`group flex cursor-default items-center gap-2 border-b border-line-soft pr-1.5 pl-1 select-none ${
        selected ? 'bg-sel' : 'hover:bg-hover'
      } ${row.behind ? 'opacity-60' : ''}`}
    >
      <GraphCell row={row} cols={cols} />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {row.ahead && (
          <span title="Por enviar: aún no está en el remoto" className="flex-none text-[11px] font-semibold text-link">
            ↑
          </span>
        )}
        {row.behind && (
          <span title="Por traer: está en el remoto pero aún no en tu rama" className="flex-none text-[11px] font-semibold text-warn-ink">
            ↓
          </span>
        )}
        {shown.map((c, i) => (
          <Chip key={i} c={c} color={color} />
        ))}
        {extra.length > 0 && (
          <span title={extra.map((c) => (c.kind === 'tag' ? `tag: ${c.name}` : c.name)).join('\n')} className="flex-none text-[10.5px] text-muted">
            +{extra.length}
          </span>
        )}
        {row.stashes.map((s) => (
          <span key={s} title={`Stash ${s} creado sobre este commit`} className="inline-flex flex-none items-center rounded-[5px] border border-dashed border-line-strong bg-card px-1.5 py-px font-mono text-[10.5px] leading-[14px] text-muted">
            {s}
          </span>
        ))}
        <span className={`min-w-0 flex-1 truncate text-[12.5px] ${row.head ? 'font-medium text-ink' : 'text-ink-2'}`}>{row.subject}</span>
      </div>
      <span className="flex max-w-[150px] flex-none items-center gap-1.5 text-[11.5px] text-muted">
        <Avatar name={row.author} email={row.email} size={16} />
        <span className="truncate max-lg:hidden">{row.author}</span>
      </span>
      <span className="w-[86px] flex-none truncate text-right text-[11.5px] text-muted">{fmtAgo(row.at)}</span>
      <span className="w-[56px] flex-none text-right font-mono text-[11px] text-muted">{row.short}</span>
      <button
        type="button"
        aria-label={`Acciones del commit ${row.short}`}
        aria-haspopup="menu"
        onClick={(e) => {
          e.stopPropagation()
          h.menu(index, rectOf(e.currentTarget))
        }}
        className={`flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover ${
          selected ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
        }`}
      >
        <MoreHorizontal size={14} />
      </button>
    </div>
  )
})

// ───────────────────────── filtros ─────────────────────────

type BranchMode = 'all' | 'only' | 'hide'

function BranchFilter({
  refs,
  mode,
  picked,
  onChange
}: {
  refs: Refs | undefined
  mode: BranchMode
  picked: string[]
  onChange: (mode: BranchMode, picked: string[]) => void
}) {
  const [at, setAt] = useState<Anchor | null>(null)
  const [q, setQ] = useState('')
  const close = useCallback(() => setAt(null), [])
  const groups = useMemo(() => {
    const f = q.trim().toLowerCase()
    const m = (n: string): boolean => !f || n.toLowerCase().includes(f)
    const br = refs?.branches ?? []
    return [
      { title: 'Locales', items: br.filter((b) => !b.remote).map((b) => b.name).filter(m) },
      { title: 'Remotas', items: br.filter((b) => b.remote && !b.name.endsWith('/HEAD')).map((b) => b.name).filter(m) },
      { title: 'Tags', items: (refs?.tags ?? []).map((t) => t.name).filter(m) }
    ].filter((g) => g.items.length)
  }, [refs, q])
  const sel = new Set(picked)
  const toggle = (n: string): void => {
    const next = sel.has(n) ? picked.filter((x) => x !== n) : [...picked, n]
    onChange(mode === 'all' ? 'only' : mode, next)
  }
  const label =
    mode === 'all' || !picked.length ? 'Ramas: todas' : mode === 'only' ? `Ramas: solo ${picked.length}` : `Ramas: ocultas ${picked.length}`
  return (
    <>
      <Button size="sm" aria-haspopup="menu" aria-expanded={!!at} onClick={(e) => setAt(rectOf(e.currentTarget))}>
        <GitBranch size={13} />
        {label}
        <ChevronDown size={12} />
      </Button>
      {at && (
        <FloatMenu at={at} onClose={close} width={300}>
          <div className="flex flex-col gap-2 p-1">
            <Segmented<BranchMode>
              value={mode}
              onChange={(m) => onChange(m, m === 'all' ? [] : picked)}
              options={[
                { value: 'all', label: 'Todas' },
                { value: 'only', label: 'Mostrar solo' },
                { value: 'hide', label: 'Ocultar' }
              ]}
            />
            <div className="flex items-center gap-1.5 rounded-lg border border-line-strong bg-card px-2 py-[4px] focus-within:border-focus">
              <Search size={12} className="flex-none text-muted" aria-hidden />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Buscar rama o tag"
                aria-label="Buscar rama o tag"
                className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] outline-none"
              />
            </div>
            <div className="text-[11.5px] text-muted">
              {mode === 'hide' ? 'Marca las ramas que no quieres ver.' : 'Marca las ramas que quieres ver (solo esas).'}
              {picked.length > 0 && (
                <button type="button" onClick={() => onChange('all', [])} className="ml-1.5 border-0 bg-transparent p-0 text-link hover:underline">
                  Limpiar
                </button>
              )}
            </div>
          </div>
          {groups.length === 0 && <div className="px-2 py-2 text-[12px] text-muted">Sin resultados</div>}
          {groups.map((g) => (
            <div key={g.title}>
              <div className="px-2 pt-2 pb-0.5 text-[11px] font-medium text-muted">{g.title}</div>
              {g.items.map((n) => (
                <label key={g.title + n} role="menuitemcheckbox" aria-checked={sel.has(n)} className="flex cursor-default items-center gap-2 rounded-md px-2 py-1 text-[12.5px] hover:bg-hover">
                  <input type="checkbox" checked={sel.has(n)} onChange={() => toggle(n)} />
                  <span className="truncate font-mono text-[12px]">{n}</span>
                </label>
              ))}
            </div>
          ))}
        </FloatMenu>
      )}
    </>
  )
}

// ───────────────────────── diálogos e inline ─────────────────────────

function NameInput({ kind, hash, short, run, onClose }: { kind: 'branch' | 'tag'; hash: string; short: string; run: RunGit; onClose: () => void }) {
  const [name, setName] = useState('')
  const [msg, setMsg] = useState('')
  const submit = (): void => {
    const n = name.trim()
    if (!n) return
    onClose()
    if (kind === 'branch') run('git.branchCreate', { name: n, from: hash, checkout: false }, `Rama ${n} creada en ${short}`)
    else {
      const m = msg.trim()
      run('git.tagCreate', m ? { name: n, rev: hash, message: m } : { name: n, rev: hash }, `Tag ${n} creado en ${short}`)
    }
  }
  const key = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') submit()
    if (e.key === 'Escape') onClose()
  }
  const field = 'rounded-lg border border-line-strong bg-card px-2 py-[4px] text-[12px] outline-none focus:border-focus'
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[12.5px] text-sub">
        {kind === 'branch' ? 'Nueva rama en' : 'Nuevo tag en'} <span className="font-mono">{short}</span>
      </span>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={key}
        placeholder={kind === 'branch' ? 'nombre-de-rama' : 'v1.0.0'}
        aria-label={kind === 'branch' ? 'Nombre de la nueva rama' : 'Nombre del tag'}
        className={`${field} w-44 font-mono`}
      />
      {kind === 'tag' && (
        <input value={msg} onChange={(e) => setMsg(e.target.value)} onKeyDown={key} placeholder="Mensaje (opcional, crea tag anotado)" aria-label="Mensaje del tag" className={`${field} w-64`} />
      )}
      <Button size="sm" variant="primary" disabled={!name.trim()} onClick={submit}>
        Crear
      </Button>
      <button type="button" aria-label="Cancelar" onClick={onClose} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover">
        <X size={13} />
      </button>
    </div>
  )
}

function SquashDialog({ p, rows, run, onClose, onDone }: { p: Project; rows: CRow[]; run: RunGit; onClose: () => void; onDone: () => void }) {
  // Asunto = el del commit más nuevo; el resto como lista en el cuerpo (si no, git juntaría
  // todos los asuntos en una sola línea enorme).
  const [message, setMessage] = useState(() =>
    [rows[0]?.subject ?? '', '', ...rows.map((r) => `* ${r.subject}`)].join('\n')
  )
  // Mismo criterio que el motor: ¿algún commit está en una rama remota?
  const pub = useQuery({
    queryKey: ['git', p.id, 'published', rows.map((r) => r.hash).join(',')],
    queryFn: () => rpc<boolean>('git.published', { projectId: p.id, revs: rows.map((r) => r.hash) })
  })
  const published = pub.data ?? false
  const [ack, setAck] = useState(false)
  const can = !!message.trim() && pub.isSuccess && (!published || ack)
  const submit = (): void => {
    if (!can) return
    onClose()
    onDone()
    run('git.squash', { revs: rows.map((r) => r.hash), message: message.trim(), allowPublished: published && ack }, `${rows.length} commits unidos (respaldo en refs/kerbero/backup)`)
  }
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Unir commits"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-full max-w-[520px] flex-col gap-3.5 rounded-2xl bg-card p-[22px] shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="text-[17px] font-semibold tracking-tight">Unir {rows.length} commits (squash)</div>
        <div className="text-[12.5px] text-sub">
          Se reemplazan por un solo commit en <span className="font-mono">{p.branch ?? 'HEAD'}</span>. Antes se guarda un respaldo en refs/kerbero/backup.
        </div>
        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
          Mensaje del commit resultante
          <textarea
            autoFocus
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={Math.min(12, Math.max(4, rows.length + 1))}
            className="w-full resize-y rounded-[10px] border border-line-strong bg-card px-3 py-2 font-mono text-[12.5px] font-normal text-ink outline-none focus:border-focus"
          />
        </label>
        {published && (
          <div className="flex flex-col gap-2 rounded-lg border border-warn px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span>Algunos de estos commits ya están publicados en {p.upstream}. Después del squash tendrás que forzar el push, y quien ya los tenga deberá reajustar su rama.</span>
            <label className="flex items-center gap-2 text-ink">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              Entiendo, quiero reescribir commits publicados
            </label>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button variant={published ? 'danger' : 'primary'} disabled={!can} onClick={submit}>
            Unir commits
          </Button>
        </div>
      </div>
    </div>
  )
}

// ───────────────────────── acciones ─────────────────────────

type Act = {
  key: string
  label: string
  hint?: string
  danger?: boolean
  disabled?: boolean
  /** Recibe el ancla del botón (para abrir submenús desde la barra). */
  run?: (at?: Anchor) => void
  sub?: Act[]
}

const RESET_MODES: { mode: 'soft' | 'mixed' | 'hard'; hint: string }[] = [
  { mode: 'soft', hint: 'Mueve la rama; los cambios quedan preparados.' },
  { mode: 'mixed', hint: 'Mueve la rama; los cambios quedan sin preparar en tu disco.' },
  { mode: 'hard', hint: 'Mueve la rama y descarta todos los cambios locales y de los commits posteriores.' }
]

/** Por qué no se puede hacer squash con la selección (o null si se puede). Filas en orden de pantalla. */
function squashBlock(rows: CRow[]): string | null {
  if (rows.length < 2) return 'Elige al menos dos commits.'
  if (!rows[0].head) return 'El commit más nuevo elegido debe ser el último de la rama actual (HEAD).'
  if (rows.some((r) => r.parents.length > 1)) return 'Hay un merge en la selección: no se puede unir así.'
  for (let i = 1; i < rows.length; i++) {
    if (rows[i - 1].parents[0] !== rows[i].hash) return 'Elige commits seguidos de la rama actual, sin huecos, que terminen en HEAD.'
  }
  if (rows[rows.length - 1].parents.length === 0) return 'El rango incluye el primer commit del repo: no hay base sobre la que unir.'
  return null
}

// ───────────────────────── componente ─────────────────────────

export default function GitGraph({ p, run, busy, dirty, onShowCommit, onCompare, onInteractive, onBisect }: Props) {
  const toast = useStore((s) => s.toast)

  // Filtros
  const [bMode, setBMode] = useState<BranchMode>('all')
  const [picked, setPicked] = useState<string[]>([])
  const [firstParent, setFirstParent] = useState(false)
  const [authorDraft, setAuthorDraft] = useState('')
  const [author, setAuthor] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setAuthor(authorDraft.trim()), 350)
    return () => clearTimeout(t)
  }, [authorDraft])
  const filters = useMemo(
    () => ({
      only: bMode === 'only' ? picked : [],
      hide: bMode === 'hide' ? picked : [],
      firstParent,
      author
    }),
    [bMode, picked, firstParent, author]
  )
  const filtered = filters.only.length > 0 || filters.hide.length > 0 || firstParent || !!author

  const refs = useQuery({ queryKey: ['git', p.id, 'refs'], queryFn: () => rpc<Refs>('git.refs', { projectId: p.id }) })
  const locals = useMemo(() => new Set((refs.data?.branches ?? []).filter((b) => !b.remote).map((b) => b.name)), [refs.data])

  const graph = useInfiniteQuery({
    queryKey: ['git', p.id, 'graph', filters],
    queryFn: ({ pageParam }) =>
      rpc<GraphPage>('git.graph', {
        projectId: p.id,
        skip: pageParam,
        limit: PAGE,
        only: filters.only,
        hide: filters.hide,
        firstParent: filters.firstParent,
        author: filters.author || undefined,
        wip: true
      }),
    initialPageParam: 0,
    // skip cuenta commits (el motor descuenta la fila WIP por su cuenta).
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined)
  })
  // Las columnas se calculan desde el principio en cada página: las filas encajan al concatenar.
  const rows = useMemo(() => graph.data?.pages.flatMap((pg) => pg.rows) ?? [], [graph.data])
  const fullWidth = useMemo(() => Math.max(1, ...(graph.data?.pages.map((pg) => pg.width) ?? [1])), [graph.data])
  const cols = Math.min(fullWidth, MAX_COLS)
  const index = useMemo(() => {
    const m = new Map<string, number>()
    rows.forEach((r, i) => {
      if (isCommit(r)) m.set(r.hash, i)
    })
    return m
  }, [rows])

  // Viewport virtualizado: se guarda la primera fila visible (no el scrollTop crudo).
  const listRef = useRef<HTMLDivElement>(null)
  const [firstVis, setFirstVis] = useState(0)
  const [height, setHeight] = useState(600)
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    setHeight(el.clientHeight)
    return () => ro.disconnect()
  }, [graph.isLoading])
  const onScroll = (): void => setFirstVis(Math.floor((listRef.current?.scrollTop ?? 0) / ROW))
  const visCount = Math.ceil(height / ROW) + 1
  const first = Math.max(0, firstVis - OVERSCAN)
  const last = Math.min(rows.length, firstVis + visCount + OVERSCAN)

  const fKey = JSON.stringify(filters)
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0
    setFirstVis(0)
  }, [fKey])

  // Scroll infinito.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = graph
  useEffect(() => {
    // Si la última página falló, no se reintenta en bucle al hacer scroll.
    if (graph.isError || graph.isFetchNextPageError) return
    if (hasNextPage && !isFetchingNextPage && last >= rows.length - OVERSCAN) void fetchNextPage()
  }, [last, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage, graph.isError, graph.isFetchNextPageError])

  // Selección
  const [sel, setSel] = useState<Set<string>>(() => new Set())
  const [cursor, setCursor] = useState<string | null>(null)
  const anchorRef = useRef<string | null>(null)
  const selRows = useMemo(
    () =>
      [...sel]
        .map((h) => index.get(h))
        .filter((i): i is number => i !== undefined)
        .sort((a, b) => a - b)
        .map((i) => rows[i] as CRow),
    [sel, index, rows]
  )

  const scrollToRow = (i: number): void => {
    const el = listRef.current
    if (!el) return
    const y = i * ROW
    if (y < el.scrollTop) el.scrollTop = y
    else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight
  }

  const [menu, setMenu] = useState<{ at: Anchor; align: 'left' | 'right' } | null>(null)
  const [sub, setSub] = useState<{ at: Anchor; acts: Act[] } | null>(null)
  const [inline, setInline] = useState<{ kind: 'branch' | 'tag'; hash: string; short: string } | null>(null)
  const [squash, setSquash] = useState<CRow[] | null>(null)
  const [explain, setExplain] = useState<{ rev: string; title: string } | null>(null)

  // Handlers estables para las filas memoizadas (leen el estado más reciente por ref).
  const latest = useRef({ rows, sel, onShowCommit })
  latest.current = { rows, sel, onShowCommit }
  const h = useMemo<RowHandlers>(
    () => ({
      click: (i, e) => {
        const r = latest.current.rows[i]
        if (!r || !isCommit(r)) return
        listRef.current?.focus({ preventScroll: true })
        const anchorIdx = anchorRef.current ? latest.current.rows.findIndex((x) => x.hash === anchorRef.current) : -1
        if (e.shiftKey && anchorIdx >= 0) {
          setSel(rangeFrom(latest.current.rows, anchorIdx, i))
        } else if (e.metaKey || e.ctrlKey) {
          setSel((s) => {
            const n = new Set(s)
            if (n.has(r.hash)) n.delete(r.hash)
            else n.add(r.hash)
            return n
          })
          anchorRef.current = r.hash
        } else {
          setSel(new Set([r.hash]))
          anchorRef.current = r.hash
        }
        setCursor(r.hash)
      },
      dbl: (i) => {
        const r = latest.current.rows[i]
        if (r && isCommit(r)) latest.current.onShowCommit(r.hash)
      },
      menu: (i, at) => {
        const r = latest.current.rows[i]
        if (!r || !isCommit(r)) return
        if (!latest.current.sel.has(r.hash)) {
          setSel(new Set([r.hash]))
          anchorRef.current = r.hash
        }
        setCursor(r.hash)
        setMenu({ at, align: at.left === at.right ? 'left' : 'right' })
      }
    }),
    []
  )

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!rows.length) return
    const cur = cursor ? (index.get(cursor) ?? -1) : -1
    if (e.key === 'Enter') {
      if (cursor) {
        e.preventDefault()
        onShowCommit(cursor)
      }
      return
    }
    if (e.key === 'Escape') {
      // Con un menú abierto, Escape solo lo cierra (no borra la selección).
      if (menu || sub) return
      setSel(new Set())
      return
    }
    let dir = 0
    if (e.key === 'ArrowDown') dir = 1
    else if (e.key === 'ArrowUp') dir = -1
    else return
    e.preventDefault()
    let n = cur < 0 ? (dir > 0 ? -1 : rows.length) : cur
    do n += dir
    while (n >= 0 && n < rows.length && !isCommit(rows[n]))
    if (n < 0 || n >= rows.length) return
    const r = rows[n] as CRow
    if (e.shiftKey && anchorRef.current && index.has(anchorRef.current)) setSel(rangeFrom(rows, index.get(anchorRef.current)!, n))
    else {
      setSel(new Set([r.hash]))
      anchorRef.current = r.hash
    }
    setCursor(r.hash)
    scrollToRow(n)
  }

  // ── acciones ──
  const copy = async (text: string, what: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      toast(`${what} copiado`)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const copyPatch = async (list: CRow[]): Promise<void> => {
    try {
      const text = await rpc<string>('git.formatPatch', { projectId: p.id, revs: list.map((r) => r.hash) })
      await navigator.clipboard.writeText(text)
      toast(list.length === 1 ? 'Patch copiado al portapapeles' : `Patch de ${list.length} commits copiado al portapapeles`)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const reset = async (r: CRow, mode: 'soft' | 'mixed' | 'hard'): Promise<void> => {
    const info = RESET_MODES.find((m) => m.mode === mode)!
    const lost = mode === 'hard' && dirty ? ` Tus ${dirty} archivo(s) con cambios sin commitear se PIERDEN y no se pueden recuperar.` : ''
    const ok = await window.kerbero.confirm({
      message: `¿Reset ${mode} de la rama actual a ${r.short}?`,
      detail: `${info.hint} Los commits actuales quedan respaldados en refs/kerbero/backup (se pueden recuperar).${lost}`,
      confirmLabel: `Reset ${mode}`,
      danger: mode === 'hard'
    })
    if (ok) run('git.reset', { rev: r.hash, mode }, `Reset ${mode} a ${r.short} hecho (commits respaldados en refs/kerbero/backup)`)
  }

  const cherryPick = async (list: CRow[]): Promise<void> => {
    const one = list.length === 1
    const ok = await window.kerbero.confirm({
      message: one ? `¿Aplicar ${list[0].short} sobre ${p.branch ?? 'HEAD'}?` : `¿Aplicar ${list.length} commits sobre ${p.branch ?? 'HEAD'}?`,
      detail: `${list
        .slice(0, 15)
        .map((r) => `• ${r.short} ${r.subject}`)
        .join('\n')}${list.length > 15 ? `\n… y ${list.length - 15} más` : ''}\n\nSe aplican del más viejo al más nuevo y cada commit nuevo anota su origen (-x).`,
      confirmLabel: 'Cherry-pick'
    })
    if (ok) run('git.cherryPick', { revs: list.map((r) => r.hash), recordOrigin: true }, one ? `${list[0].short} aplicado` : `${list.length} commits aplicados`)
  }

  const revert = async (r: CRow): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Revertir ${r.short}?`,
      detail: `Se crea un commit nuevo que deshace «${r.subject}» en la rama actual.`,
      confirmLabel: 'Revertir'
    })
    if (ok) run('git.revert', { rev: r.hash }, `${r.short} revertido`)
  }

  const acts: Act[] = useMemo(() => {
    if (selRows.length === 0) return []
    if (selRows.length === 1) {
      const r = selRows[0]
      return [
        { key: 'show', label: 'Ver detalle', run: () => onShowCommit(r.hash) },
        { key: 'explain', label: 'Explicar commit con IA', run: () => setExplain({ rev: r.hash, title: r.subject }) },
        { key: 'copy', label: 'Copiar SHA', run: () => void copy(r.hash, 'SHA') },
        { key: 'patch', label: 'Copiar como patch', hint: 'Formato git format-patch, listo para git am', run: () => void copyPatch([r]) },
        { key: 'branch', label: 'Crear rama aquí', disabled: busy, run: () => setInline({ kind: 'branch', hash: r.hash, short: r.short }) },
        { key: 'tag', label: 'Crear tag aquí', disabled: busy, run: () => setInline({ kind: 'tag', hash: r.hash, short: r.short }) },
        {
          key: 'pick',
          label: 'Cherry-pick a la rama actual',
          hint: r.head ? 'Ya es el commit actual.' : undefined,
          disabled: busy || r.head,
          run: () => void cherryPick([r])
        },
        { key: 'revert', label: 'Revert', disabled: busy, run: () => void revert(r) },
        {
          key: 'reset',
          label: 'Reset',
          disabled: busy,
          sub: RESET_MODES.map((m) => ({
            key: m.mode,
            label: `Reset ${m.mode}`,
            hint: m.mode === 'hard' && dirty ? `${m.hint} Se pierden ${dirty} archivo(s) sin commitear.` : m.hint,
            danger: m.mode === 'hard',
            run: () => void reset(r, m.mode)
          }))
        },
        { key: 'cmp', label: 'Comparar con HEAD', disabled: r.head, run: () => onCompare(r.hash, 'HEAD') },
        ...(onInteractive
          ? [{ key: 'irebase', label: 'Rebase interactivo desde aquí…', hint: 'Reordenar, unir, renombrar o quitar los commits posteriores', disabled: busy || r.head, run: () => onInteractive(r.hash!) }]
          : []),
        ...(onBisect
          ? [{ key: 'bisect', label: 'Buscar el commit que rompió algo (bisect)…', hint: 'Este commit funcionaba; HEAD falla', disabled: busy || r.head, run: () => onBisect(r.hash!) }]
          : [])
      ]
    }
    const block = squashBlock(selRows)
    const out: Act[] = [
      { key: 'pick', label: `Cherry-pick ${selRows.length} commits`, disabled: busy, run: () => void cherryPick(selRows) },
      { key: 'squash', label: `Squash ${selRows.length} commits`, hint: block ?? undefined, disabled: busy || !!block, run: () => setSquash(selRows) }
    ]
    if (selRows.length === 2) {
      out.push({ key: 'cmp2', label: 'Comparar los dos', run: () => onCompare(selRows[1].hash, selRows[0].hash) })
    }
    out.push({ key: 'copy', label: 'Copiar SHAs', run: () => void copy(selRows.map((r) => r.hash).join('\n'), 'SHAs') })
    out.push({ key: 'patch', label: `Copiar ${selRows.length} commits como patch`, hint: 'Del más viejo al más nuevo, listo para git am', run: () => void copyPatch(selRows) })
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selRows, busy, dirty, p.branch, onShowCommit, onCompare])

  const closeMenu = useCallback(() => setMenu(null), [])
  const closeSub = useCallback(() => setSub(null), [])
  const closeSquash = useCallback(() => setSquash(null), [])
  const closeExplain = useCallback(() => setExplain(null), [])

  const hiddenCols = fullWidth - cols

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Filtros */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <BranchFilter
          refs={refs.data}
          mode={bMode}
          picked={picked}
          onChange={(m, list) => {
            setBMode(m)
            setPicked(list)
          }}
        />
        <label className="flex items-center gap-1.5 text-[12.5px] text-sub">
          <input type="checkbox" checked={firstParent} onChange={(e) => setFirstParent(e.target.checked)} />
          Solo primer padre
        </label>
        <div className="flex items-center gap-1.5 rounded-lg border border-line-strong bg-card px-2 py-[4px] focus-within:border-focus">
          <Search size={12} className="flex-none text-muted" aria-hidden />
          <input
            value={authorDraft}
            onChange={(e) => setAuthorDraft(e.target.value)}
            placeholder="Autor"
            aria-label="Filtrar por autor"
            className="w-36 border-0 bg-transparent text-[12.5px] outline-none"
          />
          {authorDraft && (
            <button type="button" aria-label="Quitar filtro de autor" onClick={() => setAuthorDraft('')} className="flex border-0 bg-transparent p-0 text-muted hover:text-ink">
              <X size={12} />
            </button>
          )}
        </div>
        <div className="flex-1" />
        <Button
          size="sm"
          disabled={graph.isFetching}
          onClick={() => {
            void graph.refetch()
            void refs.refetch()
          }}
        >
          <RotateCw size={12} className={graph.isFetching ? 'animate-spin' : ''} />
          Recargar
        </Button>
      </div>

      {/* Leyenda */}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 border-b border-line-soft px-3 py-1 text-[11px] text-muted">
        <span className="flex items-center gap-1">
          <svg width="14" height="14" aria-hidden>
            <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <circle cx="7" cy="7" r="3" fill="currentColor" />
          </svg>
          HEAD
        </span>
        <span className="flex items-center gap-1">
          <svg width="12" height="12" aria-hidden>
            <circle cx="6" cy="6" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          merge
        </span>
        <span className="flex items-center gap-1">
          <svg width="12" height="12" aria-hidden>
            <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 1.5" />
          </svg>
          sin commitear
        </span>
        <span>
          <span className="font-semibold text-link">↑</span> por enviar
        </span>
        <span>
          <span className="font-semibold text-warn-ink">↓</span> por traer
        </span>
        {hiddenCols > 0 && <span className="text-warn-ink">+{hiddenCols} carriles sin mostrar (› en el borde)</span>}
        {graph.isFetchingNextPage && <span>Cargando más…</span>}
      </div>

      {/* Lista */}
      {graph.isError ? (
        <ErrorBox>{errText(graph.error)}</ErrorBox>
      ) : (
        <div
          ref={listRef}
          onScroll={onScroll}
          tabIndex={0}
          role="listbox"
          aria-label="Grafo de commits"
          aria-multiselectable="true"
          aria-activedescendant={cursor && index.has(cursor) ? `graph-${cursor}` : undefined}
          onKeyDown={onKey}
          className="relative min-h-0 flex-1 overflow-auto outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-focus)]"
        >
          {graph.isLoading ? (
            <Empty>Cargando grafo…</Empty>
          ) : !rows.length ? (
            <Empty>{filtered ? 'No hay commits que coincidan con los filtros' : 'El repositorio aún no tiene commits'}</Empty>
          ) : (
            <div style={{ height: rows.length * ROW + (hasNextPage ? ROW : 0), position: 'relative' }}>
              <div style={{ position: 'absolute', top: first * ROW, left: 0, right: 0 }}>
                {rows.slice(first, last).map((r, k) => (
                  <GraphRowView
                    key={r.wip ? 'wip' : r.hash}
                    row={r}
                    index={first + k}
                    cols={cols}
                    selected={!!r.hash && sel.has(r.hash)}
                    locals={locals}
                    dirty={dirty}
                    h={h}
                  />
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
      )}

      {/* Barra de acciones de la selección */}
      <div className="flex min-h-[44px] flex-wrap items-center gap-1.5 border-t border-line px-3 py-2">
        {inline ? (
          <NameInput kind={inline.kind} hash={inline.hash} short={inline.short} run={run} onClose={() => setInline(null)} />
        ) : selRows.length === 0 ? (
          <span className="text-[12px] text-muted">
            Clic para elegir un commit · Cmd/Ctrl+clic para agregar · Shift+clic para un rango · doble clic o Enter para ver el detalle · clic derecho para más acciones
          </span>
        ) : (
          <>
            <span className="mr-1 min-w-0 max-w-[280px] truncate text-[12.5px] text-sub">
              {selRows.length === 1 ? (
                <>
                  <span className="font-mono">{selRows[0].short}</span> {selRows[0].subject}
                </>
              ) : (
                `${selRows.length} commits seleccionados`
              )}
            </span>
            {acts.map((a) => (
              <Button
                key={a.key}
                size="sm"
                variant={a.danger ? 'danger' : 'default'}
                disabled={a.disabled}
                title={a.hint}
                aria-haspopup={a.sub ? 'menu' : undefined}
                onClick={(e) => {
                  const at = rectOf(e.currentTarget)
                  if (a.sub) setSub({ at, acts: a.sub })
                  else a.run?.(at)
                }}
              >
                {a.key === 'copy' && <Copy size={12} />}
                {a.key === 'explain' && <Sparkles size={12} />}
                {a.label}
                {a.sub && <ChevronDown size={12} />}
              </Button>
            ))}
            <button
              type="button"
              aria-label="Quitar selección"
              onClick={() => setSel(new Set())}
              className="ml-auto flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover"
            >
              <X size={13} />
            </button>
          </>
        )}
      </div>

      {/* Menú contextual / ⋯ */}
      {menu && acts.length > 0 && (
        <FloatMenu at={menu.at} align={menu.align} onClose={closeMenu} width={280}>
          {acts.map((a) =>
            a.sub ? (
              <div key={a.key}>
                <Sep />
                {a.sub.map((s) => (
                  <MenuItem
                    key={s.key}
                    hint={s.hint}
                    danger={s.danger}
                    disabled={a.disabled || s.disabled}
                    onClick={() => {
                      closeMenu()
                      s.run?.()
                    }}
                  >
                    {s.label}
                  </MenuItem>
                ))}
                <Sep />
              </div>
            ) : (
              <MenuItem
                key={a.key}
                hint={a.hint}
                danger={a.danger}
                disabled={a.disabled}
                onClick={() => {
                  closeMenu()
                  a.run?.()
                }}
              >
                {a.label}
              </MenuItem>
            )
          )}
        </FloatMenu>
      )}

      {/* Submenú desde la barra (Reset ▾) */}
      {sub && (
        <FloatMenu at={sub.at} onClose={closeSub} width={300}>
          {sub.acts.map((s) => (
            <MenuItem
              key={s.key}
              hint={s.hint}
              danger={s.danger}
              disabled={s.disabled}
              onClick={() => {
                closeSub()
                s.run?.()
              }}
            >
              {s.label}
            </MenuItem>
          ))}
          <div className="px-2 pt-1 pb-0.5 text-[11px] text-muted">Los commits se respaldan en refs/kerbero/backup; los cambios sin commitear no.</div>
        </FloatMenu>
      )}

      {explain && <AiExplainDialog p={p} target={{ kind: 'commit', rev: explain.rev, title: explain.title }} onClose={closeExplain} />}
      {squash && <SquashDialog p={p} rows={squash} run={run} onClose={closeSquash} onDone={() => setSel(new Set())} />}
    </div>
  )
}

/** Conjunto de hashes de commit entre dos índices (incluidos). */
function rangeFrom(rows: GraphRow[], a: number, b: number): Set<string> {
  const out = new Set<string>()
  for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
    const r = rows[i]
    if (r && isCommit(r)) out.add(r.hash)
  }
  return out
}
