import { Check, ChevronDown, ChevronRight, ChevronUp, Info, Minus, Plus, Search, Undo2, X } from 'lucide-react'
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode
} from 'react'
import { buildPatch, highlightTokens, parseDiff, useDiffPrefs, wordDiff, type DiffFile, type DiffHunk, type DiffLine } from '../lib/diff'
import ImageDiff, { isImagePath } from './ImageDiff'
import { Button, Segmented } from './ui'

type Actions = 'stage' | 'unstage' | null
type Op = 'stage' | 'discard' | 'unstage'
type ApplyMode = { cached: boolean; reverse: boolean }

export interface DiffViewerProps {
  text: string
  loading?: boolean
  error?: string | null
  title?: ReactNode
  path?: string
  actions?: Actions
  onApply?: (patch: string, mode: ApplyMode, label: string) => void
  busy?: boolean
  emptyText?: string
  /** Línea del lado nuevo a la que saltar y resaltar brevemente (p. ej. un hallazgo de revisión). */
  focusLine?: number | null
  /**
   * Contexto para mostrar las imágenes como imagen (git.imagePair) en lugar del texto del diff.
   * Mismo significado que en git.imagePair: sin a/b, cambios locales (con `staged`, el índice);
   * solo `b`, el diff de ese commit; `a` y `b`, entre dos revisiones.
   */
  imageCtx?: ImageCtx
}

export interface ImageCtx {
  projectId: number
  a?: string
  b?: string
  staged?: boolean
  /** `b` alternativo para archivos nuevos que no estén en `b` (sin seguimiento de un stash). */
  newFilesB?: string
}

/** Resaltado temporal de la fila enfocada con `focusLine`. */
const FLASH = 'outline-2 -outline-offset-2 outline-warn bg-warn/15'

/** Filas que se pintan de una vez; el resto, con «Mostrar más». */
const CHUNK = 3000

const MODES: Record<Op, ApplyMode> = {
  stage: { cached: true, reverse: false },
  discard: { cached: false, reverse: true },
  unstage: { cached: true, reverse: true }
}

// ── Modelo de filas ────────────────────────────────────────────────────

type Row =
  | { t: 'file'; f: number }
  | { t: 'note'; f: number; text: string }
  | { t: 'image'; f: number }
  | { t: 'hunk'; f: number; h: number }
  | { t: 'line'; f: number; h: number; l: number; pair: number }
  | { t: 'split'; f: number; h: number; a: number; b: number }
  | { t: 'meta'; f: number; h: number; l: number }
  | { t: 'more'; hidden: number }

const isNoEol = (l: DiffLine | undefined): boolean => !!l && l.kind === 'meta' && !l.text.includes('truncado')
const isCombined = (file: DiffFile): boolean => /^diff --(cc|combined) /.test(file.header[0] ?? '')
const fileName = (file: DiffFile, fallback?: string): string => file.newPath ?? file.oldPath ?? fallback ?? ''
const key = (f: number, h: number, l: number): string => `${f}:${h}:${l}`

/** Un hunk está completo si sus líneas cuadran con la cabecera (no lo cortó el truncado). */
function complete(h: DiffHunk): boolean {
  let o = 0
  let n = 0
  for (const l of h.lines) {
    if (l.kind === 'ctx') {
      o++
      n++
    } else if (l.kind === 'del') o++
    else if (l.kind === 'add') n++
  }
  // El corte también puede caer dentro de la última línea contada.
  return o === h.oldLines && n === h.newLines && !h.lines.some((l) => l.kind === 'meta' && l.text.includes('truncado'))
}

/** Empareja bloques -/+ por posición (vista dividida y diff por palabras). */
function pairHunk(h: DiffHunk): { pairs: { a: number; b: number; meta?: number }[]; partner: number[] } {
  const L = h.lines
  const pairs: { a: number; b: number; meta?: number }[] = []
  const partner = new Array<number>(L.length).fill(-1)
  let i = 0
  while (i < L.length) {
    const k = L[i]!.kind
    if (k === 'ctx') {
      pairs.push({ a: i, b: i })
      i++
    } else if (k === 'meta') {
      if (!isNoEol(L[i])) pairs.push({ a: -1, b: -1, meta: i })
      i++
    } else {
      const dels: number[] = []
      const adds: number[] = []
      while (i < L.length) {
        const kk = L[i]!.kind
        if (kk === 'del') dels.push(i)
        else if (kk === 'add') adds.push(i)
        else if (!(kk === 'meta' && isNoEol(L[i]))) break
        i++
      }
      for (let j = 0; j < Math.max(dels.length, adds.length); j++) {
        const a = dels[j] ?? -1
        const b = adds[j] ?? -1
        if (a >= 0 && b >= 0) {
          partner[a] = b
          partner[b] = a
        }
        pairs.push({ a, b })
      }
    }
  }
  return { pairs, partner }
}

function buildRows(files: DiffFile[], split: boolean, collapsed: Set<number>, images: boolean, fallback?: string): Row[] {
  const rows: Row[] = []
  files.forEach((file, f) => {
    rows.push({ t: 'file', f })
    if (collapsed.has(f)) return
    // Imágenes: se ven como imagen; las de texto (SVG) conservan además sus hunks.
    if (images && isImagePath(fileName(file, fallback))) {
      rows.push({ t: 'image', f })
      if (file.binary) return
    }
    if (file.binary) rows.push({ t: 'note', f, text: 'Archivo binario: no se muestra su contenido.' })
    else if (isCombined(file)) rows.push({ t: 'note', f, text: 'Diff combinado (conflicto): no se puede mostrar aquí.' })
    else if (!file.hunks.length) {
      rows.push({
        t: 'note',
        f,
        text: file.modeChange ? 'Solo cambia el modo del archivo.' : file.renamed ? 'Renombrado sin cambios de contenido.' : 'Sin cambios de texto.'
      })
    }
    file.hunks.forEach((hk, h) => {
      rows.push({ t: 'hunk', f, h })
      const { pairs, partner } = pairHunk(hk)
      if (split) {
        for (const p of pairs) rows.push(p.meta != null ? { t: 'meta', f, h, l: p.meta } : { t: 'split', f, h, a: p.a, b: p.b })
      } else hk.lines.forEach((_, l) => rows.push({ t: 'line', f, h, l, pair: partner[l]! }))
    })
  })
  return rows
}

// ── Pintado de una línea por capas ─────────────────────────────────────

type Range = { s: number; e: number; cls: string }
const INV = '§inv'

/** Parte el texto por todos los bordes de las capas y combina sus clases. */
function paint(text: string, layers: Range[][]): { text: string; cls: string }[] {
  const cuts = new Set<number>([0, text.length])
  for (const L of layers) for (const r of L) cuts.add(r.s).add(r.e)
  const pts = [...cuts].filter((x) => x >= 0 && x <= text.length).sort((a, b) => a - b)
  const ptr = layers.map(() => 0)
  const out: { text: string; cls: string }[] = []
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k]!
    const b = pts[k + 1]!
    if (a === b) continue
    const cls: string[] = []
    layers.forEach((L, li) => {
      while (ptr[li]! < L.length && L[ptr[li]!]!.e <= a) ptr[li]!++
      const r = L[ptr[li]!]
      if (r && r.s <= a && r.e >= b) cls.push(r.cls)
    })
    out.push({ text: text.slice(a, b), cls: cls.join(' ') })
  }
  return out
}

function searchRanges(text: string, q: string, current: boolean): Range[] {
  if (!q) return []
  const out: Range[] = []
  const hay = text.toLowerCase()
  const cls = current ? 'bg-warn/60! text-ink' : 'bg-warn/30!'
  for (let i = hay.indexOf(q); i >= 0; i = hay.indexOf(q, i + q.length)) out.push({ s: i, e: i + q.length, cls })
  return out
}

function invisibleRanges(text: string): Range[] {
  const out: Range[] = []
  const trail = text.replace(/[ \t]+$/, '').length
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\t' || (c === ' ' && i >= trail)) out.push({ s: i, e: i + 1, cls: `text-dash ${INV}` })
  }
  return out
}

const Code = memo(function Code({
  text,
  path,
  pairText,
  side,
  word,
  inv,
  q,
  current
}: {
  text: string
  path: string
  pairText: string | null
  side: 'a' | 'b' | null
  word: boolean
  inv: boolean
  q: string
  current: boolean
}) {
  const base = useMemo(() => {
    let at = 0
    const r: Range[] = []
    for (const t of highlightTokens(text, path)) {
      if (t.cls) r.push({ s: at, e: at + t.text.length, cls: t.cls })
      at += t.text.length
    }
    return r
  }, [text, path])
  const words = useMemo(() => {
    if (!word || pairText == null || !side) return []
    const d = wordDiff(side === 'a' ? text : pairText, side === 'a' ? pairText : text)[side]
    let at = 0
    let changed = 0
    const r: Range[] = []
    for (const s of d) {
      if (s.changed) {
        r.push({ s: at, e: at + s.text.length, cls: side === 'a' ? 'bg-diff-del-word rounded-[2px]' : 'bg-diff-add-word rounded-[2px]' })
        changed += s.text.length
      }
      at += s.text.length
    }
    // Si casi todo cambió, resaltar por palabras solo mete ruido.
    return changed > text.length * 0.7 ? [] : r
  }, [word, pairText, side, text])
  const pieces = useMemo(
    () => paint(text, [base, words, inv ? invisibleRanges(text) : [], searchRanges(text, q, current)]),
    [text, base, words, inv, q, current]
  )
  return (
    <>
      {pieces.map((p, i) => {
        const isInv = p.cls.includes(INV)
        const t = isInv ? p.text.replace(/\t/g, '→\t').replace(/ /g, '·') : p.text
        const cls = isInv ? p.cls.replace(INV, '') : p.cls
        return cls.trim() ? (
          <span key={i} className={cls}>
            {t}
          </span>
        ) : (
          t
        )
      })}
    </>
  )
})

// ── Celdas ─────────────────────────────────────────────────────────────

const lineBg = (k: DiffLine['kind'] | undefined): string => (k === 'add' ? 'bg-diff-add' : k === 'del' ? 'bg-diff-del' : '')
/** Medianil (números de línea): un tono más fuerte que la línea. */
const gutterBg = (k: DiffLine['kind'] | undefined): string => (k === 'add' ? 'bg-diff-add-gutter' : k === 'del' ? 'bg-diff-del-gutter' : '')
const signOf = (k: DiffLine['kind']): string => (k === 'add' ? '+' : k === 'del' ? '−' : ' ')
const signCls = (k: DiffLine['kind']): string => (k === 'add' ? 'text-diff-add-ink' : k === 'del' ? 'text-diff-del-ink' : 'text-muted')

interface CellCtx {
  path: string
  word: boolean
  inv: boolean
  wrap: boolean
  q: string
  selectable: boolean
  onToggle: (k: string, shift: boolean) => void
}

function Gutter({ k, line, selected, ctx, enabled }: { k: string; line: DiffLine | undefined; selected: boolean; ctx: CellCtx; enabled: boolean }) {
  const change = !!line && (line.kind === 'add' || line.kind === 'del')
  if (!ctx.selectable || !change || !enabled) return <div className={gutterBg(line?.kind)} />
  const no = line.kind === 'add' ? line.newNo : line.oldNo
  return (
    <div className={`flex items-start justify-center ${gutterBg(line.kind)}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Seleccionar línea ${line.kind === 'add' ? '+' : '−'}${no ?? ''}`}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => ctx.onToggle(k, e.shiftKey)}
        onKeyDown={(e) => {
          // Espacio marca la línea (Mayús+Espacio, rango); el botón ya responde a Enter.
          if (e.key === ' ') {
            e.preventDefault()
            e.stopPropagation()
            ctx.onToggle(k, e.shiftKey)
          }
        }}
        className="flex h-[1.55em] w-5 items-center justify-center border-0 bg-transparent p-0 outline-none focus-visible:ring-1 focus-visible:ring-focus"
      >
        <span
          className={`flex size-3 items-center justify-center rounded-[3px] border ${
            selected ? 'border-link bg-link text-primary-ink' : 'border-line-strong bg-card opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100'
          }`}
        >
          {selected && <Check size={9} strokeWidth={3.5} />}
        </span>
      </button>
    </div>
  )
}

function LineNo({ n, line, onClick }: { n: number | null; line: DiffLine | undefined; onClick?: (e: MouseEvent) => void }) {
  return (
    <div
      onMouseDown={onClick ? (e) => e.preventDefault() : undefined}
      onClick={onClick}
      className={`min-w-9 px-1.5 text-right text-muted tabular-nums ${gutterBg(line?.kind)} ${onClick ? 'cursor-pointer hover:text-ink' : ''}`}
    >
      {n ?? ''}
    </div>
  )
}

function CodeCell({
  line,
  pairText,
  ctx,
  current,
  noEol,
  border
}: {
  line: DiffLine | undefined
  pairText: string | null
  ctx: CellCtx
  current: boolean
  noEol?: boolean
  border?: boolean
}) {
  const ws = ctx.wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
  if (!line) return <div className={`bg-panel/60 ${border ? 'border-r border-line-soft' : ''}`} />
  if (line.kind === 'meta') return <div className={`selectable pr-4 pl-1 text-muted italic ${ws}`}>{line.text}</div>
  return (
    <div className={`selectable pr-4 pl-1 ${ws} ${lineBg(line.kind)} ${border ? 'border-r border-line-soft' : ''}`}>
      <span aria-hidden className={`inline-block w-3.5 select-none ${signCls(line.kind)}`}>
        {signOf(line.kind)}
      </span>
      <Code
        text={line.text}
        path={ctx.path}
        pairText={pairText}
        side={line.kind === 'del' ? 'a' : line.kind === 'add' ? 'b' : null}
        word={ctx.word}
        inv={ctx.inv}
        q={ctx.q}
        current={current}
      />
      {noEol && (
        <span title="Sin salto de línea al final del archivo" className="ml-1.5 select-none rounded bg-seg px-1 font-sans text-[10px] text-muted">
          sin salto final
        </span>
      )}
    </div>
  )
}

// ── Filas ──────────────────────────────────────────────────────────────

const UnifiedRow = memo(function UnifiedRow({
  idx,
  f,
  h,
  l,
  line,
  pairText,
  selected,
  enabled,
  current,
  flash,
  ctx
}: {
  idx: number
  f: number
  h: number
  l: number
  line: DiffLine
  pairText: string | null
  selected: boolean
  enabled: boolean
  current: boolean
  flash?: boolean
  ctx: CellCtx
}) {
  const k = key(f, h, l)
  const change = line.kind === 'add' || line.kind === 'del'
  const click = ctx.selectable && change && enabled ? (e: MouseEvent) => ctx.onToggle(k, e.shiftKey) : undefined
  return (
    <div
      data-row={idx}
      className={`group/row col-span-full grid grid-cols-subgrid ${selected ? 'shadow-[inset_3px_0_0_var(--color-link)]' : ''} ${flash ? FLASH : ''}`}
    >
      <Gutter k={k} line={line} selected={selected} ctx={ctx} enabled={enabled} />
      <LineNo n={line.oldNo} line={line} onClick={click} />
      <LineNo n={line.newNo} line={line} onClick={click} />
      <CodeCell line={line} pairText={pairText} ctx={ctx} current={current} />
    </div>
  )
})

const SplitRow = memo(function SplitRow({
  idx,
  f,
  h,
  a,
  b,
  la,
  lb,
  noEolA,
  noEolB,
  selA,
  selB,
  enabled,
  current,
  flash,
  ctx
}: {
  idx: number
  f: number
  h: number
  a: number
  b: number
  la: DiffLine | undefined
  lb: DiffLine | undefined
  noEolA: boolean
  noEolB: boolean
  selA: boolean
  selB: boolean
  enabled: boolean
  current: boolean
  flash?: boolean
  ctx: CellCtx
}) {
  const ka = key(f, h, a)
  const kb = key(f, h, b)
  const ctxLine = la?.kind === 'ctx'
  const canA = ctx.selectable && enabled && la?.kind === 'del'
  const canB = ctx.selectable && enabled && lb?.kind === 'add'
  return (
    <div data-row={idx} className={`col-span-full grid grid-cols-subgrid ${flash ? FLASH : ''}`}>
      <div className={`group/row col-span-3 grid grid-cols-subgrid ${selA ? 'shadow-[inset_3px_0_0_var(--color-link)]' : ''}`}>
        <Gutter k={ka} line={la} selected={selA} ctx={ctx} enabled={enabled} />
        <LineNo n={la?.oldNo ?? null} line={la} onClick={canA ? (e) => ctx.onToggle(ka, e.shiftKey) : undefined} />
        <CodeCell line={la} pairText={la?.kind === 'del' && lb?.kind === 'add' ? lb.text : null} ctx={ctx} current={current} noEol={noEolA} border />
      </div>
      <div className={`group/row col-span-3 grid grid-cols-subgrid ${selB ? 'shadow-[inset_3px_0_0_var(--color-link)]' : ''}`}>
        <Gutter k={kb} line={ctxLine ? undefined : lb} selected={selB} ctx={ctx} enabled={enabled} />
        <LineNo n={lb?.newNo ?? null} line={lb} onClick={canB ? (e) => ctx.onToggle(kb, e.shiftKey) : undefined} />
        <CodeCell line={lb} pairText={lb?.kind === 'add' && la?.kind === 'del' ? la.text : null} ctx={ctx} current={current} noEol={noEolB} />
      </div>
    </div>
  )
})

const HunkRow = memo(function HunkRow({
  idx,
  hunk,
  actions,
  enabled,
  busy,
  onHunk
}: {
  idx: number
  hunk: DiffHunk
  actions: Actions
  enabled: boolean
  busy: boolean
  onHunk: (op: Op) => void
}) {
  return (
    <div data-row={idx} data-hunk className="col-span-full flex scroll-mt-10 items-center gap-2 border-y border-line-soft bg-panel">
      <div className="sticky left-0 min-w-0 truncate px-3 py-[3px] text-[11px] text-link">{hunk.header}</div>
      {actions && (
        <div className="sticky right-0 ml-auto flex flex-none items-center gap-1 bg-panel px-2 py-[3px] font-sans">
          {!enabled ? (
            <span className="text-[11px] text-muted">Hunk incompleto (diff truncado)</span>
          ) : actions === 'stage' ? (
            <>
              <HunkBtn label="Descartar hunk" danger disabled={busy} onClick={() => onHunk('discard')}>
                <Undo2 size={12} />
              </HunkBtn>
              <HunkBtn label="Preparar hunk" disabled={busy} onClick={() => onHunk('stage')}>
                <Plus size={12} />
              </HunkBtn>
            </>
          ) : (
            <HunkBtn label="Quitar hunk" disabled={busy} onClick={() => onHunk('unstage')}>
              <Minus size={12} />
            </HunkBtn>
          )}
        </div>
      )}
    </div>
  )
})

function HunkBtn({ label, danger, disabled, onClick, children }: { label: string; danger?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-md border border-line-strong bg-card px-1.5 py-px text-[11px] font-medium ${
        danger ? 'text-danger hover:bg-danger-bg' : 'text-ink hover:bg-hover'
      }`}
    >
      {children}
      {label}
    </button>
  )
}

function FileRow({ idx, file, fallback, collapsed, onToggle }: { idx: number; file: DiffFile; fallback?: string; collapsed: boolean; onToggle: () => void }) {
  const stats = useMemo(() => {
    let add = 0
    let del = 0
    for (const h of file.hunks) for (const l of h.lines) l.kind === 'add' ? add++ : l.kind === 'del' && del++
    return { add, del }
  }, [file])
  const badge = 'flex-none rounded px-1.5 py-px text-[10.5px] font-medium'
  return (
    <div data-row={idx} className="sticky top-0 z-[3] col-span-full border-b border-line bg-card font-sans">
      <div className="sticky left-0 flex max-w-full items-center gap-2 px-2 py-1.5 text-[12px]">
        <button
          type="button"
          aria-label={collapsed ? 'Expandir archivo' : 'Contraer archivo'}
          aria-expanded={!collapsed}
          onClick={onToggle}
          className="flex size-5 flex-none items-center justify-center rounded border-0 bg-transparent text-sub hover:bg-hover"
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        </button>
        <span className="min-w-0 truncate font-mono font-medium">
          {file.renamed && file.oldPath && file.newPath ? (
            <>
              <span className="text-muted">{file.oldPath}</span> → {file.newPath}
            </>
          ) : (
            fileName(file, fallback)
          )}
        </span>
        {file.isNew && <span className={`${badge} bg-ok-bg text-ok`}>Nuevo</span>}
        {file.isDeleted && <span className={`${badge} bg-danger-bg text-danger`}>Eliminado</span>}
        {file.renamed && <span className={`${badge} bg-seg text-sub`}>Renombrado</span>}
        {file.binary && <span className={`${badge} bg-seg text-muted`}>Binario</span>}
        {file.modeChange && (
          <span className={`${badge} bg-seg font-mono text-warn-ink`} title="Cambio de modo del archivo">
            {file.modeChange.old} → {file.modeChange.new}
            {file.modeChange.new.endsWith('755') ? ' (ejecutable)' : file.modeChange.old.endsWith('755') ? ' (ya no ejecutable)' : ''}
          </span>
        )}
        {!file.binary && (stats.add > 0 || stats.del > 0) && (
          <span className="ml-auto flex-none font-mono text-[11px]">
            <span className="text-ok">+{stats.add}</span> <span className="text-danger">−{stats.del}</span>
          </span>
        )}
      </div>
    </div>
  )
}

// ── Barra superior ─────────────────────────────────────────────────────

function Toggle({ on, label, onClick, disabled, title }: { on: boolean; label: string; onClick: () => void; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`rounded-md border px-2 py-[3px] text-[11.5px] font-medium whitespace-nowrap ${
        on ? 'border-line-strong bg-sel text-ink' : 'border-transparent bg-transparent text-sub hover:bg-hover'
      }`}
    >
      {label}
    </button>
  )
}

function IconBtn({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover"
    >
      {children}
    </button>
  )
}

// ── Visor ──────────────────────────────────────────────────────────────

export default function DiffViewer({
  text,
  loading,
  error,
  title,
  path,
  actions = null,
  onApply,
  busy = false,
  emptyText = 'Sin diferencias',
  focusLine = null,
  imageCtx
}: DiffViewerProps) {
  const prefs = useDiffPrefs()
  const files = useMemo(() => parseDiff(text), [text])
  const truncated = useMemo(() => /^(\\ |… )\(diff truncado\)\s*$/m.test(text), [text])
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())
  const [limit, setLimit] = useState(CHUNK)
  const [sel, setSel] = useState<Set<string>>(() => new Set())
  const [q, setQ] = useState('')
  const [cur, setCur] = useState(0)
  const [, setTick] = useState(0)
  const anchor = useRef<string | null>(null)
  const pending = useRef<{ row: number; block: ScrollLogicalPosition } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const selectable = !!actions && !!onApply

  // Un diff nuevo empieza limpio.
  useEffect(() => {
    setLimit(CHUNK)
    setSel(new Set())
    setCollapsed(new Set())
    anchor.current = null
  }, [text])

  const hasImg = !!imageCtx
  const rows = useMemo(() => buildRows(files, prefs.split, collapsed, hasImg, path), [files, prefs.split, collapsed, hasImg, path])
  const hunkOk = useMemo(() => files.map((file) => file.hunks.map((h) => !file.binary && !isCombined(file) && complete(h))), [files])

  // Orden de las líneas seleccionables por archivo, para rangos con Shift.
  const order = useMemo(() => {
    const pos = new Map<string, number>()
    files.forEach((file, f) => {
      let n = 0
      file.hunks.forEach((h, hi) =>
        h.lines.forEach((l, li) => {
          if (l.kind === 'add' || l.kind === 'del') pos.set(key(f, hi, li), n++)
        })
      )
    })
    return pos
  }, [files])

  const onToggle = useCallback(
    (k: string, shift: boolean) => {
      const a = anchor.current
      setSel((prev) => {
        const next = new Set(prev)
        const f = k.split(':')[0]
        if (shift && a && a !== k && a.split(':')[0] === f && order.has(a)) {
          const [lo, hi] = [order.get(a)!, order.get(k)!].sort((x, y) => x - y)
          for (const [kk, p] of order) {
            if (p >= lo! && p <= hi! && kk.split(':')[0] === f) {
              const [, h] = kk.split(':')
              if (hunkOk[+f!]?.[+h!]) next.add(kk)
            }
          }
        } else if (next.has(k)) next.delete(k)
        else next.add(k)
        return next
      })
      if (!shift || !a) anchor.current = k
    },
    [order, hunkOk]
  )

  // Búsqueda: filas que contienen el texto.
  const dq = useDeferredValue(q.trim().toLowerCase())
  const matches = useMemo(() => {
    if (!dq) return []
    const out: number[] = []
    const has = (l: DiffLine | undefined): boolean => !!l && l.kind !== 'meta' && l.text.toLowerCase().includes(dq)
    rows.forEach((r, i) => {
      if (r.t === 'line') {
        if (has(files[r.f]!.hunks[r.h]!.lines[r.l])) out.push(i)
      } else if (r.t === 'split') {
        const L = files[r.f]!.hunks[r.h]!.lines
        if (has(L[r.a]) || has(L[r.b])) out.push(i)
      }
    })
    return out
  }, [dq, rows, files])
  // Solo al cambiar el texto buscado se salta a la primera coincidencia; si cambian las filas
  // (preparar un hunk, contraer, cambiar de vista) se conserva la posición.
  const scrollRef = useRef<(row: number) => void>(() => {})
  const lastDq = useRef(dq)
  useEffect(() => {
    if (lastDq.current === dq) return
    lastDq.current = dq
    setCur(0)
    if (matches.length) scrollRef.current(matches[0]!)
  }, [dq, matches])
  const curRow = matches.length ? matches[Math.min(cur, matches.length - 1)]! : -1

  const scrollToRow = useCallback(
    (row: number, block: ScrollLogicalPosition = 'center') => {
      if (row < 0) return
      if (row >= limit) setLimit(Math.min(rows.length, row + CHUNK))
      pending.current = { row, block }
      setTick((t) => t + 1)
    },
    [limit, rows.length]
  )
  scrollRef.current = scrollToRow
  useEffect(() => {
    const p = pending.current
    if (!p) return
    const el = scroller.current?.querySelector<HTMLElement>(`[data-row="${p.row}"]`)
    if (el) {
      el.scrollIntoView({ block: p.block })
      pending.current = null
    }
  })

  // Salto a `focusLine`: la fila cuya línea nueva coincide o, si no está en el diff, la más cercana.
  const focusRow = useMemo(() => {
    if (focusLine == null) return -1
    let best = -1
    let dist = Infinity
    rows.forEach((r, i) => {
      const L = r.t === 'line' || r.t === 'split' ? files[r.f]!.hunks[r.h]!.lines : null
      const no = r.t === 'line' ? L![r.l]!.newNo : r.t === 'split' ? (L![r.b]?.newNo ?? null) : null
      if (no == null) return
      const d = Math.abs(no - focusLine)
      if (d < dist) {
        dist = d
        best = i
      }
    })
    return best
  }, [focusLine, rows, files])
  const [flash, setFlash] = useState<number | null>(null)
  const focused = useRef<string | null>(null)
  useEffect(() => {
    if (focusRow < 0) return
    const k = `${focusLine}|${prefs.split}|${text}`
    if (focused.current === k) return
    focused.current = k
    scrollToRow(focusRow)
    setFlash(focusRow)
  }, [focusRow, focusLine, prefs.split, text, scrollToRow])
  useEffect(() => {
    if (flash == null) return
    const t = window.setTimeout(() => setFlash(null), 1800)
    return () => window.clearTimeout(t)
  }, [flash])

  const stepMatch = (d: number): void => {
    if (!matches.length) return
    const n = (Math.min(cur, matches.length - 1) + d + matches.length) % matches.length
    setCur(n)
    scrollToRow(matches[n]!)
  }

  const hunkRows = useMemo(() => rows.flatMap((r, i) => (r.t === 'hunk' ? [i] : [])), [rows])
  const stepHunk = (d: number): void => {
    const c = scroller.current
    if (!c || !hunkRows.length) return
    const top = c.getBoundingClientRect().top + 40
    const els = [...c.querySelectorAll<HTMLElement>('[data-hunk]')].map((el) => ({ row: +el.dataset.row!, y: el.getBoundingClientRect().top }))
    let target: number | undefined
    if (d > 0) {
      target = els.find((e) => e.y > top + 4)?.row
      if (target == null) target = hunkRows.find((r) => r >= limit)
    } else target = [...els].reverse().find((e) => e.y < top - 4)?.row
    if (target != null) scrollToRow(target, 'start')
  }

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
      return
    }
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return
    if (e.key === 'n') {
      e.preventDefault()
      stepHunk(1)
    } else if (e.key === 'p') {
      e.preventDefault()
      stepHunk(-1)
    } else if (e.key === 'Escape' && sel.size) setSel(new Set())
  }

  // ── Aplicar parches ──
  const label = (op: Op, what: 'hunk' | 'lines'): string =>
    what === 'hunk'
      ? { stage: 'Hunk preparado', discard: 'Hunk descartado', unstage: 'Hunk quitado de preparados' }[op]
      : { stage: 'Líneas preparadas', discard: 'Líneas descartadas', unstage: 'Líneas quitadas de preparados' }[op]

  const confirmDiscard = (what: 'hunk' | 'lines', n: number): Promise<boolean> =>
    window.kerbero.confirm({
      message: what === 'hunk' ? '¿Descartar este hunk?' : `¿Descartar ${n} ${n === 1 ? 'línea' : 'líneas'}?`,
      detail: 'Los cambios se pierden del árbol de trabajo y no se pueden recuperar.',
      confirmLabel: 'Descartar',
      danger: true
    })

  const applyHunk = async (f: number, h: number, op: Op): Promise<void> => {
    if (!onApply) return
    const patch = buildPatch(files[f]!, [{ hunk: h }], op !== 'stage')
    if (!patch) return
    if (op === 'discard' && !(await confirmDiscard('hunk', 1))) return
    onApply(patch, MODES[op], label(op, 'hunk'))
    setSel(new Set())
  }

  const applySel = async (op: Op): Promise<void> => {
    if (!onApply || !sel.size) return
    const byFile = new Map<number, Map<number, Set<number>>>()
    for (const k of sel) {
      const [f, h, l] = k.split(':').map(Number) as [number, number, number]
      if (!hunkOk[f]?.[h]) continue
      const fm = byFile.get(f) ?? new Map<number, Set<number>>()
      const s = fm.get(h) ?? new Set<number>()
      s.add(l)
      fm.set(h, s)
      byFile.set(f, fm)
    }
    const patch = [...byFile]
      .map(([f, fm]) => buildPatch(files[f]!, [...fm].map(([hunk, lines]) => ({ hunk, lines })), op !== 'stage'))
      .join('')
    if (!patch) return
    if (op === 'discard' && !(await confirmDiscard('lines', sel.size))) return
    onApply(patch, MODES[op], label(op, 'lines'))
    setSel(new Set())
  }
  const hunkHandlers = useRef(new Map<string, (op: Op) => void>())
  const applyRef = useRef(applyHunk)
  applyRef.current = applyHunk
  const hunkHandler = (f: number, h: number): ((op: Op) => void) => {
    const k = `${f}:${h}`
    let fn = hunkHandlers.current.get(k)
    if (!fn) {
      fn = (op) => void applyRef.current(f, h, op)
      hunkHandlers.current.set(k, fn)
    }
    return fn
  }

  const ctx: CellCtx = useMemo(
    () => ({
      path: path ?? '',
      word: prefs.wordDiff,
      inv: prefs.invisibles,
      wrap: prefs.wrap,
      q: dq,
      selectable,
      onToggle
    }),
    [path, prefs.wordDiff, prefs.invisibles, prefs.wrap, dq, selectable, onToggle]
  )
  const fileCtx = useMemo(() => files.map((file) => ({ ...ctx, path: fileName(file, path) || ctx.path })), [files, ctx, path])

  const toggleFile = (f: number): void =>
    setCollapsed((prev) => {
      const n = new Set(prev)
      if (n.has(f)) n.delete(f)
      else n.add(f)
      return n
    })

  // ── Render de filas visibles ──
  const visible = rows.length > limit ? [...rows.slice(0, limit), { t: 'more', hidden: rows.length - limit } as Row] : rows
  const body = visible.map((r, i) => {
    switch (r.t) {
      case 'file':
        return <FileRow key={`f${r.f}`} idx={i} file={files[r.f]!} fallback={path} collapsed={collapsed.has(r.f)} onToggle={() => toggleFile(r.f)} />
      case 'note':
        return (
          <div key={`n${r.f}`} data-row={i} className="col-span-full px-4 py-3 font-sans text-[12px] text-muted">
            {r.text}
          </div>
        )
      case 'image': {
        const file = files[r.f]!
        const name = fileName(file, path)
        return (
          <div key={`i${r.f}`} data-row={i} className="col-span-full">
            <ImageDiff
              key={`${name}|${file.oldPath ?? ''}`}
              projectId={imageCtx!.projectId}
              file={name}
              oldFile={file.renamed && file.oldPath ? file.oldPath : undefined}
              a={imageCtx!.a}
              b={imageCtx!.b}
              staged={imageCtx!.staged}
              altB={file.isNew ? imageCtx!.newFilesB : undefined}
            />
          </div>
        )
      }
      case 'hunk':
        return (
          <HunkRow
            key={`h${r.f}:${r.h}`}
            idx={i}
            hunk={files[r.f]!.hunks[r.h]!}
            actions={selectable ? actions : null}
            enabled={hunkOk[r.f]![r.h]!}
            busy={busy}
            onHunk={hunkHandler(r.f, r.h)}
          />
        )
      case 'line': {
        const L = files[r.f]!.hunks[r.h]!.lines
        return (
          <UnifiedRow
            key={`l${r.f}:${r.h}:${r.l}`}
            idx={i}
            f={r.f}
            h={r.h}
            l={r.l}
            line={L[r.l]!}
            pairText={r.pair >= 0 ? L[r.pair]!.text : null}
            selected={sel.has(key(r.f, r.h, r.l))}
            enabled={hunkOk[r.f]![r.h]!}
            current={i === curRow}
            flash={i === flash}
            ctx={fileCtx[r.f]!}
          />
        )
      }
      case 'split': {
        const L = files[r.f]!.hunks[r.h]!.lines
        return (
          <SplitRow
            key={`s${r.f}:${r.h}:${r.a}:${r.b}`}
            idx={i}
            f={r.f}
            h={r.h}
            a={r.a}
            b={r.b}
            la={L[r.a]}
            lb={L[r.b]}
            noEolA={r.a >= 0 && isNoEol(L[r.a + 1])}
            noEolB={r.b >= 0 && isNoEol(L[r.b + 1])}
            selA={sel.has(key(r.f, r.h, r.a))}
            selB={sel.has(key(r.f, r.h, r.b))}
            enabled={hunkOk[r.f]![r.h]!}
            current={i === curRow}
            flash={i === flash}
            ctx={fileCtx[r.f]!}
          />
        )
      }
      case 'meta': {
        const line = files[r.f]!.hunks[r.h]!.lines[r.l]!
        return (
          <div key={`m${r.f}:${r.h}:${r.l}`} data-row={i} className="col-span-full px-4 text-muted italic">
            {line.text}
          </div>
        )
      }
      case 'more':
        return (
          <div key="more" data-row={i} className="col-span-full flex items-center gap-2 px-4 py-3 font-sans text-[12px]">
            <span className="text-muted">Quedan {r.hidden.toLocaleString('es')} filas sin mostrar</span>
            <Button size="sm" onClick={() => setLimit((n) => n + CHUNK)}>
              Mostrar más
            </Button>
            <Button size="sm" onClick={() => setLimit(rows.length)}>
              Mostrar todo
            </Button>
          </div>
        )
    }
  })

  const cols = prefs.split
    ? prefs.wrap
      ? 'grid-cols-[auto_auto_minmax(0,1fr)_auto_auto_minmax(0,1fr)]'
      : 'grid-cols-[auto_auto_minmax(max-content,1fr)_auto_auto_minmax(max-content,1fr)]'
    : prefs.wrap
      ? 'grid-cols-[auto_auto_auto_minmax(0,1fr)]'
      : 'grid-cols-[auto_auto_auto_minmax(max-content,1fr)]'

  const fixedHint = 'Con acciones de preparado el diff debe ser exacto: espacios y contexto quedan fijos.'
  const empty = !loading && !error && !text.trim()

  return (
    <div ref={root} tabIndex={-1} onKeyDown={onKey} className="relative flex h-full min-h-0 flex-col outline-none">
      {/* Barra superior */}
      <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line-soft px-3 py-1.5 text-[12px]">
        {title != null && <div className="min-w-[180px] flex-1 basis-[220px] truncate font-medium">{title}</div>}
        <div className={`flex flex-wrap items-center gap-1 ${title == null ? 'flex-1' : ''}`}>
          <Segmented
            value={prefs.split ? 'split' : 'unified'}
            options={[
              { value: 'unified', label: 'Unificado' },
              { value: 'split', label: 'Dividido' }
            ]}
            onChange={(v) => prefs.set({ split: v === 'split' })}
          />
          <Toggle on={prefs.wordDiff} label="Palabras" title="Resaltar las palabras que cambian" onClick={() => prefs.set({ wordDiff: !prefs.wordDiff })} />
          <Toggle on={prefs.invisibles} label="Invisibles" title="Mostrar tabs (→) y espacios finales (·)" onClick={() => prefs.set({ invisibles: !prefs.invisibles })} />
          <Toggle on={prefs.wrap} label="Ajustar" title="Ajustar líneas largas" onClick={() => prefs.set({ wrap: !prefs.wrap })} />
          <Toggle
            on={prefs.ignoreWs && !actions}
            label="Ignorar espacios"
            disabled={!!actions}
            title={actions ? fixedHint : 'Ignorar cambios de espacios en blanco'}
            onClick={() => prefs.set({ ignoreWs: !prefs.ignoreWs })}
          />
          <label className="flex items-center gap-1 text-[11.5px] text-sub" title={actions ? fixedHint : 'Líneas de contexto'}>
            Contexto
            <select
              value={actions ? 3 : prefs.context}
              disabled={!!actions}
              onChange={(e) => prefs.set({ context: +e.target.value })}
              className="rounded-md border border-line-strong bg-card px-1 py-px text-[11.5px] outline-none"
            >
              <option value={3}>3</option>
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={200}>Todo</option>
            </select>
          </label>
          {actions && (
            <span title={fixedHint} aria-label={fixedHint} className="flex items-center text-muted">
              <Info size={13} />
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          <div className="flex items-center gap-1 rounded-md border border-line-strong bg-card px-1.5">
            <Search size={12} className="flex-none text-muted" />
            <input
              ref={searchRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  stepMatch(e.shiftKey ? -1 : 1)
                } else if (e.key === 'Escape') {
                  e.stopPropagation()
                  setQ('')
                  root.current?.focus()
                }
              }}
              placeholder="Buscar (⌘F)"
              aria-label="Buscar en el diff"
              className="w-28 border-0 py-[3px] text-[11.5px] outline-none"
            />
            {dq && (
              <span className="flex-none text-[11px] text-muted tabular-nums">
                {matches.length ? `${Math.min(cur, matches.length - 1) + 1}/${matches.length}` : '0'}
              </span>
            )}
          </div>
          <IconBtn label="Coincidencia anterior (⇧⏎)" disabled={!matches.length} onClick={() => stepMatch(-1)}>
            <ChevronUp size={14} />
          </IconBtn>
          <IconBtn label="Coincidencia siguiente (⏎)" disabled={!matches.length} onClick={() => stepMatch(1)}>
            <ChevronDown size={14} />
          </IconBtn>
          <span className="mx-1 h-4 w-px bg-line" aria-hidden />
          <Button size="sm" disabled={!hunkRows.length} onClick={() => stepHunk(-1)} title="Cambio anterior (p)" aria-label="Cambio anterior (p)">
            <ChevronUp size={13} />
          </Button>
          <Button size="sm" disabled={!hunkRows.length} onClick={() => stepHunk(1)} title="Cambio siguiente (n)" aria-label="Cambio siguiente (n)">
            <ChevronDown size={13} />
          </Button>
        </div>
      </div>

      {truncated && (
        <div className="flex flex-none items-center gap-2 border-b border-line-soft bg-panel px-3 py-1.5 text-[12px] text-warn-ink">
          <Info size={13} className="flex-none" />
          El diff es muy grande y se muestra truncado{actions ? '; el último hunk no se puede preparar por partes.' : '.'}
        </div>
      )}

      {/* Cuerpo */}
      <div
        ref={scroller}
        onMouseDown={() => {
          if (document.activeElement !== searchRef.current) root.current?.focus({ preventScroll: true })
        }}
        className="min-h-0 flex-1 overflow-auto bg-code"
      >
        {loading ? (
          <div className="p-6 text-center text-[13px] text-muted">Cargando…</div>
        ) : error ? (
          <div className="selectable m-4 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] text-danger">{error}</div>
        ) : empty && imageCtx && isImagePath(path) ? (
          <ImageDiff key={path} projectId={imageCtx.projectId} file={path!} a={imageCtx.a} b={imageCtx.b} staged={imageCtx.staged} />
        ) : empty ? (
          <div className="p-6 text-center text-[13px] text-muted">{emptyText}</div>
        ) : (
          <div className={`grid ${prefs.wrap ? 'w-full' : 'w-max min-w-full'} ${cols} font-mono text-[11.5px] leading-[1.55] text-ink [tab-size:4]`}>{body}</div>
        )}
      </div>

      {/* Acciones sobre la selección de líneas */}
      {selectable && sel.size > 0 && (
        <div
          role="toolbar"
          aria-label="Acciones sobre las líneas seleccionadas"
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-[10px] border border-field bg-card px-2 py-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
        >
          <span className="px-1 text-[12px] whitespace-nowrap text-sub">
            {sel.size} {sel.size === 1 ? 'línea' : 'líneas'}
          </span>
          {actions === 'stage' ? (
            <>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void applySel('discard')}>
                <Undo2 size={12} />
                Descartar líneas
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void applySel('stage')}>
                <Plus size={12} />
                Preparar líneas
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void applySel('unstage')}>
              <Minus size={12} />
              Quitar líneas
            </Button>
          )}
          <IconBtn label="Limpiar selección (Esc)" onClick={() => setSel(new Set())}>
            <X size={13} />
          </IconBtn>
        </div>
      )}
    </div>
  )
}
