import { useQuery } from '@tanstack/react-query'
import { ClipboardCopy, History, Minus, MoreHorizontal, Plus, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { FileChange, IgnoredEntry, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

export type Side = 'staged' | 'unstaged'
export interface Picked {
  path: string
  side: Side
}

const KIND_LABEL: Record<string, string> = {
  M: 'modificado', A: 'agregado', D: 'eliminado', R: 'renombrado', '?': 'nuevo', U: 'conflicto'
}

const kindColor = (k: string): string =>
  k === 'A' || k === '?' ? 'text-ok' : k === 'D' || k === 'U' ? 'text-danger' : 'text-warn-ink'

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
  onOpenFile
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
}) {
  const [menu, setMenu] = useState(false)
  const k = (side === 'staged' ? f.staged : f.unstaged) ?? f.kind
  const huge = f.size != null && f.size >= 50 * 1024 * 1024
  return (
    <div className={`group relative flex items-center gap-2 px-2.5 py-[5px] ${active ? 'bg-sel' : 'hover:bg-hover'}`}>
      <span title={KIND_LABEL[k]} className={`w-3.5 flex-none text-center font-mono text-[12px] font-semibold ${kindColor(k)}`}>
        {k === '?' ? 'N' : k}
      </span>
      <button
        type="button"
        data-file-row={side}
        onClick={onPick}
        onKeyDown={onKey}
        title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-mono text-[12.5px] outline-none focus-visible:underline"
      >
        {f.path.includes('/') && <span className="text-muted">{f.path.slice(0, f.path.lastIndexOf('/') + 1)}</span>}
        {f.path.split('/').pop()}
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
        <span className="flex-none font-mono text-[11px] text-muted group-hover:hidden">
          <span className="text-ok">+{f.add}</span> <span className="text-danger">−{f.del}</span>
        </span>
      )}
      <span className="hidden flex-none items-center gap-0.5 group-focus-within:flex group-hover:flex">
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
        {!(side === 'staged' && k === 'U') && <button
          type="button"
          aria-label={side === 'staged' ? 'Quitar de preparados (U)' : 'Preparar (S)'}
          title={side === 'staged' ? 'Quitar de preparados (U)' : 'Preparar (S)'}
          disabled={busy}
          onClick={onToggle}
          className="flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-ink hover:bg-card"
        >
          {side === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
        </button>}
      </span>
      {menu && <IgnoreMenu f={f} run={run} onClose={() => setMenu(false)} />}
    </div>
  )
}

function Ignored({ p }: { p: Project }) {
  const q = useQuery({ queryKey: ['git', p.id, 'ignored'], queryFn: () => rpc<IgnoredEntry[]>('git.ignored', { projectId: p.id }) })
  return (
    <div className="border-t border-line-soft px-2.5 py-2">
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

/** Listas de archivos preparados y sin preparar, con acciones por archivo y teclado (S/U/↑/↓). */
export function StagingLists({
  p,
  files,
  picked,
  setPicked,
  run,
  busy,
  onOpenFile
}: {
  p: Project
  files: FileChange[]
  picked: Picked | null
  setPicked: (x: Picked | null) => void
  run: RunGit
  busy: boolean
  onOpenFile?: (path: string) => void
}) {
  // Un conflicto se resuelve en el árbol de trabajo: solo aparece en «Cambios».
  const staged = files.filter((f) => f.staged && f.kind !== 'U')
  const unstaged = files.filter((f) => f.unstaged)
  const [showIgnored, setShowIgnored] = useState(false)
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
    const here = (picked.side === 'staged' ? staged : unstaged).some((f) => f.path === picked.path)
    if (here) return
    const other: Side = picked.side === 'staged' ? 'unstaged' : 'staged'
    const there = (other === 'staged' ? staged : unstaged).some((f) => f.path === picked.path)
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
    const index = (side === 'staged' ? staged : unstaged).indexOf(f)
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

  const header = (label: string, n: number, actions: React.ReactNode) => (
    <div className="sticky top-0 z-[1] flex items-center gap-2 border-b border-line-soft bg-surface px-2.5 py-1.5">
      <span className="flex-1 text-[12px] font-semibold text-muted">
        {label} · {n}
      </span>
      {actions}
    </div>
  )

  return (
    <div ref={box} className="flex flex-col">
      {header(
        'Preparados',
        staged.length,
        staged.length > 0 && (
          <>
            {patchBtn('staged')}
            <Button size="sm" disabled={busy} onClick={() => unstage(staged)}>
              Quitar todo
            </Button>
          </>
        )
      )}
      {staged.length === 0 && <div className="px-2.5 py-2 text-[12px] text-muted">Nada preparado. Prepara archivos con + o con la tecla S.</div>}
      {staged.map((f) => (
        <Row
          key={`s:${f.path}`}
          f={f}
          side="staged"
          busy={busy}
          active={picked?.side === 'staged' && picked.path === f.path}
          onPick={() => setPicked({ path: f.path, side: 'staged' })}
          onToggle={() => unstage([f])}
          onKey={onKey('staged', f)}
          run={run}
          onOpenFile={onOpenFile}
        />
      ))}
      {header(
        'Cambios',
        unstaged.length,
        unstaged.length > 0 && (
          <>
            {patchBtn('unstaged')}
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void discard(unstaged)}>
              Descartar todo
            </Button>
            <Button size="sm" disabled={busy} onClick={() => stage(unstaged)}>
              Preparar todo
            </Button>
          </>
        )
      )}
      {unstaged.length === 0 && <div className="px-2.5 py-2 text-[12px] text-muted">Sin cambios sin preparar</div>}
      {unstaged.map((f) => (
        <Row
          key={`u:${f.path}`}
          f={f}
          side="unstaged"
          busy={busy}
          active={picked?.side === 'unstaged' && picked.path === f.path}
          onPick={() => setPicked({ path: f.path, side: 'unstaged' })}
          onToggle={() => stage([f])}
          onDiscard={f.unstaged === 'U' ? undefined : () => void discard([f])}
          onKey={onKey('unstaged', f)}
          run={run}
          onOpenFile={onOpenFile}
        />
      ))}
      <button
        type="button"
        aria-expanded={showIgnored}
        onClick={() => setShowIgnored(!showIgnored)}
        className="border-0 border-t border-line-soft bg-transparent px-2.5 py-1.5 text-left text-[12px] text-muted hover:text-ink"
      >
        {showIgnored ? '▾' : '▸'} Ignorados
      </button>
      {showIgnored && <Ignored p={p} />}
    </div>
  )
}
