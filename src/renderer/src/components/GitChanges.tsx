import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, ClipboardCopy, Folder, History, Minus, MoreHorizontal, Plus, Search, Undo2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { FileChange, IgnoredEntry, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import type { RunGit } from './GitToolbar'
import { Button, Count, IconButton, Kbd } from './ui'

export type Side = 'staged' | 'unstaged'
export interface Picked {
  path: string
  side: Side
}

const KIND_LABEL: Record<string, string> = {
  M: 'modificado', A: 'agregado', D: 'eliminado', R: 'renombrado', '?': 'nuevo', U: 'conflicto'
}

/** Insignia cuadrada del tipo de cambio (M, N, D, R, U…). */
const kindBadge = (k: string): string =>
  k === 'A' || k === '?'
    ? 'bg-ok-bg text-ok border-ok-line'
    : k === 'D' || k === 'U'
      ? 'bg-danger-bg text-danger border-danger-line'
      : 'bg-warn/15 text-warn-ink border-warn/40'

export const fmtSize = (b: number): string =>
  b >= 1024 * 1024 * 1024 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 * 1024 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`

/** Un renombrado necesita ambas rutas para quedar completo. */
const pathsOf = (list: FileChange[]): string[] => list.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path]))

/** Diff de un archivo en el lado elegido (preparado o no). */
export function DiffPane({ projectId, picked }: { projectId: number; picked: Picked | null }) {
  const diff = useQuery({
    queryKey: ['git', projectId, 'diff', picked?.path, picked?.side],
    queryFn: () => rpc<string>('git.diff', { projectId, files: [picked!.path], mode: picked!.side === 'staged' ? 'staged' : 'worktree' }),
    enabled: !!picked
  })
  if (!picked) {
    return <div className="flex h-full items-center justify-center p-6 text-[13px] text-muted">Elige un archivo para ver sus cambios</div>
  }
  const lines = (diff.data ?? '').split('\n')
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-2 text-[12px]">
        <span className="min-w-0 flex-1 truncate font-mono font-medium">{picked.path}</span>
        <span className="flex-none text-muted">{picked.side === 'staged' ? 'preparado' : 'sin preparar'}</span>
      </div>
      <pre className="selectable m-0 min-h-0 flex-1 overflow-auto bg-code px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.55]">
        {diff.isLoading
          ? 'Cargando…'
          : !diff.data?.trim()
            ? 'Sin diferencias de texto'
            : lines.map((l, i) => (
                <div
                  key={i}
                  className={
                    l.startsWith('+') && !l.startsWith('+++')
                      ? 'text-ok'
                      : l.startsWith('-') && !l.startsWith('---')
                        ? 'text-danger'
                        : l.startsWith('@@')
                          ? 'text-link'
                          : 'text-sub'
                  }
                >
                  {l || ' '}
                </div>
              ))}
      </pre>
    </div>
  )
}

/** Escapa un nombre para .gitignore: sus `* ? [ ] \` y los `#`/`!` iniciales o espacios finales
 *  son literales, no patrones (si no, `/a[1].txt` ignoraría `a1.txt`). */
export function gitignoreEscape(path: string): string {
  let s = path.replace(/[\\*?[\]]/g, (c) => `\\${c}`)
  if (/^[#!]/.test(s)) s = `\\${s}`
  return s.replace(/ +$/, (sp) => sp.replace(/ /g, '\\ '))
}

/** Menú para agregar el archivo (o su extensión o carpeta) al .gitignore. */
function IgnoreMenu({ f, run, onClose }: { f: FileChange; run: RunGit; onClose: () => void }) {
  const tracked = f.unstaged !== '?'
  const name = f.path.split('/').pop() ?? f.path
  const ext = name.includes('.') && !name.startsWith('.') ? name.slice(name.lastIndexOf('.')) : null
  const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : null
  const options = [
    { label: `Ignorar este archivo`, pattern: `/${gitignoreEscape(f.path)}` },
    ...(ext ? [{ label: `Ignorar todos los *${ext}`, pattern: `*${gitignoreEscape(ext)}` }] : []),
    ...(dir ? [{ label: `Ignorar la carpeta ${dir}/`, pattern: `/${gitignoreEscape(dir)}/` }] : [])
  ]
  const apply = async (pattern: string): Promise<void> => {
    onClose()
    let untrack = false
    if (tracked) {
      untrack = await window.kerbero.confirm({
        message: `¿Ignorar ${pattern} y dejar de seguirlo en git?`,
        detail:
          'El archivo ya está en el repositorio. Se agrega al .gitignore y se quita del índice (queda como eliminado en el próximo commit), pero no se borra de tu disco.',
        confirmLabel: 'Ignorar y dejar de seguir'
      })
      if (!untrack) return
    }
    run('git.ignore', { pattern, untrack }, `${pattern} agregado al .gitignore`)
  }
  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div role="menu" className="absolute top-7 right-1 z-20 w-64 rounded-[10px] border border-field bg-card p-1.5 font-sans shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]">
        {options.map((o) => (
          <button
            key={o.pattern}
            type="button"
            role="menuitem"
            onClick={() => void apply(o.pattern)}
            className="block w-full truncate rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] hover:bg-hover"
          >
            {o.label}
            <span className="ml-1.5 font-mono text-[11px] text-muted">{o.pattern}</span>
          </button>
        ))}
      </div>
    </>
  )
}

function Row({
  f,
  side,
  active,
  busy,
  onPick,
  onToggle,
  onDiscard,
  onKey,
  run,
  onOpenFile,
  depth
}: {
  f: FileChange
  side: Side
  active: boolean
  busy: boolean
  onPick: () => void
  onToggle: () => void
  onDiscard?: () => void
  onKey: (e: KeyboardEvent<HTMLButtonElement>) => void
  run: RunGit
  onOpenFile?: (path: string) => void
  /** En el árbol: nivel de sangría (y se muestra solo el nombre). Sin él, la ruta completa. */
  depth?: number
}) {
  const [menu, setMenu] = useState(false)
  const k = (side === 'staged' ? f.staged : f.unstaged) ?? f.kind
  const huge = f.size != null && f.size >= 50 * 1024 * 1024
  const tree = depth != null
  const name = f.path.split('/').pop()
  return (
    <div
      className={`group relative flex h-7 items-center gap-2 pr-2.5 ${active ? 'bg-sel' : 'hover:bg-hover'}`}
      style={{ paddingLeft: tree ? 10 + depth * 14 + 16 : 10 }}
    >
      <span
        title={KIND_LABEL[k]}
        className={`flex size-[17px] flex-none items-center justify-center rounded-[4px] border font-mono text-[10.5px] font-bold ${kindBadge(k)}`}
      >
        {k === '?' ? 'N' : k}
      </span>
      <button
        type="button"
        data-file-row={side}
        onClick={onPick}
        onDoubleClick={() => {
          // Doble clic: lo mismo que + / − (preparar o quitar), salvo un conflicto ya preparado.
          if (!busy && !(side === 'staged' && k === 'U')) onToggle()
        }}
        onKeyDown={onKey}
        title={`${f.origPath ? `${f.origPath} → ${f.path}` : f.path}\nDoble clic: ${side === 'staged' ? 'quitar de preparados' : 'preparar'}`}
        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-mono text-[12.5px] outline-none focus-visible:underline"
      >
        {!tree && f.path.includes('/') && <span className="text-muted">{f.path.slice(0, f.path.lastIndexOf('/') + 1)}</span>}
        {name}
        {tree && f.origPath && <span className="ml-1.5 text-[11px] text-muted">← {f.origPath.split('/').pop()}</span>}
      </button>
      {f.binary && <span className="flex-none rounded bg-seg px-1 text-[10.5px] text-muted">bin</span>}
      {f.size != null && (
        <span
          className={`flex-none rounded px-1 text-[10.5px] ${huge && !f.lfs ? 'bg-danger-bg text-danger' : 'bg-seg text-muted'}`}
          title={huge && !f.lfs ? 'Archivo muy grande sin Git LFS' : undefined}
        >
          {fmtSize(f.size)}
          {f.lfs && ' · LFS'}
        </span>
      )}
      {f.add != null && !f.binary && side === 'unstaged' && (
        <span className="flex-none font-mono text-[11px] text-muted group-focus-within:invisible group-hover:invisible">
          <span className="text-ok">+{f.add}</span> <span className="text-danger">−{f.del}</span>
        </span>
      )}
      {/* Acciones superpuestas a la derecha: aparecer no cambia el alto ni el ancho de la fila. */}
      <span
        className={`absolute top-1/2 right-1.5 hidden -translate-y-1/2 items-center gap-0.5 rounded-md pl-1 group-focus-within:flex group-hover:flex ${
          active ? 'bg-sel' : 'bg-hover'
        }`}
      >
        {onOpenFile && f.unstaged !== '?' && f.staged !== 'A' && (
          <button type="button" aria-label="Historial y blame" title="Historial y blame" onClick={() => onOpenFile(f.path)} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-card">
            <History size={13} />
          </button>
        )}
        {side === 'unstaged' && (
          <button type="button" aria-label="Ignorar" title="Ignorar…" onClick={() => setMenu(true)} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-card">
            <MoreHorizontal size={14} />
          </button>
        )}
        {onDiscard && (
          <button type="button" aria-label="Descartar cambios" title="Descartar cambios" disabled={busy} onClick={onDiscard} className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-danger hover:bg-card">
            <Undo2 size={13} />
          </button>
        )}
        {!(side === 'staged' && k === 'U') && (
          <button
            type="button"
            aria-label={side === 'staged' ? 'Quitar de preparados (U)' : 'Preparar (S)'}
            title={side === 'staged' ? 'Quitar de preparados (U)' : 'Preparar (S)'}
            disabled={busy}
            onClick={onToggle}
            className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-ink hover:bg-card"
          >
            {side === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
          </button>
        )}
      </span>
      {menu && <IgnoreMenu f={f} run={run} onClose={() => setMenu(false)} />}
    </div>
  )
}

interface DirNode {
  name: string
  path: string
  dirs: DirNode[]
  files: FileChange[]
}

/** Arma el árbol de carpetas (carpetas primero, luego archivos, cada grupo por nombre). */
function buildTree(list: FileChange[]): DirNode {
  const root: DirNode = { name: '', path: '', dirs: [], files: [] }
  for (const f of list) {
    const parts = f.path.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) {
      const path = node.path ? `${node.path}/${part}` : part
      let next = node.dirs.find((d) => d.name === part)
      if (!next) {
        next = { name: part, path, dirs: [], files: [] }
        node.dirs.push(next)
      }
      node = next
    }
    node.files.push(f)
  }
  const sort = (n: DirNode): void => {
    n.dirs.sort((a, b) => a.name.localeCompare(b.name))
    n.files.sort((a, b) => a.path.localeCompare(b.path))
    n.dirs.forEach(sort)
  }
  sort(root)
  return root
}

const filesUnder = (n: DirNode): FileChange[] => [...n.files, ...n.dirs.flatMap(filesUnder)]

function Ignored({ p }: { p: Project }) {
  const q = useQuery({ queryKey: ['git', p.id, 'ignored'], queryFn: () => rpc<IgnoredEntry[]>('git.ignored', { projectId: p.id }) })
  return (
    <div className="px-2.5 py-2">
      {q.isLoading && <div className="text-[12px] text-muted">Cargando…</div>}
      {q.data?.length === 0 && <div className="text-[12px] text-muted">No hay archivos ignorados</div>}
      {(q.data ?? []).map((i) => (
        <div key={i.path} className="flex items-center gap-2 py-[3px] text-[12px]" title={i.rule ?? undefined}>
          <span className="min-w-0 flex-1 truncate font-mono text-muted">{i.path}</span>
          {i.rule && <span className="max-w-[45%] flex-none truncate font-mono text-[11px] text-muted">{i.rule}</span>}
        </div>
      ))}
      {(q.data?.length ?? 0) >= 300 && <div className="pt-1 text-[11.5px] text-muted">Se muestran los primeros 300</div>}
    </div>
  )
}

/** Archivos sin preparar y preparados, en árbol de carpetas o en lista (según Ajustes), con
 *  acciones por archivo y por carpeta, teclado (S/U/↑/↓) e «Ignorados» plegado abajo. */
export function StagingLists({
  p,
  files,
  picked,
  setPicked,
  run,
  busy,
  onOpenFile,
  top
}: {
  p: Project
  files: FileChange[]
  picked: Picked | null
  setPicked: (x: Picked | null) => void
  run: RunGit
  busy: boolean
  onOpenFile?: (path: string) => void
  /** Avisos que van encima de las listas (p. ej. archivos .orig). */
  top?: ReactNode
}) {
  const layout = useStore((s) => s.gitFileLayout)
  const tree = layout === 'tree'
  // Un conflicto se resuelve en el árbol de trabajo: solo aparece en «Sin preparar».
  const allStaged = files.filter((f) => f.staged && f.kind !== 'U')
  const allUnstaged = files.filter((f) => f.unstaged)
  // Filtro por ruta: con muchos archivos, las acciones masivas actúan solo sobre lo filtrado.
  const [filter, setFilter] = useState('')
  const fq = filter.trim().toLowerCase()
  const match = (f: FileChange): boolean => !fq || f.path.toLowerCase().includes(fq) || !!f.origPath?.toLowerCase().includes(fq)
  const staged = allStaged.filter(match)
  const unstaged = allUnstaged.filter(match)
  const filtering = !!fq
  const [showIgnored, setShowIgnored] = useState(false)
  // Carpetas plegadas, por lado («unstaged:src/api»).
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const box = useRef<HTMLDivElement>(null)
  // Tras preparar o quitar con el teclado, el foco sigue en la misma posición de la lista.
  const refocus = useRef<{ side: Side; index: number } | null>(null)
  useEffect(() => {
    const r = refocus.current
    if (!r) return
    refocus.current = null
    const rows = [...(box.current?.querySelectorAll<HTMLButtonElement>(`[data-file-row=${r.side}]`) ?? [])]
    const other = [...(box.current?.querySelectorAll<HTMLButtonElement>('[data-file-row]') ?? [])]
    const target = rows[Math.min(r.index, rows.length - 1)] ?? other[0]
    target?.focus()
    target?.click()
  }, [files])

  // Si el archivo elegido ya no está en ese lado (se preparó o se commiteó), se sigue al otro lado.
  useEffect(() => {
    if (!picked) return
    const here = (picked.side === 'staged' ? allStaged : allUnstaged).some((f) => f.path === picked.path)
    if (here) return
    const other: Side = picked.side === 'staged' ? 'unstaged' : 'staged'
    const there = (other === 'staged' ? allStaged : allUnstaged).some((f) => f.path === picked.path)
    setPicked(there ? { path: picked.path, side: other } : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files])

  const toast = useStore((s) => s.toast)
  const copyPatch = async (side: Side): Promise<void> => {
    try {
      const text = await rpc<string>('git.diffPatch', { projectId: p.id, staged: side === 'staged' })
      await navigator.clipboard.writeText(text)
      toast(side === 'staged' ? 'Cambios preparados copiados como patch' : 'Cambios sin preparar copiados como patch')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }
  const patchBtn = (side: Side) => (
    <button
      type="button"
      aria-label={side === 'staged' ? 'Copiar los cambios preparados como patch' : 'Copiar los cambios sin preparar como patch'}
      title="Copiar cambios como patch"
      onClick={() => void copyPatch(side)}
      className="flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover"
    >
      <ClipboardCopy size={13} aria-hidden />
    </button>
  )

  const stage = (list: FileChange[]): void => run('git.stage', { files: pathsOf(list) }, list.length === 1 ? 'Archivo preparado' : `${list.length} archivos preparados`)
  const unstage = (list: FileChange[]): void => run('git.unstage', { files: pathsOf(list) }, list.length === 1 ? 'Archivo quitado de preparados' : `${list.length} archivos quitados`)

  const discard = async (list: FileChange[]): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: list.length === 1 ? `¿Descartar los cambios de ${list[0].path}?` : `¿Descartar los cambios de ${list.length} archivo(s)?`,
      detail: 'Se pierden las modificaciones y se eliminan los archivos nuevos. No se puede deshacer.',
      confirmLabel: 'Descartar',
      danger: true
    })
    if (ok) run('git.discard', { files: list.map((f) => f.path), side: 'unstaged' }, 'Cambios descartados')
  }

  const onKey = (side: Side, f: FileChange) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const key = e.key.toLowerCase()
    if (e.metaKey || e.ctrlKey || e.altKey) return
    // Posición en pantalla (en el árbol no coincide con el orden de la lista).
    const sideRows = [...(box.current?.querySelectorAll<HTMLButtonElement>(`[data-file-row=${side}]`) ?? [])]
    const index = sideRows.indexOf(e.currentTarget)
    if (key === 's' && side === 'unstaged') {
      e.preventDefault()
      refocus.current = { side, index }
      stage([f])
    } else if (key === 'u' && side === 'staged') {
      e.preventDefault()
      refocus.current = { side, index }
      unstage([f])
    } else if (key === 'arrowdown' || key === 'arrowup') {
      e.preventDefault()
      const rows = [...(box.current?.querySelectorAll<HTMLButtonElement>('[data-file-row]') ?? [])]
      const i = rows.indexOf(e.currentTarget)
      const next = rows[i + (key === 'arrowdown' ? 1 : -1)]
      next?.focus()
      next?.click()
    }
  }

  const row = (f: FileChange, side: Side, depth?: number) => (
    <Row
      key={`${side}:${f.path}`}
      f={f}
      side={side}
      busy={busy}
      depth={depth}
      active={picked?.side === side && picked.path === f.path}
      onPick={() => setPicked({ path: f.path, side })}
      onToggle={() => (side === 'staged' ? unstage([f]) : stage([f]))}
      onDiscard={side === 'unstaged' && f.unstaged !== 'U' ? () => void discard([f]) : undefined}
      onKey={onKey(side, f)}
      run={run}
      onOpenFile={onOpenFile}
    />
  )

  const treeRows = (side: Side, list: FileChange[]) => {
    const out: ReactNode[] = []
    const walk = (n: DirNode, depth: number): void => {
      for (const d of n.dirs) {
        const key = `${side}:${d.path}`
        // Con filtro todo se ve desplegado.
        const closed = folded.has(key) && !filtering
        const inside = filesUnder(d)
        out.push(
          <div
            key={`d:${key}`}
            className="group relative flex h-7 items-center gap-1.5 pr-2.5 text-[12.5px] hover:bg-hover"
            style={{ paddingLeft: 10 + depth * 14 }}
          >
            <button
              type="button"
              aria-expanded={!closed}
              title={d.path}
              onClick={() =>
                setFolded((s) => {
                  const n2 = new Set(s)
                  if (n2.has(key)) n2.delete(key)
                  else n2.add(key)
                  return n2
                })
              }
              className="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-ink-2"
            >
              {closed ? <ChevronRight size={13} className="flex-none text-muted" /> : <ChevronDown size={13} className="flex-none text-muted" />}
              <Folder size={14} className="flex-none text-link" fill="currentColor" fillOpacity={closed ? 0.35 : 0.2} />
              <span className="truncate">{d.name}</span>
              {closed && <span className="text-[11px] text-muted">{inside.length}</span>}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={side === 'staged' ? `Quitar la carpeta ${d.path}` : `Preparar la carpeta ${d.path}`}
              title={side === 'staged' ? `Quitar ${inside.length} archivo(s) de ${d.name}` : `Preparar ${inside.length} archivo(s) de ${d.name}`}
              onClick={() => (side === 'staged' ? unstage(inside) : stage(inside.filter((f) => f.unstaged !== 'U')))}
              className="absolute top-1/2 right-1.5 hidden size-6 -translate-y-1/2 items-center justify-center rounded-md border-0 bg-hover text-ink group-hover:flex hover:bg-card"
            >
              {side === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
            </button>
          </div>
        )
        if (!closed) walk(d, depth + 1)
      }
      for (const f of n.files) out.push(row(f, side, depth))
    }
    walk(buildTree(list), 0)
    return out
  }
  const memoUnstaged = useMemo(() => (tree ? treeRows('unstaged', unstaged) : null), [tree, unstaged, picked, folded, busy, filtering]) // eslint-disable-line react-hooks/exhaustive-deps
  const memoStaged = useMemo(() => (tree ? treeRows('staged', staged) : null), [tree, staged, picked, folded, busy, filtering]) // eslint-disable-line react-hooks/exhaustive-deps

  const header = (label: string, n: number, total: number, actions: ReactNode) => (
    <div className="sticky top-0 z-[1] flex flex-none items-center gap-1.5 border-b border-line-soft bg-panel/60 px-2.5 py-1.5 backdrop-blur">
      <span className="flex flex-1 items-center gap-1.5 text-[11.5px] font-semibold tracking-wide text-muted uppercase">
        {label}
        <Count n={n} />
        {filtering && n !== total && <span className="font-normal tracking-normal normal-case">de {total}</span>}
      </span>
      {actions}
    </div>
  )

  const unstagedActions =
    unstaged.length > 0 && (
      <>
        {patchBtn('unstaged')}
        <IconButton
          tone="ghost"
          className="size-6! text-danger! hover:bg-danger-bg!"
          disabled={busy}
          label={filtering ? `Descartar los ${unstaged.length} filtrados…` : 'Descartar todos los cambios…'}
          onClick={() => void discard(unstaged)}
        >
          <Undo2 size={13} />
        </IconButton>
        <Button size="sm" disabled={busy} title="Preparar (S)" onClick={() => stage(unstaged)}>
          <Plus size={13} aria-hidden /> {filtering ? 'Preparar filtrados' : 'Preparar todo'}
        </Button>
      </>
    )
  const stagedActions =
    staged.length > 0 && (
      <>
        {patchBtn('staged')}
        <Button size="sm" disabled={busy} title="Quitar de preparados (U)" onClick={() => unstage(staged)}>
          <Minus size={13} aria-hidden /> {filtering ? 'Quitar filtrados' : 'Quitar todo'}
        </Button>
      </>
    )
  const emptyUnstaged = <div className="px-2.5 py-2 text-[12px] text-muted">{filtering ? 'Ninguno coincide.' : 'Sin cambios sin preparar'}</div>
  const emptyStaged = (
    <div className="px-2.5 py-2 text-[12px] text-muted">
      {filtering ? 'Ninguno coincide.' : (
        <>
          Nada preparado. Prepara con <Kbd>S</Kbd>, + o doble clic; sin nada preparado el commit incluye todo.
        </>
      )}
    </div>
  )

  // Al abrir Ignorados, las listas se pliegan y esa sección sube desde abajo hasta ocupar la columna.
  const grow = (on: boolean) => ({ flexGrow: on ? 1 : 0, flexBasis: 0 })
  const slide = 'transition-[flex-grow] duration-200 ease-out'

  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      {top}
      {(files.length > 6 || filtering) && !showIgnored && (
        <div className="relative flex-none border-b border-line-soft px-2.5 py-1.5">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-[18px] -translate-y-1/2 text-muted" aria-hidden />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
            placeholder={`Filtrar ${files.length} archivos…`}
            aria-label="Filtrar archivos por ruta"
            className="w-full rounded-md border border-line-strong bg-card py-1 pr-2 pl-7 text-[12px] outline-none focus:border-focus"
          />
        </div>
      )}
      {tree ? (
        <>
          <section aria-label="Sin preparar" className={`flex min-h-0 flex-col overflow-hidden ${slide}`} style={grow(!showIgnored)}>
            {header('Sin preparar', unstaged.length, allUnstaged.length, unstagedActions)}
            <div className="min-h-0 flex-1 overflow-y-auto py-1">{unstaged.length ? memoUnstaged : emptyUnstaged}</div>
          </section>
          <section aria-label="Preparados" className={`flex min-h-0 flex-col overflow-hidden border-t border-line ${slide}`} style={grow(!showIgnored)}>
            {header('Preparados', staged.length, allStaged.length, stagedActions)}
            <div className="min-h-0 flex-1 overflow-y-auto py-1">{staged.length ? memoStaged : emptyStaged}</div>
          </section>
        </>
      ) : (
        <div className={`min-h-0 overflow-y-auto ${slide}`} style={grow(!showIgnored)}>
          {header('Preparados', staged.length, allStaged.length, stagedActions)}
          {staged.length ? staged.map((f) => row(f, 'staged')) : emptyStaged}
          {header('Cambios', unstaged.length, allUnstaged.length, unstagedActions)}
          {unstaged.length ? unstaged.map((f) => row(f, 'unstaged')) : emptyUnstaged}
        </div>
      )}
      <section aria-label="Ignorados" className={`flex min-h-[31px] flex-col overflow-hidden border-t border-line ${slide}`} style={{ flexGrow: showIgnored ? 1 : 0, flexBasis: 'auto' }}>
        <button
          type="button"
          aria-expanded={showIgnored}
          onClick={() => setShowIgnored(!showIgnored)}
          className="flex flex-none items-center gap-1.5 border-0 bg-transparent px-2.5 py-1.5 text-left text-[11.5px] font-semibold tracking-wide text-muted uppercase hover:text-ink"
        >
          {showIgnored ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          Ignorados
          <span className="ml-auto font-normal tracking-normal normal-case">{showIgnored ? 'volver a los cambios' : ''}</span>
        </button>
        {showIgnored && (
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-line-soft">
            <Ignored p={p} />
          </div>
        )}
      </section>
    </div>
  )
}
