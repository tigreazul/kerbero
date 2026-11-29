import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { BisectState, GitStatus, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { isAuthError, OP_LABEL, useGitActivity } from '../lib/gitActivity'
import { runInTerminal } from '../lib/terminals'
import { usePatchProject, useProvider } from '../lib/queries'
import { type GitView, useStore, INTENT_TTL } from '../lib/store'
import { ActivityPanel, RunningOps } from './GitActivity'
import type { RunGit } from './GitToolbar'
import DiffViewer from './DiffViewer'
import ImageDiff, { isImagePath } from './ImageDiff'
import { DiffPane, type Picked, StagingLists } from './GitChanges'
import GitBranches from './GitBranches'
import ConflictResolver from './ConflictResolver'
import GitCompare from './GitCompare'
import InteractiveRebase from './InteractiveRebase'
import { MergeDialog, RebaseDialog } from './MergeRebaseDialog'
import GitGraph from './GitGraph'
import GitFileView from './GitFileView'
import GitHistory from './GitHistory'
import GitStash from './GitStash'
import GitWorktrees from './GitWorktrees'
import GitSubmodules from './GitSubmodules'
import ShallowNotice from './ShallowNotice'
import GitLfs from './GitLfs'
import GitCommitBox from './GitCommitBox'
import { GitRemotes } from './GitRemotes'
import GitToolbar from './GitToolbar'
import { Activity, AlertTriangle, Archive, CheckCircle2, Boxes, ChevronDown, FileClock, FolderTree, GitBranch, GitCompareArrows, GitGraph as GitGraphIcon, Globe, HardDrive, History, Keyboard, ListChecks } from 'lucide-react'
import { Button, Count, IconButton, Kbd, Menu, MenuItem, MenuLabel } from './ui'

/** Último comando git del repo que terminó con error (para saber en qué paso falló). */
function lastFailed(repo: string): string | null {
  const items = Object.values(useGitActivity.getState().items)
    .filter((a) => a.repo === repo && (a.status === 'error' || a.status === 'timeout'))
    .sort((a, b) => b.id - a.id)
  return items[0]?.command ?? null
}

/** Diff de un archivo local con acciones por hunk y por línea (preparar, quitar, descartar). */
function ChangesDiff({ p, picked, files, run, busy }: { p: Project; picked: Picked | null; files: GitStatus['files']; run: RunGit; busy: boolean }) {
  const { provider, model } = useProvider()
  const f = picked ? files.find((x) => x.path === picked.path) : undefined
  // Los archivos nuevos sin seguimiento no tienen diff: se muestra su contenido.
  const untracked = picked?.side === 'unstaged' && f?.unstaged === '?'
  const diff = useQuery({
    queryKey: ['git', p.id, 'changesDiff', picked?.path, picked?.side, f?.origPath],
    queryFn: () =>
      rpc<string>('git.diffText', {
        projectId: p.id,
        staged: picked!.side === 'staged',
        files: f?.origPath ? [f.origPath, picked!.path] : [picked!.path],
        // El parche se arma sobre este diff: siempre exacto (sin -w) y con el contexto que
        // muestra el visor en este modo (3).
        ignoreWs: false,
        context: 3
      }),
    enabled: !!picked && !untracked
  })
  // Archivo en conflicto: resolutor de tres paneles en lugar del diff.
  if (f?.kind === 'U') return <ConflictResolver key={f.path} p={p} file={f.path} run={run} busy={busy} provider={provider} model={model} />
  // Imagen nueva sin seguimiento: visor de imágenes (solo «después»).
  if (picked && untracked && isImagePath(picked.path)) return <ImageDiff projectId={p.id} file={picked.path} />
  if (!picked || untracked) return <DiffPane projectId={p.id} picked={picked} />
  return (
    <DiffViewer
      text={diff.data ?? ''}
      loading={diff.isLoading}
      error={diff.isError ? errText(diff.error) : null}
      title={
        <span className="font-mono">
          {picked.path} <span className="font-sans text-muted">· {picked.side === 'staged' ? 'preparado' : 'sin preparar'}</span>
        </span>
      }
      path={picked.path}
      imageCtx={{ projectId: p.id, staged: picked.side === 'staged' }}
      // Un renombre sin preparar (intent-to-add) no admite parches parciales: el hunk iría a la
      // ruta vieja del índice. Se prepara el archivo entero con +.
      actions={picked.side === 'staged' ? 'unstage' : f?.origPath ? null : 'stage'}
      busy={busy || diff.isFetching}
      onApply={(patch, mode, label) => run('git.applyPatch', { patch, cached: mode.cached, reverse: mode.reverse }, label)}
      emptyText="Sin diferencias de texto"
    />
  )
}

/** Estado del bisect: commit a probar, cuántos quedan, culpable y marcas bueno/malo/omitir. */
function BisectInfo({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const q = useQuery({ queryKey: ['git', p.id, 'bisect'], queryFn: () => rpc<BisectState>('git.bisectState', { projectId: p.id }) })
  const b = q.data
  if (!b?.active) return null
  if (b.culprit) {
    return (
      <div className="text-[12.5px] leading-relaxed text-sub">
        Encontrado: <span className="font-mono font-semibold text-ink">{b.culprit.slice(0, 10)}</span> es el primer commit malo.
        Termina el bisect para volver a tu rama.
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2 text-[12.5px] leading-relaxed text-sub">
      <div>
        Prueba este commit (tu proyecto ya está en él):{' '}
        <span className="font-mono text-ink">{b.current?.slice(0, 10)}</span> {b.currentSubject}
        {b.remaining != null && <span className="text-muted"> · quedan ~{b.remaining} por probar</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => run('git.bisectMark', { mark: 'good' }, 'Marcado como bueno')}>
          Funciona (bueno)
        </Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => run('git.bisectMark', { mark: 'bad' }, 'Marcado como malo')}>
          Falla (malo)
        </Button>
        <Button size="sm" disabled={busy} onClick={() => run('git.bisectMark', { mark: 'skip' }, 'Commit omitido')}>
          No se puede probar (omitir)
        </Button>
      </div>
    </div>
  )
}

/** Archivos .orig que dejan las herramientas de merge externas, con opción de borrarlos. */
function OrigFiles({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const q = useQuery({ queryKey: ['git', p.id, 'origFiles'], queryFn: () => rpc<string[]>('git.origFiles', { projectId: p.id }) })
  const n = q.data?.length ?? 0
  if (!n) return null
  return (
    <div className="flex items-center gap-2 border-b border-line-soft px-2.5 py-1.5 text-[12px] text-muted">
      <span className="flex-1" title={q.data!.join('\n')}>
        {n} archivo(s) .orig de herramientas de merge
      </span>
      <Button
        size="sm"
        disabled={busy}
        onClick={async () => {
          const ok = await window.kerbero.confirm({
            message: `¿Borrar ${n} archivo(s) .orig?`,
            detail: q.data!.join('\n'),
            confirmLabel: 'Borrar',
            danger: true
          })
          if (ok) run('git.cleanOrig', undefined, 'Archivos .orig borrados')
        }}
      >
        Borrar
      </Button>
    </div>
  )
}

/** Separador arrastrable entre la lista de archivos y el diff. */
function Splitter({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  const start = useRef<{ x: number; w: number } | null>(null)
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      tabIndex={0}
      title="Arrastra para cambiar el ancho"
      onPointerDown={(e) => {
        start.current = { x: e.clientX, w: width }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (start.current) onChange(Math.min(720, Math.max(280, start.current.w + e.clientX - start.current.x)))
      }}
      onPointerUp={() => (start.current = null)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onChange(Math.max(280, width - 20))
        if (e.key === 'ArrowRight') onChange(Math.min(720, width + 20))
      }}
      className="w-1 flex-none cursor-col-resize bg-line-soft hover:bg-focus focus-visible:bg-focus"
    />
  )
}

interface NavItem {
  value: GitView
  label: string
  icon: ReactNode
  count?: number
  tone?: 'default' | 'danger'
  hint?: string
}

const SHORTCUTS: { keys: string[]; label: string }[] = [
  { keys: ['⌥', '1…6'], label: 'Ir a Cambios, Historial, Grafo, Ramas, Stash, Comparar' },
  { keys: ['S'], label: 'Preparar el archivo elegido (o doble clic)' },
  { keys: ['U'], label: 'Quitar el archivo de preparados (o doble clic)' },
  { keys: ['↑', '↓'], label: 'Moverse entre archivos' },
  { keys: ['⌘', '↩'], label: 'Abrir el panel de commit / commit' },
  { keys: ['Esc'], label: 'Cerrar el panel de commit' },
  { keys: ['⌘', '⇧', '↩'], label: 'Preparar todo y commit' },
  { keys: ['⌘', 'L'], label: 'Fetch' },
  { keys: ['⌘', '⇧', 'L'], label: 'Pull' },
  { keys: ['⌘', 'K'], label: 'Paleta de comandos' },
  { keys: ['⌘', 'F'], label: 'Buscar en el diff' }
]

/** Pestañas de la sección Git: las de uso diario a la vista, el resto en «Más», y la chuleta de atajos. */
function GitNav({
  view,
  primary,
  more,
  inMore,
  fileLabel,
  onChange
}: {
  view: GitView
  primary: NavItem[]
  more: NavItem[]
  inMore: NavItem | undefined
  fileLabel: string | null
  onChange: (v: GitView) => void
}) {
  const [menu, setMenu] = useState<'more' | 'keys' | null>(null)

  // ⌥1…⌥6: vistas principales (con e.code: en macOS ⌥ cambia el carácter de la tecla).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      const m = /^Digit([1-9])$/.exec(e.code)
      if (!m) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      const item = primary[Number(m[1]) - 1]
      if (!item) return
      e.preventDefault()
      onChange(item.value)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [primary, onChange])

  const tab = (it: NavItem, i: number | null) => {
    const active = it.value === view
    return (
      <button
        key={it.value}
        type="button"
        role="tab"
        aria-selected={active}
        title={i != null ? `${it.label} (⌥${i + 1})` : it.label}
        onClick={() => onChange(it.value)}
        className={`relative flex flex-none items-center gap-1.5 border-0 bg-transparent px-2.5 pt-2 pb-2.5 text-[12.5px] font-medium whitespace-nowrap ${
          active ? 'text-ink' : 'text-muted hover:text-ink'
        }`}
      >
        <span className={`hidden @[760px]:inline ${active ? 'text-ink' : 'text-muted'}`} aria-hidden>
          {it.icon}
        </span>
        {it.label}
        {!!it.count && <Count n={it.count} tone={it.tone === 'danger' ? 'danger' : 'default'} />}
        {active && <span aria-hidden className="absolute inset-x-1.5 bottom-[-1px] h-[2px] rounded-full bg-ink" />}
      </button>
    )
  }

  return (
    <div className="@container flex flex-none items-end gap-0.5 border-b border-line px-[14px]">
      <div role="tablist" aria-label="Vistas de Git" className="flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none]">
        {primary.map((it, i) => tab(it, i))}
        {inMore && tab(inMore, null)}
        {fileLabel &&
          tab({ value: 'archivo', label: fileLabel, icon: <FileClock size={14} /> }, null)}
      </div>
      <div className="relative mb-1.5">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menu === 'more'}
          onClick={() => setMenu(menu === 'more' ? null : 'more')}
          className="flex items-center gap-1 rounded-md border-0 bg-transparent px-2 py-1 text-[12.5px] font-medium text-muted hover:bg-hover hover:text-ink"
        >
          Más <ChevronDown size={13} aria-hidden />
        </button>
        <Menu open={menu === 'more'} onClose={() => setMenu(null)} width="w-64" align="left">
          {more.map((m) => (
            <MenuItem
              key={m.value}
              icon={m.icon}
              hint={m.hint}
              onClick={() => {
                setMenu(null)
                onChange(m.value)
              }}
            >
              <span className={m.value === view ? 'font-semibold' : ''}>{m.label}</span>
            </MenuItem>
          ))}
        </Menu>
      </div>
      <span className="flex-1" />
      <div className="relative mb-1.5">
        <IconButton tone="ghost" label="Atajos de teclado" aria-expanded={menu === 'keys'} onClick={() => setMenu(menu === 'keys' ? null : 'keys')}>
          <Keyboard size={15} />
        </IconButton>
        <Menu open={menu === 'keys'} onClose={() => setMenu(null)} width="w-80">
          <MenuLabel>Atajos de teclado</MenuLabel>
          <div className="flex flex-col gap-1 px-2 pb-1.5">
            {SHORTCUTS.map((s) => (
              <div key={s.label} className="flex items-center gap-3 text-[12px] text-sub">
                <span className="flex-1">{s.label}</span>
                <span className="flex flex-none gap-0.5">
                  {s.keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </Menu>
      </div>
    </div>
  )
}

export default function GitTab({ project: p }: { project: Project }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const view = useStore((s) => s.gitView)
  const select = useStore((s) => s.select)
  const { provider, model } = useProvider()
  const split = useStore((s) => s.gitSplit)
  const set = useStore((s) => s.set)
  const [picked, setPicked] = useState<Picked | null>(null)
  const [fileView, setFileView] = useState<{ file: string; rev?: string; line?: number; from: GitView } | null>(null)
  const [cmp, setCmp] = useState<{ a?: string; b?: string; file?: string; line?: number | null; n: number }>({ n: 0 })
  const [focus, setFocus] = useState<{ hash: string; n: number } | null>(null)
  // Diálogos de merge, rebase y rebase interactivo.
  const [dialog, setDialog] = useState<
    { kind: 'merge'; target: string } | { kind: 'rebase' | 'onto'; onto: string } | { kind: 'interactive'; base: string } | null
  >(null)
  // Historial queda montado (oculto) al ir a un archivo o a Comparar: conserva filtros y selección.
  const [historyMounted, setHistoryMounted] = useState(view === 'historial')
  const [graphMounted, setGraphMounted] = useState(view === 'grafo')
  useEffect(() => {
    if (view === 'historial') setHistoryMounted(true)
    if (view === 'grafo') setGraphMounted(true)
  }, [view])
  // 'archivo' se persiste, pero el archivo elegido no: sin él se vuelve a Historial.
  useEffect(() => {
    if (view === 'archivo' && !fileView) set({ gitView: 'historial' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const openFile = (file: string, rev?: string, line?: number): void => {
    setFileView({ file, rev, line, from: view === 'archivo' ? 'historial' : view })
    set({ gitView: 'archivo' })
  }

  // Pedidos desde fuera de la pestaña (paleta de comandos, búsqueda entre proyectos…).
  const intent = useStore((s) => s.gitIntent)
  useEffect(() => {
    if (!intent || intent.projectId !== p.id) return
    const it = intent.intent
    if (it.kind === 'action') return // los atienden la barra y la caja de commit
    useStore.setState({ gitIntent: null })
    if (Date.now() - intent.at > INTENT_TTL) return
    if (it.kind === 'commit') {
      setFocus((f) => ({ hash: it.hash, n: (f?.n ?? 0) + 1 }))
      set({ gitView: 'historial' })
    } else if (it.kind === 'file') {
      setFileView({ file: it.file, rev: it.rev, line: it.line, from: 'historial' })
      set({ gitView: 'archivo' })
    } else if (it.kind === 'compare') {
      setCmp((c) => ({ a: it.a, b: it.b, file: it.file, line: it.line, n: c.n + 1 }))
      set({ gitView: 'comparar' })
    } else if (it.kind === 'view') {
      set({ gitView: it.view })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.n, p.id])
  const [committing, setCommitting] = useState(false)
  const [commitHost, setCommitHost] = useState<HTMLDivElement | null>(null)

  const status = useQuery({
    queryKey: ['git', p.id, 'status'],
    queryFn: () => rpc<GitStatus>('git.status', { projectId: p.id }),
    enabled: p.hasGit
  })
  const files = status.data?.files ?? []
  // Sin cambios no hay nada que mostrar en el diff (la lista que lo limpiaba ya no está montada).
  useEffect(() => {
    if (status.data && status.data.files.length === 0) setPicked(null)
  }, [status.data])
  // Sin archivo elegido se abre el primero (los conflictos antes): el diff nunca queda vacío.
  useEffect(() => {
    if (picked || !status.data?.files.length) return
    const fs = status.data.files
    // Mismos criterios que las listas: un conflicto solo aparece del lado sin preparar.
    const first = fs.find((f) => f.kind === 'U' && f.unstaged) ?? fs.find((f) => f.unstaged) ?? fs.find((f) => f.staged && f.kind !== 'U')
    if (first) setPicked({ path: first.path, side: first.unstaged ? 'unstaged' : 'staged' })
  }, [picked, status.data])

  // El repo pudo cambiar desde fuera: si el conteo guardado no coincide, se refresca el proyecto.
  const liveCount = status.data?.files.length
  useEffect(() => {
    if (liveCount != null && liveCount !== p.dirtyCount) {
      void rpc<Project>('projects.refresh', { projectId: p.id }).then(patch).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCount, p.id])

  const run = useMutation({
    mutationFn: ({ method, params }: { method: string; params?: Record<string, unknown>; done: string }) =>
      rpc<{ project: Project; output?: string }>(method, { projectId: p.id, ...params }),
    onSuccess: (r, v) => {
      patch(r.project)
      toast(v.done)
    },
    onError: (e, v) => {
      const text = errText(e)
      // Lo que falló fue la red (y no el commit o un hook): se reintenta lo mismo en la terminal.
      const failed = lastFailed(p.path) ?? ''
      const retry = failed.startsWith('git pull')
        ? 'git pull --ff-only'
        : failed.startsWith('git push')
          ? status.data?.upstream
            ? 'git push'
            : 'git push -u origin HEAD'
          : null
      const network = ['git.push', 'git.pull', 'git.commit'].includes(v.method)
      if (retry && network && isAuthError(text)) {
        toast(`${text}\n\nGit necesita credenciales o confirmar el servidor: hazlo en la terminal.`, 'error', {
          label: 'Reintentar en terminal',
          run: () => void runInTerminal(p.id, retry).catch((err) => toast(errText(err), 'error'))
        })
      } else {
        toast(text, 'error')
      }
    },
    onSettled: (_r, _e, v) => {
      // Quitar un worktree lo saca del catálogo (barra lateral).
      if (v.method === 'git.worktreeRemove') void qc.invalidateQueries({ queryKey: ['catalog'] })
      return qc.invalidateQueries({ queryKey: ['git', p.id] })
    }
  })

  // ⌘L fetch · ⌘⇧L pull, mientras la pestaña Git está abierta.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!p.hasGit || !e.metaKey || e.altKey || e.key.toLowerCase() !== 'l' || run.isPending) return
      e.preventDefault()
      if (e.shiftKey) run.mutate({ method: 'git.pull', done: 'Pull completado' })
      else run.mutate({ method: 'git.fetch', done: 'Fetch completado' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id, run.isPending])

  const opAction = async (action: 'continue' | 'skip' | 'abort'): Promise<void> => {
    const label = OP_LABEL[status.data?.opState ?? ''] ?? 'La operación'
    if (action === 'skip') {
      const ok = await window.kerbero.confirm({
        message: '¿Omitir el commit actual?',
        detail:
          'El commit que se está aplicando queda fuera de la historia y se descartan sus cambios y las resoluciones de conflictos que hayas hecho en el árbol de trabajo.',
        confirmLabel: 'Omitir commit',
        danger: true
      })
      if (!ok) return
    }
    if (action === 'abort') {
      const ok = await window.kerbero.confirm({
        message: `¿Abortar ${label.toLowerCase()}?`,
        detail: 'El repositorio vuelve al estado anterior a la operación y se pierden las resoluciones de conflictos hechas.',
        confirmLabel: 'Abortar',
        danger: true
      })
      if (!ok) return
    }
    const done = { continue: `${label} continuado`, skip: 'Commit omitido', abort: `${label} abortado` }[action]
    run.mutate({ method: 'git.opAction', params: { action }, done })
  }

  const removeLock = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: '¿Eliminar el archivo index.lock?',
      detail:
        'Quedó de un git que se interrumpió y bloquea cualquier operación. Elimínalo solo si no hay otro programa usando git en este repositorio (editor, terminal, otra app).',
      confirmLabel: 'Eliminar index.lock',
      danger: true
    })
    if (ok) run.mutate({ method: 'git.removeIndexLock', done: 'index.lock eliminado' })
  }

  const init = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Inicializar un repositorio git en "${p.name}"?`,
      detail: p.path,
      confirmLabel: 'git init'
    })
    if (ok) run.mutate({ method: 'git.init', done: 'Repositorio inicializado' })
  }

  if (!p.hasGit) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-6">
        <div className="mx-auto flex max-w-[860px] flex-col items-start gap-2.5 rounded-xl border border-dashed border-dash p-[26px]">
          <div className="text-[15px] font-semibold">Esta carpeta no tiene repositorio git</div>
          <div className="text-[13.5px] leading-relaxed text-sub">
            Inicializa uno para llevar historial y hacer commits desde aquí.
          </div>
          <Button variant="primary" className="mt-1 font-mono" disabled={run.isPending} onClick={() => void init()}>
            git init
          </Button>
        </div>
      </div>
    )
  }

  const st = status.data
  const busy = run.isPending || committing
  const op = st?.opState ?? null
  const conflicts = files.filter((f) => f.kind === 'U').length
  // El motor solo informa la edad si el lock parece huérfano (viejo y sin git vivo en el repo).
  const staleLock = st?.indexLockAge != null
  const runGit = (method: string, params: Record<string, unknown> | undefined, done: string): void => run.mutate({ method, params, done })

  // Vistas de todos los días en pestañas; las de mantenimiento en «Más».
  const lfsRelevant = !!st?.usesLfs || files.some((f) => (f.size ?? 0) >= 50 * 1024 * 1024 && !f.lfs)
  const primary: NavItem[] = [
    { value: 'cambios', label: 'Cambios', icon: <ListChecks size={14} />, count: files.length, tone: conflicts ? 'danger' : 'default' },
    { value: 'historial', label: 'Historial', icon: <History size={14} /> },
    { value: 'grafo', label: 'Grafo', icon: <GitGraphIcon size={14} /> },
    { value: 'ramas', label: 'Ramas', icon: <GitBranch size={14} /> },
    { value: 'stash', label: 'Stash', icon: <Archive size={14} />, count: p.stashCount ?? 0 },
    { value: 'comparar', label: 'Comparar', icon: <GitCompareArrows size={14} /> }
  ]
  const more: NavItem[] = [
    { value: 'worktrees', label: 'Worktrees', icon: <FolderTree size={14} />, hint: 'Varias ramas en carpetas a la vez' },
    ...(st?.hasSubmodules || view === 'submodulos' ? [{ value: 'submodulos' as GitView, label: 'Submódulos', icon: <Boxes size={14} /> }] : []),
    ...(lfsRelevant || view === 'lfs' ? [{ value: 'lfs' as GitView, label: 'Git LFS', icon: <HardDrive size={14} />, hint: lfsRelevant && !st?.usesLfs ? 'Hay archivos grandes sin LFS' : undefined }] : []),
    { value: 'remotos', label: 'Remotos', icon: <Globe size={14} />, hint: 'Remotos, identidad y claves SSH' },
    { value: 'actividad', label: 'Actividad', icon: <Activity size={14} />, hint: 'Comandos git ejecutados y su salida' }
  ]
  const inMore = more.find((m) => m.value === view)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-none flex-col gap-2.5 px-[22px] pt-3.5 pb-2.5">
        <GitToolbar p={p} st={st} dirty={files.length} busy={busy} run={runGit}
            onNavigate={(v) => set({ gitView: v })}
            onOpenFinding={(f) => {
              setCmp((c) => ({ a: f.base, b: f.head, file: f.file, line: f.line, n: c.n + 1 }))
              set({ gitView: 'comparar' })
            }}
          />
        <RunningOps repo={p.path} />
        <ShallowNotice p={p} st={st} run={runGit} busy={busy} />
        {op && (
          <div role="alert" className="flex flex-col gap-2 rounded-xl border border-warn bg-warn/5 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-warn-ink">
              <AlertTriangle size={15} aria-hidden />
              {OP_LABEL[op] ?? op} en curso
              {conflicts > 0 && ` · ${conflicts} archivo(s) en conflicto`}
            </div>
            {op === 'bisect' ? (
              <BisectInfo p={p} run={runGit} busy={busy} />
            ) : (
              <div className="text-[12.5px] leading-relaxed text-sub">
                {conflicts > 0
                  ? 'Resuelve cada archivo en conflicto en Cambios (al elegirlo se abre el resolutor) o en tu editor; después continúa. Mientras tanto el commit normal está desactivado.'
                  : 'No quedan conflictos: puedes continuar. Mientras tanto el commit normal está desactivado.'}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {op !== 'bisect' && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || conflicts > 0}
                  title={conflicts > 0 ? 'Quedan conflictos por resolver' : undefined}
                  onClick={() => void opAction('continue')}
                >
                  Continuar
                </Button>
              )}
              {op !== 'merge' && op !== 'bisect' && (
                <Button size="sm" disabled={busy} onClick={() => void opAction('skip')}>
                  Omitir commit
                </Button>
              )}
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void opAction('abort')}>
                {op === 'bisect' ? 'Terminar bisect' : 'Abortar'}
              </Button>
              <Button
                size="sm"
                onClick={() => void runInTerminal(p.id, 'git status').catch((e) => toast(errText(e), 'error'))}
              >
                Abrir en terminal
              </Button>
            </div>
          </div>
        )}

        {staleLock && (
          <div role="alert" className="flex items-center gap-3 rounded-xl border border-danger-line bg-danger-bg px-3.5 py-3">
            <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-danger">
              Posible lock huérfano: hay un <span className="font-mono">index.lock</span> de hace{' '}
              {fmtLockAge(st!.indexLockAge!)} y ningún git trabajando en este repo. Mientras exista, git no puede escribir
              aquí.
            </div>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void removeLock()}>
              Eliminar
            </Button>
          </div>
        )}
        {status.isError && (
          <div className="selectable rounded-xl border border-danger-line bg-danger-bg px-3.5 py-3 text-[12.5px] text-danger">
            {errText(status.error)}
          </div>
        )}
      </div>
      <GitNav
        view={view}
        primary={primary}
        more={more}
        inMore={inMore}
        fileLabel={view === 'archivo' && fileView ? fileView.file.split('/').pop()! : null}
        onChange={(v) => set({ gitView: v })}
      />

      {view === 'cambios' ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 flex-none flex-col" style={{ width: split }}>
            <div className="flex min-h-0 flex-1 flex-col">
              {files.length === 0 && st ? (
                <div className="m-3 flex flex-col items-start gap-1.5 rounded-xl border border-ok-line bg-ok-bg px-3.5 py-3">
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-ok">
                    <CheckCircle2 size={15} aria-hidden /> Árbol de trabajo limpio
                  </div>
                  <div className="text-[12px] leading-relaxed text-sub">
                    {st.upstream && st.ahead > 0
                      ? `Tienes ${st.ahead} commit(s) sin enviar a ${st.upstream}.`
                      : st.upstream && st.behind > 0
                        ? `${st.upstream} tiene ${st.behind} commit(s) que aún no trajiste.`
                        : p.lastCommitMsg
                          ? `Último commit: ${p.lastCommitMsg}`
                          : 'No hay nada pendiente.'}
                  </div>
                  <button type="button" onClick={() => set({ gitView: 'historial' })} className="border-0 bg-transparent p-0 text-[12px] font-medium text-link hover:underline">
                    Ver historial →
                  </button>
                </div>
              ) : (
                <StagingLists
                  p={p}
                  files={files}
                  picked={picked}
                  setPicked={setPicked}
                  run={runGit}
                  busy={busy}
                  onOpenFile={(f) => openFile(f)}
                  top={<OrigFiles p={p} run={runGit} busy={busy} />}
                />
              )}
            </div>
            <GitCommitBox p={p} st={st} files={files} busy={busy} setBusy={setCommitting} run={runGit} panelHost={commitHost} />
          </div>
          <Splitter width={split} onChange={(w) => set({ gitSplit: w })} />
          <div className="min-h-0 min-w-0 flex-1">
            <ChangesDiff p={p} picked={picked} files={files} run={runGit} busy={busy} />
          </div>
          {/* Panel de commit: lo monta GitCommitBox aquí cuando se abre. */}
          <div ref={setCommitHost} className="flex min-h-0 flex-none" />
        </div>
      ) : view === 'historial' || view === 'grafo' ? null : view === 'ramas' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitBranches
            p={p}
            run={runGit}
            busy={busy}
            onMerge={(target) => setDialog({ kind: 'merge', target })}
            onRebase={(onto, mode) => setDialog({ kind: mode, onto })}
            onShowCommit={(h) => {
              setFocus({ hash: h, n: (focus?.n ?? 0) + 1 })
              set({ gitView: 'historial' })
            }}
            onCompare={(a, b) => {
              setCmp({ a, b, n: cmp.n + 1 })
              set({ gitView: 'comparar' })
            }}
          />
        </div>
      ) : view === 'stash' ? (
        <div className="flex min-h-0 flex-1">
          <GitStash p={p} run={runGit} busy={busy} dirty={files.length} provider={provider} model={model} />
        </div>
      ) : view === 'worktrees' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitWorktrees p={p} run={runGit} busy={busy} onOpenProject={(id) => select(id, 'git')} />
        </div>
      ) : view === 'lfs' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitLfs p={p} st={st} run={runGit} busy={busy} />
        </div>
      ) : view === 'submodulos' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitSubmodules p={p} run={runGit} busy={busy} />
        </div>
      ) : view === 'comparar' ? (
        <div className="flex min-h-0 flex-1">
          <GitCompare key={cmp.n} p={p} a={cmp.a} b={cmp.b} file={cmp.file} line={cmp.line} />
        </div>
      ) : view === 'archivo' && fileView ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitFileView
            p={p}
            key={`${fileView.file}:${fileView.rev ?? ''}:${fileView.line ?? ''}`}
            file={fileView.file}
            rev={fileView.rev}
            line={fileView.line}
            onBack={() => set({ gitView: fileView.from })}
            onShowCommit={(h) => {
              setFocus({ hash: h, n: (focus?.n ?? 0) + 1 })
              set({ gitView: 'historial' })
            }}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-[22px] pt-3 pb-6">
          {view === 'archivo' && <div className="pt-4 text-[13px] text-muted">Elige un archivo desde Cambios o Historial.</div>}
          {view === 'remotos' && <GitRemotes p={p} busy={busy} run={runGit} />}
          {view === 'actividad' && <ActivityPanel repo={p.path} projectId={p.id} open />}
        </div>
      )}
      {/* Grafo queda montado (oculto) al ver el detalle de un commit: conserva filtros, scroll y selección. */}
      {graphMounted && (
        <div className={`min-h-0 flex-1 flex-col ${view === 'grafo' ? 'flex' : 'hidden'}`}>
          <GitGraph
            p={p}
            run={runGit}
            busy={busy}
            dirty={files.length}
            onInteractive={(base) => setDialog({ kind: 'interactive', base })}
            onBisect={async (good) => {
              const ok = await window.kerbero.confirm({
                message: '¿Buscar con bisect el commit que rompió algo?',
                detail: `Se toma ${good.slice(0, 10)} como bueno y HEAD como malo. Kerbero irá cambiando tu proyecto a commits intermedios para que los pruebes y marques cada uno como bueno o malo. Al terminar vuelve a tu rama.`,
                confirmLabel: 'Empezar bisect'
              })
              if (ok) runGit('git.bisectStart', { bad: 'HEAD', good }, 'Bisect iniciado: prueba el commit actual')
            }}
            onShowCommit={(h) => {
              setFocus({ hash: h, n: (focus?.n ?? 0) + 1 })
              set({ gitView: 'historial' })
            }}
            onCompare={(a, b) => {
              setCmp({ a, b, n: cmp.n + 1 })
              set({ gitView: 'comparar' })
            }}
          />
        </div>
      )}
      {dialog?.kind === 'merge' && (
        <MergeDialog p={p} target={dialog.target} current={st?.branch ?? null} run={runGit} onClose={() => setDialog(null)} />
      )}
      {(dialog?.kind === 'rebase' || dialog?.kind === 'onto') && (
        <RebaseDialog p={p} onto={dialog.onto} current={st?.branch ?? null} run={runGit} mode={dialog.kind} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'interactive' && <InteractiveRebase p={p} base={dialog.base} run={runGit} onClose={() => setDialog(null)} />}
      {historyMounted && (
        <div className={`min-h-0 flex-1 ${view === 'historial' ? 'flex' : 'hidden'}`}>
          <GitHistory
            p={p}
            run={runGit}
            busy={busy}
            focus={focus}
            onOpenFile={openFile}
            onCompare={(a, b) => {
              setCmp({ a, b, n: cmp.n + 1 })
              set({ gitView: 'comparar' })
            }}
          />
        </div>
      )}
    </div>
  )
}

function fmtLockAge(secs: number): string {
  if (secs < 60) return `${secs} s`
  if (secs < 3600) return `${Math.floor(secs / 60)} min`
  if (secs < 172800) return `${Math.floor(secs / 3600)} h`
  return `${Math.floor(secs / 86400)} días`
}
