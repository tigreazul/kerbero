import { useQuery } from '@tanstack/react-query'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  GitBranch,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Tag as TagIcon,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Branch, GitActivity, GitRemote, Project, Refs, StaleBranch, Tag } from '@shared/types'
import { errText, fmtAgo, fmtDate, rpc } from '../lib/api'
import AiExplainDialog from './AiExplainDialog'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'

type Props = {
  p: Project
  run: RunGit
  busy: boolean
  onShowCommit: (hash: string) => void
  onCompare: (a: string, b?: string) => void
  /** Abre el diálogo de merge de `name` en la rama actual. */
  onMerge?: (name: string) => void
  /** Abre el diálogo de rebase de la rama actual sobre `name` (o --onto). */
  onRebase?: (name: string, mode: 'rebase' | 'onto') => void
}

// ───────────────────────── ramas fijadas (por proyecto) ─────────────────────────

interface PinState {
  pins: Record<number, string[]>
  toggle: (projectId: number, name: string) => void
}

const usePins = create<PinState>()(
  persist(
    (set, get) => ({
      pins: {},
      toggle: (projectId, name) => {
        const cur = get().pins[projectId] ?? []
        const next = cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]
        set({ pins: { ...get().pins, [projectId]: next } })
      }
    }),
    { name: 'kerbero-pinned-branches', version: 1, partialize: (s) => ({ pins: s.pins }) }
  )
)

const EMPTY: string[] = []

// ───────────────────────── nombres ─────────────────────────

const PREFIXES = ['feat/', 'fix/', 'chore/', 'docs/', 'refactor/', 'release/']

/** Limpia en vivo: espacios → '-', fuera caracteres que git no acepta en un ref. */
const sanitize = (s: string): string =>
  s
    .replace(/\s+/g, '-')
    .replace(/[~^:?*[\\\u0000-\u001f\u007f]/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-/]+/, '')

/** Validación visual; el motor vuelve a validar con check-ref-format. */
function nameError(s: string): string | null {
  if (!s) return 'Escribe un nombre'
  if (s.includes('..')) return "No puede contener '..'"
  if (s.endsWith('/')) return "No puede terminar en '/'"
  if (s.endsWith('.lock')) return "No puede terminar en '.lock'"
  if (s.endsWith('.')) return "No puede terminar en '.'"
  if (s.includes('@{') || s === '@') return "No puede contener '@{' ni ser '@'"
  if (s.startsWith('.') || s.includes('/.')) return "Ningún tramo puede empezar con '.'"
  return null
}

const field =
  'rounded-lg border border-line-strong bg-card px-2 py-[4px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

function NameInput({
  value,
  onChange,
  onEnter,
  onEscape,
  label,
  placeholder = 'nombre-de-rama',
  prefixes = PREFIXES,
  autoFocus,
  className = 'w-56'
}: {
  value: string
  onChange: (v: string) => void
  onEnter?: () => void
  onEscape?: () => void
  label: string
  placeholder?: string
  prefixes?: string[]
  autoFocus?: boolean
  className?: string
}) {
  const err = value ? nameError(value) : null
  const setPrefix = (pre: string): void => onChange(pre + value.replace(/^[^/]*\//, ''))
  return (
    <span className="inline-flex flex-col gap-1">
      <input
        autoFocus={autoFocus}
        value={value}
        aria-label={label}
        aria-invalid={!!err}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(sanitize(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !nameError(value)) onEnter?.()
          if (e.key === 'Escape') onEscape?.()
        }}
        className={`${field} font-mono ${err ? 'border-danger-line' : ''} ${className}`}
      />
      {prefixes.length > 0 && (
        <span className="flex flex-wrap gap-1">
          {prefixes.map((pre) => (
            <button
              key={pre}
              type="button"
              onClick={() => setPrefix(pre)}
              className={`rounded-[5px] border px-1.5 py-px font-mono text-[10.5px] ${
                value.startsWith(pre) ? 'border-line-strong bg-sel text-ink' : 'border-line bg-card text-sub hover:bg-hover'
              }`}
            >
              {pre}
            </button>
          ))}
        </span>
      )}
      {err && <span className="text-[11.5px] text-danger">{err}</span>}
    </span>
  )
}

// ───────────────────────── menús y utilidades ─────────────────────────

/** Menú flotante con posición fija (no lo recorta el scroll); se abre hacia arriba si no cabe. */
function FloatMenu({ rect, onClose, children, width = 264 }: { rect: DOMRect; onClose: () => void; children: ReactNode; width?: number }) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  // Se abre hacia donde haya más sitio y nunca más alto que ese espacio (con scroll interno).
  const spaceBelow = window.innerHeight - rect.bottom - 12
  const spaceAbove = rect.top - 12
  const below = spaceBelow >= 360 || spaceBelow >= spaceAbove
  const style = {
    right: Math.max(8, window.innerWidth - rect.right),
    width,
    maxHeight: Math.max(120, below ? spaceBelow : spaceAbove),
    ...(below ? { top: rect.bottom + 4 } : { bottom: window.innerHeight - rect.top + 4 })
  }
  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div
        role="menu"
        style={style}
        className="fixed z-20 overflow-y-auto rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
      >
        {children}
      </div>
    </>
  )
}

function MenuItem({
  children,
  hint,
  onClick,
  danger,
  disabled
}: {
  children: ReactNode
  hint?: string
  onClick: () => void
  danger?: boolean
  disabled?: boolean
}) {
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
  return <div className="selectable rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap text-danger">{children}</div>
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="px-3 py-4 text-center text-[12.5px] text-muted">{children}</div>
}

function IconBtn({ label, onClick, children, active, disabled }: { label: string; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode; active?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent hover:bg-hover disabled:opacity-50 ${active ? 'text-ink' : 'text-muted'}`}
    >
      {children}
    </button>
  )
}

const short = (h: string): string => h.slice(0, 7)

/** Agrupa por el segmento antes de '/' en carpetas, cada una en la posición de su primer miembro. */
type Entry<T> = { kind: 'item'; item: T } | { kind: 'folder'; prefix: string; items: T[] }
function groupByPrefix<T>(items: T[], nameOf: (t: T) => string): Entry<T>[] {
  const out: Entry<T>[] = []
  const folders = new Map<string, T[]>()
  for (const it of items) {
    const n = nameOf(it)
    const i = n.indexOf('/')
    if (i <= 0) {
      out.push({ kind: 'item', item: it })
      continue
    }
    const prefix = n.slice(0, i)
    const f = folders.get(prefix)
    if (f) f.push(it)
    else {
      const list = [it]
      folders.set(prefix, list)
      out.push({ kind: 'folder', prefix, items: list })
    }
  }
  return out
}

function Tree<T>({
  items,
  nameOf,
  scope,
  closed,
  toggle,
  forceOpen,
  render
}: {
  items: T[]
  nameOf: (t: T) => string
  scope: string
  closed: Set<string>
  toggle: (key: string) => void
  forceOpen: boolean
  render: (t: T, indent: boolean) => ReactNode
}) {
  const entries = groupByPrefix(items, nameOf)
  return (
    <>
      {entries.map((e) => {
        if (e.kind === 'item') return render(e.item, false)
        const key = `${scope}:${e.prefix}`
        const open = forceOpen || !closed.has(key)
        return (
          <div key={key}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggle(key)}
              className="flex w-full items-center gap-1.5 border-0 border-b border-line-soft bg-transparent px-2.5 py-1.5 text-left text-[12px] text-sub hover:bg-hover"
            >
              {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Folder size={13} />
              <span className="font-mono">{e.prefix}/</span>
              <span className="text-muted">{e.items.length}</span>
            </button>
            {open && e.items.map((it) => render(it, true))}
          </div>
        )
      })}
    </>
  )
}

/** Fijadas primero (orden estable); el resto conserva el orden por fecha del motor. */
function pinnedFirst<T>(items: T[], nameOf: (t: T) => string, pins: string[]): { pinned: T[]; rest: T[] } {
  const pinned: T[] = []
  const rest: T[] = []
  for (const it of items) (pins.includes(nameOf(it)) ? pinned : rest).push(it)
  return { pinned, rest }
}

// ───────────────────────── fila de rama local ─────────────────────────

function Track({ b }: { b: Branch }) {
  if (!b.upstream) return <span className="text-muted">sin upstream</span>
  if (b.gone)
    return (
      <span className="text-warn-ink" title={`Su remoto ${b.upstream} ya no existe`}>
        remoto borrado
      </span>
    )
  return (
    <span className="text-muted" title={`upstream: ${b.upstream}`}>
      {b.ahead || b.behind ? `↑${b.ahead} ↓${b.behind}` : 'al día'}
    </span>
  )
}

function LocalRow({
  b,
  indent,
  pinned,
  current,
  remoteNames,
  busy,
  onPin,
  onSwitch,
  onRename,
  onUpstream,
  onFastForward,
  onCompare,
  onShowCommit,
  onBranchFrom,
  onTagAt,
  onDelete,
  onMerge,
  onRebase,
  onExplain
}: {
  onExplain: () => void
  onMerge?: () => void
  onRebase?: (mode: 'rebase' | 'onto') => void
  b: Branch
  indent: boolean
  pinned: boolean
  current: string | null
  remoteNames: string[]
  busy: boolean
  onPin: () => void
  onSwitch: () => void
  onRename: (newName: string) => void
  onUpstream: (upstream: string | null) => void
  onFastForward: () => void
  onCompare: () => void
  onShowCommit: () => void
  onBranchFrom: () => void
  onTagAt: () => void
  onDelete: () => void
}) {
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [mode, setMode] = useState<null | 'rename' | 'upstream'>(null)
  const [newName, setNewName] = useState(b.name)
  const [up, setUp] = useState(b.upstream ?? '')
  const close = (): void => setRect(null)
  const wtWhy = b.worktree ? `Está abierta en otro worktree (${b.worktree})` : undefined
  const canSwitch = !b.current && !b.worktree
  // Solo si es un avance limpio: con commits propios (ahead) git rechaza el fast-forward.
  const canFf = !b.current && !b.worktree && !!b.upstream && !b.gone && b.behind > 0 && b.ahead === 0
  const deleteWhy = b.current ? 'Es la rama actual: cambia a otra antes de borrarla' : b.worktree ? `${wtWhy}: quita ese worktree antes` : undefined

  const act = (fn: () => void) => () => {
    close()
    fn()
  }

  const submitRename = (): void => {
    const nn = newName.trim()
    setMode(null)
    if (nn && nn !== b.name && !nameError(nn)) onRename(nn)
  }

  return (
    <div className="border-b border-line-soft last:border-b-0">
      <div
        onDoubleClick={(e) => {
          // Doble clic en la chincheta o en ⋯ no cambia de rama.
          if ((e.target as HTMLElement).closest('button')) return
          if (canSwitch && !busy) onSwitch()
        }}
        title={canSwitch ? 'Doble clic para cambiar a esta rama' : wtWhy}
        className={`group flex items-center gap-2 py-1.5 pr-1.5 hover:bg-hover ${indent ? 'pl-7' : 'pl-2.5'} ${b.current ? 'bg-sel' : ''}`}
      >
        <span className="flex w-3.5 flex-none justify-center text-ok">{b.current ? <Check size={13} aria-label="Rama actual" /> : null}</span>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
            <span className={`truncate font-mono ${b.current ? 'font-semibold' : ''}`}>{b.name}</span>
            {b.worktree && (
              <span title={b.worktree} className="flex-none rounded-[5px] border border-line-strong bg-seg px-1.5 py-px text-[10.5px] text-sub">
                worktree
              </span>
            )}
            <span className="flex-none text-[11.5px]">
              <Track b={b} />
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
            <span className="flex-none">
              {b.author} · {fmtAgo(b.at)}
            </span>
            <span className="truncate" title={b.subject}>
              {b.subject}
            </span>
          </div>
        </div>
        <IconBtn label={pinned ? `Desfijar ${b.name}` : `Fijar ${b.name}`} active={pinned} onClick={onPin}>
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </IconBtn>
        <IconBtn label={`Acciones de ${b.name}`} disabled={busy} onClick={(e) => setRect(e.currentTarget.getBoundingClientRect())}>
          <MoreHorizontal size={14} />
        </IconBtn>
      </div>

      {mode === 'rename' && (
        <div className={`flex flex-wrap items-start gap-2 pb-2 ${indent ? 'pl-7' : 'pl-8'}`}>
          <NameInput autoFocus label={`Nuevo nombre para ${b.name}`} value={newName} onChange={setNewName} onEnter={submitRename} onEscape={() => setMode(null)} />
          <Button size="sm" variant="primary" disabled={busy || !!nameError(newName) || newName === b.name} onClick={submitRename}>
            Renombrar
          </Button>
          <Button size="sm" onClick={() => setMode(null)}>
            Cancelar
          </Button>
        </div>
      )}

      {mode === 'upstream' && (
        <div className={`flex flex-wrap items-center gap-2 pb-2 ${indent ? 'pl-7' : 'pl-8'}`}>
          <select aria-label={`Upstream de ${b.name}`} value={up} onChange={(e) => setUp(e.target.value)} className={`${field} max-w-64 font-mono`}>
            <option value="">— elige una rama remota —</option>
            {remoteNames.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !up || up === b.upstream}
            onClick={() => {
              setMode(null)
              onUpstream(up)
            }}
          >
            Fijar
          </Button>
          {b.upstream && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setMode(null)
                onUpstream(null)
              }}
            >
              Quitar upstream
            </Button>
          )}
          <Button size="sm" onClick={() => setMode(null)}>
            Cancelar
          </Button>
          {remoteNames.length === 0 && <span className="text-[11.5px] text-muted">No hay ramas remotas: haz fetch o publica la rama.</span>}
        </div>
      )}

      {rect && (
        <FloatMenu rect={rect} onClose={close}>
          <MenuItem disabled={!canSwitch} hint={b.current ? 'Ya estás en esta rama' : wtWhy} onClick={act(onSwitch)}>
            Cambiar a esta rama
          </MenuItem>
          {canFf && (
            <MenuItem hint={`Avanza ${b.behind} commit(s) desde ${b.upstream} sin cambiar de rama`} onClick={act(onFastForward)}>
              Actualizar sin cambiar
            </MenuItem>
          )}
          <Sep />
          <MenuItem
            onClick={act(() => {
              setNewName(b.name)
              setMode('rename')
            })}
          >
            Renombrar…
          </MenuItem>
          <MenuItem
            hint={b.upstream ? `Ahora: ${b.upstream}` : 'Sin upstream'}
            onClick={act(() => {
              setUp(b.upstream ?? '')
              setMode('upstream')
            })}
          >
            {b.upstream ? 'Cambiar upstream…' : 'Fijar upstream…'}
          </MenuItem>
          <Sep />
          <MenuItem disabled={b.current || !current} hint={b.current ? 'Es la rama actual' : !current ? 'No estás en ninguna rama (HEAD separado)' : undefined} onClick={act(onCompare)}>
            Comparar con la actual
          </MenuItem>
          {onMerge && (
            <MenuItem disabled={b.current || !current || busy} hint={b.current ? 'Es la rama actual' : `Trae sus cambios a ${current ?? 'HEAD'}`} onClick={act(onMerge)}>
              Fusionar en la actual…
            </MenuItem>
          )}
          {onRebase && (
            <MenuItem disabled={b.current || !current || busy} hint={`Reescribe ${current ?? 'HEAD'} encima de ${b.name}`} onClick={act(() => onRebase('rebase'))}>
              Rebase de la actual sobre esta…
            </MenuItem>
          )}
          {onRebase && (
            <MenuItem disabled={b.current || !current || busy} hint="Mueve un tramo de commits a otra base (--onto)" onClick={act(() => onRebase('onto'))}>
              Mover commits encima de esta (--onto)…
            </MenuItem>
          )}
          <MenuItem hint="Resumen de sus commits respecto a la base" onClick={act(onExplain)}>
            Explicar rama con IA
          </MenuItem>
          <MenuItem hint={`${short(b.hash)} · ${b.subject}`} onClick={act(onShowCommit)}>
            Ver último commit
          </MenuItem>
          <MenuItem onClick={act(onBranchFrom)}>Crear rama desde aquí…</MenuItem>
          <MenuItem onClick={act(onTagAt)}>Crear tag aquí…</MenuItem>
          <Sep />
          <MenuItem danger disabled={!!deleteWhy} hint={deleteWhy} onClick={act(onDelete)}>
            Borrar rama…
          </MenuItem>
        </FloatMenu>
      )}
    </div>
  )
}

// ───────────────────────── fila de rama remota ─────────────────────────

function RemoteRow({
  b,
  shortName,
  indent,
  pinned,
  hasLocal,
  current,
  busy,
  onPin,
  onCheckout,
  onCompare,
  onShowCommit,
  onDelete,
  onMerge,
  onRebase,
  onExplain
}: {
  onExplain: () => void
  onMerge?: () => void
  onRebase?: (mode: 'rebase' | 'onto') => void
  b: Branch
  shortName: string
  indent: boolean
  pinned: boolean
  hasLocal: boolean
  current: string | null
  busy: boolean
  onPin: () => void
  onCheckout: () => void
  onCompare: () => void
  onShowCommit: () => void
  onDelete: () => void
}) {
  const [rect, setRect] = useState<DOMRect | null>(null)
  const close = (): void => setRect(null)
  const act = (fn: () => void) => () => {
    close()
    fn()
  }
  return (
    <div className="border-b border-line-soft last:border-b-0">
      <div className={`flex items-center gap-2 py-1.5 pr-1.5 hover:bg-hover ${indent ? 'pl-7' : 'pl-2.5'}`}>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-[12.5px]" title={b.name}>
            {shortName}
          </span>
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
            <span className="flex-none">
              {b.author} · {fmtAgo(b.at)}
            </span>
            <span className="truncate" title={b.subject}>
              {b.subject}
            </span>
          </div>
        </div>
        <IconBtn label={pinned ? `Desfijar ${b.name}` : `Fijar ${b.name}`} active={pinned} onClick={onPin}>
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </IconBtn>
        <IconBtn label={`Acciones de ${b.name}`} disabled={busy} onClick={(e) => setRect(e.currentTarget.getBoundingClientRect())}>
          <MoreHorizontal size={14} />
        </IconBtn>
      </div>
      {rect && (
        <FloatMenu rect={rect} onClose={close}>
          <MenuItem
            hint={hasLocal ? `Ya existe la rama local ${shortName}: se cambia a ella` : `Crea ${shortName} siguiendo a ${b.name} y cambia a ella`}
            onClick={act(onCheckout)}
          >
            {hasLocal ? 'Cambiar a la rama local' : 'Crear rama local y cambiar'}
          </MenuItem>
          <MenuItem disabled={!current} hint={!current ? 'No estás en ninguna rama (HEAD separado)' : undefined} onClick={act(onCompare)}>
            Comparar con la actual
          </MenuItem>
          {onMerge && (
            <MenuItem disabled={!current || busy} hint={`Trae sus cambios a ${current ?? 'HEAD'}`} onClick={act(onMerge)}>
              Fusionar en la actual…
            </MenuItem>
          )}
          {onRebase && (
            <MenuItem disabled={!current || busy} hint={`Reescribe ${current ?? 'HEAD'} encima de ${b.name}`} onClick={act(() => onRebase('rebase'))}>
              Rebase de la actual sobre esta…
            </MenuItem>
          )}
          <MenuItem hint="Resumen de sus commits respecto a la base" onClick={act(onExplain)}>
            Explicar rama con IA
          </MenuItem>
          <MenuItem hint={`${short(b.hash)} · ${b.subject}`} onClick={act(onShowCommit)}>
            Ver commit
          </MenuItem>
          <Sep />
          <MenuItem danger hint="La borra en el servidor para todos" onClick={act(onDelete)}>
            Borrar del remoto…
          </MenuItem>
        </FloatMenu>
      )}
    </div>
  )
}

// ───────────────────────── tags ─────────────────────────

function TagRow({
  t,
  remotes,
  busy,
  onPush,
  onDelete,
  onDeleteRemote,
  onShowCommit
}: {
  t: Tag
  remotes: string[]
  busy: boolean
  onPush: (remote: string) => void
  onDelete: () => void
  onDeleteRemote: (remote: string) => void
  onShowCommit: () => void
}) {
  const [rect, setRect] = useState<DOMRect | null>(null)
  const close = (): void => setRect(null)
  const act = (fn: () => void) => () => {
    close()
    fn()
  }
  return (
    <div className="flex items-center gap-2 border-b border-line-soft py-1.5 pr-1.5 pl-2.5 last:border-b-0 hover:bg-hover">
      <TagIcon size={13} className="flex-none text-warn-ink" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
          <span className="truncate font-mono">{t.name}</span>
          <span className="flex-none rounded-[5px] border border-line-strong bg-seg px-1.5 py-px text-[10.5px] text-sub">{t.annotated ? 'anotado' : 'ligero'}</span>
          <span className="flex-none font-mono text-[11.5px] text-muted">{short(t.hash)}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
          <span className="flex-none">{fmtDate(t.at)}</span>
          {t.message && (
            <span className="truncate" title={t.annotated ? t.message : `Commit: ${t.message}`}>
              {t.message}
            </span>
          )}
        </div>
      </div>
      <IconBtn label={`Acciones del tag ${t.name}`} disabled={busy} onClick={(e) => setRect(e.currentTarget.getBoundingClientRect())}>
        <MoreHorizontal size={14} />
      </IconBtn>
      {rect && (
        <FloatMenu rect={rect} onClose={close}>
          {remotes.length === 0 && <MenuItem disabled hint="Este repo no tiene remotos" onClick={close}>Publicar</MenuItem>}
          {remotes.map((r) => (
            <MenuItem key={`push-${r}`} onClick={act(() => onPush(r))}>
              {remotes.length > 1 ? `Publicar en ${r}` : 'Publicar'}
            </MenuItem>
          ))}
          <MenuItem hint={short(t.hash)} onClick={act(onShowCommit)}>
            Ver commit
          </MenuItem>
          <Sep />
          <MenuItem danger onClick={act(onDelete)}>
            Borrar local…
          </MenuItem>
          {remotes.map((r) => (
            <MenuItem key={`del-${r}`} danger onClick={act(() => onDeleteRemote(r))}>
              Borrar de {r}…
            </MenuItem>
          ))}
        </FloatMenu>
      )}
    </div>
  )
}

// ───────────────────────── formularios ─────────────────────────

function NewBranchForm({
  initialFrom,
  refsList,
  busy,
  onCreate,
  onClose
}: {
  initialFrom: string
  refsList: string[]
  busy: boolean
  onCreate: (name: string, from: string, checkout: boolean) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [from, setFrom] = useState(initialFrom)
  const [checkout, setCheckout] = useState(true)
  const ok = !nameError(name) && !!from.trim()
  const submit = (): void => {
    if (ok) onCreate(name, from.trim(), checkout)
  }
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line p-3">
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-semibold">Nueva rama</span>
        <IconBtn label="Cerrar" onClick={onClose}>
          <X size={13} />
        </IconBtn>
      </div>
      <div className="flex flex-wrap items-start gap-3">
        <label className="flex flex-col gap-1 text-[12px] text-sub">
          Nombre
          <NameInput autoFocus label="Nombre de la nueva rama" value={name} onChange={setName} onEnter={submit} onEscape={onClose} />
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-sub">
          Desde
          <input
            list="kerbero-branch-from"
            aria-label="Crear desde (rama, tag o commit)"
            value={from}
            spellCheck={false}
            onChange={(e) => setFrom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
              if (e.key === 'Escape') onClose()
            }}
            className={`${field} w-56 font-mono`}
          />
          <datalist id="kerbero-branch-from">
            {refsList.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-[12.5px]">
          <input type="checkbox" checked={checkout} onChange={(e) => setCheckout(e.target.checked)} className="accent-ink" />
          Cambiar a la nueva rama
        </label>
        <span className="flex-1" />
        <Button size="sm" onClick={onClose}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" disabled={busy || !ok} onClick={submit}>
          Crear rama
        </Button>
      </div>
    </div>
  )
}

function NewTagForm({
  initialRev,
  busy,
  onCreate,
  onClose
}: {
  initialRev: string
  busy: boolean
  onCreate: (name: string, rev: string, message: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [rev, setRev] = useState(initialRev)
  const [msg, setMsg] = useState('')
  const ok = !nameError(name) && !!rev.trim()
  const submit = (): void => {
    if (ok) onCreate(name, rev.trim(), msg.trim())
  }
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line p-3">
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-semibold">Nuevo tag</span>
        <IconBtn label="Cerrar" onClick={onClose}>
          <X size={13} />
        </IconBtn>
      </div>
      <div className="flex flex-wrap items-start gap-3">
        <label className="flex flex-col gap-1 text-[12px] text-sub">
          Nombre
          <NameInput autoFocus label="Nombre del tag" placeholder="v1.0.0" prefixes={[]} value={name} onChange={setName} onEnter={submit} onEscape={onClose} className="w-44" />
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-sub">
          Revisión
          <input
            aria-label="Revisión del tag"
            value={rev}
            spellCheck={false}
            onChange={(e) => setRev(e.target.value)}
            className={`${field} w-44 font-mono`}
          />
        </label>
        <label className="flex min-w-56 flex-1 flex-col gap-1 text-[12px] text-sub">
          Mensaje (opcional)
          <input
            aria-label="Mensaje del tag"
            value={msg}
            placeholder="Con mensaje se crea un tag anotado"
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submit()}
            className={field}
          />
        </label>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-[11.5px] text-muted">{msg.trim() ? 'Tag anotado (guarda autor, fecha y mensaje).' : 'Tag ligero (solo un nombre para el commit).'}</span>
        <span className="flex-1" />
        <Button size="sm" onClick={onClose}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" disabled={busy || !ok} onClick={submit}>
          Crear tag
        </Button>
      </div>
    </div>
  )
}

// ───────────────────────── ramas obsoletas ─────────────────────────

function StaleSection({ list, defaultBranch, busy, onDelete }: { list: StaleBranch[]; defaultBranch: string | null; busy: boolean; onDelete: (items: StaleBranch[]) => void }) {
  const [sel, setSel] = useState<Set<string>>(new Set())
  const selectable = list.filter((s) => !s.worktree)
  // Lo seleccionado que ya no está en la lista se descarta.
  const picked = selectable.filter((s) => sel.has(s.name))
  const all = selectable.length > 0 && picked.length === selectable.length
  const toggle = (n: string): void => {
    const next = new Set(sel)
    if (next.has(n)) next.delete(n)
    else next.add(n)
    setSel(next)
  }
  return (
    <div>
      <SectionLabel
        right={
          list.length > 0 && (
            <span className="flex items-center gap-2">
              <Button size="sm" disabled={selectable.length === 0} onClick={() => setSel(all ? new Set() : new Set(selectable.map((s) => s.name)))}>
                {all ? 'Quitar selección' : 'Seleccionar todas'}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy || picked.length === 0}
                onClick={() => {
                  onDelete(picked)
                  setSel(new Set())
                }}
              >
                Borrar seleccionadas{picked.length ? ` (${picked.length})` : ''}
              </Button>
            </span>
          )
        }
      >
        Ramas obsoletas{list.length ? ` (${list.length})` : ''}
      </SectionLabel>
      <div className="overflow-hidden rounded-xl border border-line">
        {list.length === 0 && <Empty>No hay ramas obsoletas: ninguna está fusionada{defaultBranch ? ` en ${defaultBranch}` : ''} ni perdió su remoto.</Empty>}
        {list.map((s) => (
          <label
            key={s.name}
            className={`flex items-center gap-2.5 border-b border-line-soft px-2.5 py-1.5 text-[12.5px] last:border-b-0 ${s.worktree ? 'opacity-70' : 'hover:bg-hover'}`}
            title={s.worktree ? `Abierta en el worktree ${s.worktree}: primero hay que quitar ese worktree` : undefined}
          >
            <input type="checkbox" disabled={!!s.worktree} checked={sel.has(s.name) && !s.worktree} onChange={() => toggle(s.name)} className="accent-ink" />
            <span className="min-w-0 flex-1 truncate font-mono">{s.name}</span>
            <span className={`flex-none text-[11.5px] ${s.reason === 'gone' ? 'text-warn-ink' : 'text-muted'}`}>
              {s.reason === 'gone' ? 'su remoto se borró' : `fusionada en ${defaultBranch ?? 'la principal'}`}
            </span>
            {s.worktree && <span className="flex-none text-[11px] text-muted">en worktree: quítalo primero</span>}
          </label>
        ))}
      </div>
    </div>
  )
}

// ───────────────────────── vista ─────────────────────────

export default function GitBranches({ p, run, busy, onShowCommit, onCompare, onMerge, onRebase }: Props) {
  const refs = useQuery({ queryKey: ['git', p.id, 'refs'], queryFn: () => rpc<Refs>('git.refs', { projectId: p.id }) })
  const stale = useQuery({ queryKey: ['git', p.id, 'staleBranches'], queryFn: () => rpc<StaleBranch[]>('git.staleBranches', { projectId: p.id }) })
  const remotesQ = useQuery({ queryKey: ['git', p.id, 'remotes'], queryFn: () => rpc<GitRemote[]>('git.remotes', { projectId: p.id }) })
  const pinsMap = usePins((s) => s.pins)
  const togglePin = usePins((s) => s.toggle)
  const pins = pinsMap[p.id] ?? EMPTY

  const [q, setQ] = useState('')
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [branchForm, setBranchForm] = useState<{ from: string; n: number } | null>(null)
  const [tagForm, setTagForm] = useState<{ rev: string; n: number } | null>(null)
  const [deleteError, setDeleteError] = useState<{ name: string; text: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [explain, setExplain] = useState<string | null>(null)
  const sawBusy = useRef(false)

  const data = refs.data
  const remoteNames = useMemo(() => (remotesQ.data ?? []).map((r) => r.name).sort((a, b) => b.length - a.length), [remotesQ.data])
  const locals = useMemo(() => (data?.branches ?? []).filter((b) => !b.remote), [data])
  const remoteBranches = useMemo(() => (data?.branches ?? []).filter((b) => b.remote), [data])
  const current = locals.find((b) => b.current)?.name ?? null
  const localSet = useMemo(() => new Set(locals.map((b) => b.name)), [locals])

  /** Separa 'origin/feat/x' en remoto y nombre usando el prefijo de remoto más largo. */
  const splitRemote = (full: string): { remote: string; name: string } => {
    const r = remoteNames.find((n) => full.startsWith(`${n}/`))
    if (r) return { remote: r, name: full.slice(r.length + 1) }
    const i = full.indexOf('/')
    return { remote: full.slice(0, i), name: full.slice(i + 1) }
  }

  const needle = q.trim().toLowerCase()
  const match = (s: string): boolean => !needle || s.toLowerCase().includes(needle)
  const fLocals = locals.filter((b) => match(b.name))
  const fRemotes = remoteBranches.filter((b) => match(b.name))
  const fTags = (data?.tags ?? []).filter((t) => match(t.name) || match(t.message))

  const remoteGroups = new Map<string, Branch[]>()
  for (const b of fRemotes) {
    const { remote } = splitRemote(b.name)
    const list = remoteGroups.get(remote)
    if (list) list.push(b)
    else remoteGroups.set(remote, [b])
  }

  const refsList = useMemo(
    () => ['HEAD', ...locals.map((b) => b.name), ...remoteBranches.map((b) => b.name), ...(data?.tags ?? []).map((t) => t.name)],
    [locals, remoteBranches, data]
  )

  const toggleFolder = (key: string): void => {
    const next = new Set(closed)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setClosed(next)
  }

  // Borrado sin forzar: si al terminar la rama sigue ahí, git se negó (no fusionada) → ofrecer forzar.
  useEffect(() => {
    if (!pendingDelete) return
    if (busy) {
      sawBusy.current = true
      return
    }
    if (!sawBusy.current || refs.isFetching) return
    const name = pendingDelete
    sawBusy.current = false
    setPendingDelete(null)
    if (!refs.data?.branches.some((b) => !b.remote && b.name === name)) return
    void rpc<GitActivity[]>('git.activity', { projectId: p.id })
      .then((list) => {
        const last = list
          .filter((a) => a.status === 'error' && a.command.includes('branch -d') && a.command.includes(name))
          .sort((a, b) => b.startedAt - a.startedAt)[0]
        return last?.stderr.trim() || ''
      })
      .catch(() => '')
      .then((text) => setDeleteError({ name, text }))
  }, [busy, pendingDelete, refs.data, refs.isFetching, p.id])

  // ── acciones ──

  const switchTo = async (branch: string): Promise<void> => {
    let autostash = false
    if (p.dirtyCount > 0) {
      autostash = await window.kerbero.confirm({
        message: `Tienes ${p.dirtyCount} archivo(s) con cambios. ¿Llevarlos a ${branch}?`,
        detail:
          'Kerbero los guarda en un stash, cambia de rama y los vuelve a aplicar. Si chocan con la otra rama, quedan con conflictos y el stash se conserva.',
        confirmLabel: 'Guardar, cambiar y reaplicar'
      })
      if (!autostash) return
    }
    run('git.switch', { branch, autostash }, `Rama ${branch}`)
  }

  const deleteLocal = async (b: Branch): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Borrar la rama ${b.name}?`,
      detail: 'Solo se borra la rama local; su remoto (si tiene) no se toca. Si tiene commits sin fusionar, git se negará y podrás forzarlo.',
      confirmLabel: 'Borrar rama',
      danger: true
    })
    if (!ok) return
    setDeleteError(null)
    sawBusy.current = false
    setPendingDelete(b.name)
    run('git.branchDelete', { name: b.name, force: false }, `Rama ${b.name} borrada`)
  }

  const forceDelete = async (name: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Forzar el borrado de ${name}?`,
      detail:
        'La rama tiene commits que no están en otra rama. Al forzar dejan de ser accesibles por nombre (git los guarda un tiempo en el reflog, pero puedes perderlos).',
      confirmLabel: 'Forzar borrado',
      danger: true
    })
    if (!ok) return
    setDeleteError(null)
    run('git.branchDelete', { name, force: true }, `Rama ${name} borrada (forzado)`)
  }

  const deleteRemote = async (b: Branch): Promise<void> => {
    const { remote, name } = splitRemote(b.name)
    const ok = await window.kerbero.confirm({
      message: `¿Borrar ${name} del remoto ${remote}?`,
      detail: `Se borra en el servidor (git push --delete), para todas las personas que usan ${remote}. Tu rama local, si existe, no se toca.`,
      confirmLabel: 'Borrar del remoto',
      danger: true
    })
    if (ok) run('git.branchDeleteRemote', { remote, name }, `${b.name} borrada del remoto`)
  }

  const deleteStale = async (items: StaleBranch[]): Promise<void> => {
    if (items.length === 0) return
    const forced = items.filter((s) => s.reason === 'gone')
    const lines = items.map((s) => `• ${s.name}${s.reason === 'gone' ? ' (remoto borrado, forzado)' : ''}`).join('\n')
    const ok = await window.kerbero.confirm({
      message: `¿Borrar ${items.length} rama(s) obsoleta(s)?`,
      detail: `${lines}${
        forced.length
          ? '\n\nLas que perdieron su remoto se borran forzando (-D), aunque tengan commits sin fusionar: esos commits dejan de ser accesibles por nombre.'
          : ''
      }\n\nSolo se borran las ramas locales.`,
      confirmLabel: `Borrar ${items.length}`,
      danger: true
    })
    if (!ok) return
    // 'merged' ya se comprobó contra la rama principal; git -d compara con HEAD y podría negarse.
    for (const s of items) run('git.branchDelete', { name: s.name, force: true }, `Rama ${s.name} borrada`)
  }

  const pushTag = async (t: Tag, remote: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Publicar el tag ${t.name} en ${remote}?`,
      detail: `Queda visible para todos los que usan ${remote} (commit ${short(t.hash)}).`,
      confirmLabel: 'Publicar tag'
    })
    if (ok) run('git.tagPush', { remote, name: t.name, delete: false }, `Tag ${t.name} publicado en ${remote}`)
  }

  const deleteTag = async (t: Tag): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Borrar el tag local ${t.name}?`,
      detail: 'Solo se borra en este repo; si ya se publicó, sigue en el remoto.',
      confirmLabel: 'Borrar tag',
      danger: true
    })
    if (ok) run('git.tagDelete', { name: t.name }, `Tag ${t.name} borrado`)
  }

  const deleteTagRemote = async (t: Tag, remote: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Borrar el tag ${t.name} del remoto ${remote}?`,
      detail: `Se borra en el servidor para todos los que usan ${remote}. El tag local no se toca.`,
      confirmLabel: 'Borrar del remoto',
      danger: true
    })
    if (ok) run('git.tagPush', { remote, name: t.name, delete: true }, `Tag ${t.name} borrado de ${remote}`)
  }

  // ── render ──

  const forceOpen = !!needle
  const remoteList = remoteBranches.map((b) => b.name)

  const renderLocal = (b: Branch, indent: boolean): ReactNode => (
    <LocalRow
      key={b.name}
      b={b}
      indent={indent}
      pinned={pins.includes(b.name)}
      current={current}
      remoteNames={remoteList}
      busy={busy}
      onPin={() => togglePin(p.id, b.name)}
      onSwitch={() => void switchTo(b.name)}
      onRename={(newName) => run('git.branchRename', { name: b.name, newName }, `Rama renombrada a ${newName}`)}
      onUpstream={(upstream) =>
        run('git.setUpstream', { name: b.name, upstream }, upstream ? `Upstream de ${b.name}: ${upstream}` : `${b.name} ya no tiene upstream`)
      }
      onFastForward={() => run('git.fastForward', { name: b.name }, `${b.name} actualizada`)}
      onCompare={() => (current ? onCompare(b.name, current) : onCompare(b.name))}
      onShowCommit={() => onShowCommit(b.hash)}
      onBranchFrom={() => setBranchForm({ from: b.name, n: Date.now() })}
      onTagAt={() => setTagForm({ rev: b.name, n: Date.now() })}
      onDelete={() => void deleteLocal(b)}
      onExplain={() => setExplain(b.name)}
      onMerge={onMerge && (() => onMerge(b.name))}
      onRebase={onRebase && ((m) => onRebase(b.name, m))}
    />
  )

  const renderRemote = (b: Branch, indent: boolean, shortName: string): ReactNode => (
    <RemoteRow
      key={b.name}
      b={b}
      shortName={shortName}
      indent={indent}
      pinned={pins.includes(b.name)}
      hasLocal={localSet.has(splitRemote(b.name).name)}
      current={current}
      busy={busy}
      onPin={() => togglePin(p.id, b.name)}
      onCheckout={() => run('git.checkoutRemote', { name: b.name }, `Rama ${splitRemote(b.name).name}`)}
      onCompare={() => (current ? onCompare(b.name, current) : onCompare(b.name))}
      onShowCommit={() => onShowCommit(b.hash)}
      onDelete={() => void deleteRemote(b)}
      onExplain={() => setExplain(b.name)}
      onMerge={onMerge && (() => onMerge(b.name))}
      onRebase={onRebase && ((m) => onRebase(b.name, m))}
    />
  )

  const localParts = pinnedFirst(fLocals, (b) => b.name, pins)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-none flex-col gap-3 px-[22px] pt-1 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setQ('')}
              placeholder="Filtrar ramas y tags"
              aria-label="Filtrar ramas y tags"
              spellCheck={false}
              className={`${field} w-full py-[5px] pl-7`}
            />
          </div>
          <Button size="sm" disabled={busy} onClick={() => setBranchForm({ from: current ?? 'HEAD', n: Date.now() })}>
            <Plus size={13} /> Nueva rama
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setTagForm({ rev: 'HEAD', n: Date.now() })}>
            <TagIcon size={13} /> Nuevo tag
          </Button>
        </div>
        {branchForm && (
          <NewBranchForm
            key={branchForm.n}
            initialFrom={branchForm.from}
            refsList={refsList}
            busy={busy}
            onClose={() => setBranchForm(null)}
            onCreate={(name, from, checkout) => {
              setBranchForm(null)
              run('git.branchCreate', { name, from, checkout }, checkout ? `Rama ${name} creada; ahora estás en ella` : `Rama ${name} creada`)
            }}
          />
        )}
        {tagForm && (
          <NewTagForm
            key={tagForm.n}
            initialRev={tagForm.rev}
            busy={busy}
            onClose={() => setTagForm(null)}
            onCreate={(name, rev, message) => {
              setTagForm(null)
              run('git.tagCreate', { name, rev, ...(message ? { message } : {}) }, `Tag ${name} creado`)
            }}
          />
        )}
        {deleteError && (
          <ErrorBox>
            <div className="font-medium">Git no borró la rama {deleteError.name}.</div>
            <div className="mt-1 font-mono text-[11.5px]">{deleteError.text || 'Probablemente tiene commits que no están fusionados en otra rama.'}</div>
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void forceDelete(deleteError.name)}>
                Forzar borrado
              </Button>
              <Button size="sm" onClick={() => setDeleteError(null)}>
                Cerrar
              </Button>
            </div>
          </ErrorBox>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] pb-6">
        {refs.isError ? (
          <ErrorBox>{errText(refs.error)}</ErrorBox>
        ) : !data ? (
          <Empty>Cargando ramas…</Empty>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <section aria-label="Ramas locales" className="min-w-0">
                <SectionLabel right={<span className="text-[11.5px] text-muted">{current ? `actual: ${current}` : 'HEAD separado'}</span>}>
                  <span className="inline-flex items-center gap-1.5">
                    <GitBranch size={13} /> Locales ({locals.length})
                  </span>
                </SectionLabel>
                <div className="overflow-hidden rounded-xl border border-line">
                  {fLocals.length === 0 && <Empty>{needle ? 'Ninguna rama local coincide con el filtro' : 'No hay ramas locales (el repo aún no tiene commits)'}</Empty>}
                  {localParts.pinned.map((b) => renderLocal(b, false))}
                  <Tree items={localParts.rest} nameOf={(b) => b.name} scope="local" closed={closed} toggle={toggleFolder} forceOpen={forceOpen} render={renderLocal} />
                </div>
              </section>

              <section aria-label="Ramas remotas" className="min-w-0">
                <SectionLabel>Remotas ({remoteBranches.length})</SectionLabel>
                {remotesQ.isError && <ErrorBox>{errText(remotesQ.error)}</ErrorBox>}
                {remoteGroups.size === 0 && (
                  <div className="overflow-hidden rounded-xl border border-line">
                    <Empty>
                      {needle
                        ? 'Ninguna rama remota coincide con el filtro'
                        : remoteNames.length === 0
                          ? 'Este repo no tiene remotos'
                          : 'No hay ramas remotas: haz fetch para traerlas'}
                    </Empty>
                  </div>
                )}
                <div className="flex flex-col gap-3">
                  {[...remoteGroups.entries()].map(([remote, list]) => {
                    const nameOf = (b: Branch): string => splitRemote(b.name).name
                    const parts = pinnedFirst(list, (b) => b.name, pins)
                    return (
                      <div key={remote}>
                        <div className="mb-1 font-mono text-[11.5px] font-semibold text-sub">{remote}</div>
                        <div className="overflow-hidden rounded-xl border border-line">
                          {parts.pinned.map((b) => renderRemote(b, false, nameOf(b)))}
                          <Tree
                            items={parts.rest}
                            nameOf={nameOf}
                            scope={`remote:${remote}`}
                            closed={closed}
                            toggle={toggleFolder}
                            forceOpen={forceOpen}
                            render={(b, indent) => renderRemote(b, indent, nameOf(b))}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            </div>

            {stale.isError ? (
              <div>
                <SectionLabel>Ramas obsoletas</SectionLabel>
                <ErrorBox>{errText(stale.error)}</ErrorBox>
              </div>
            ) : (
              stale.data && <StaleSection list={stale.data} defaultBranch={data.defaultBranch} busy={busy} onDelete={(items) => void deleteStale(items)} />
            )}

            <section aria-label="Tags">
              <SectionLabel>Tags ({data.tags.length})</SectionLabel>
              <div className="overflow-hidden rounded-xl border border-line">
                {fTags.length === 0 && <Empty>{needle ? 'Ningún tag coincide con el filtro' : 'No hay tags en este repo'}</Empty>}
                {fTags.map((t) => (
                  <TagRow
                    key={t.name}
                    t={t}
                    remotes={remoteNames.slice().sort()}
                    busy={busy}
                    onPush={(r) => void pushTag(t, r)}
                    onDelete={() => void deleteTag(t)}
                    onDeleteRemote={(r) => void deleteTagRemote(t, r)}
                    onShowCommit={() => onShowCommit(t.hash)}
                  />
                ))}
              </div>
            </section>
          </div>
        )}
      </div>
      {explain && <AiExplainDialog p={p} target={{ kind: 'branch', head: explain }} onClose={() => setExplain(null)} />}
    </div>
  )
}
