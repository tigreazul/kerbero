import { useQuery } from '@tanstack/react-query'
import { Archive, Bot, FileText } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { GitStatus, Project, StashEntry } from '@shared/types'
import { errText, fmtAgo, fmtDate, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import DiffViewer from './DiffViewer'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

type Props = {
  p: Project
  run: RunGit
  busy: boolean
  /** Archivos con cambios en el árbol de trabajo. */
  dirty: number
  provider?: { id: string; name: string } | null
  model?: string | null
}

const field =
  'rounded-[10px] border border-line-strong bg-card px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-muted focus:border-focus'

const AGENT_PREFIX = 'kerbero: antes del agente'

const isAgent = (s: StashEntry): boolean => s.message.startsWith(AGENT_PREFIX)

/** Quita el prefijo que pone git ("On rama: " / "WIP on rama: ") para mostrar el mensaje limpio. */
const cleanMsg = (s: StashEntry): string => {
  const m = s.message.match(/^(?:WIP on|On) [^:]+: (.*)$/s)
  return (m ? m[1] : s.message) || '(sin mensaje)'
}

const pad = (n: number): string => String(n).padStart(2, '0')

const nowText = (): string => {
  const d = new Date()
  return `${fmtDate(d.getTime() / 1000)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Saca las rutas del diff unificado (líneas 'diff --git a/X b/Y'); usa la ruta nueva. */
function filesFromDiff(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.startsWith('diff --git ')) continue
    const rest = line.slice(11)
    let path: string | null = null
    const quoted = rest.match(/"b\/((?:[^"\\]|\\.)*)"$/)
    if (quoted) path = quoted[1].replace(/\\(.)/g, '$1')
    else {
      const i = rest.lastIndexOf(' b/')
      if (i >= 0) path = rest.slice(i + 3)
    }
    if (path && !seen.has(path)) {
      seen.add(path)
      out.push(path)
    }
  }
  return out
}

function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="selectable m-3 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] text-danger">{children}</div>
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-muted">{children}</div>
}

function AgentChip() {
  return (
    <span
      title="Copia automática que Kerbero guardó antes de que editara el agente"
      className="inline-flex flex-none items-center gap-1 rounded-[5px] border border-warn bg-card px-1.5 py-px text-[10.5px] leading-[15px] text-warn-ink"
    >
      <Bot size={10} aria-hidden />
      agente
    </span>
  )
}

// ───────────────────────── guardar ─────────────────────────

/** Barra para guardar los cambios actuales en un stash (o una copia sin limpiar). */
function SaveBar({ p, run, busy, dirty, provider, model }: Props) {
  const toast = useStore((s) => s.toast)
  const [message, setMessage] = useState('')
  const [untracked, setUntracked] = useState(true)
  const [keepIndex, setKeepIndex] = useState(false)
  const [some, setSome] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [generating, setGenerating] = useState(false)
  const status = useQuery({
    queryKey: ['git', p.id, 'status'],
    queryFn: () => rpc<GitStatus>('git.status', { projectId: p.id }),
    enabled: some
  })
  const files = status.data?.files ?? []
  const disabled = dirty === 0
  // Solo las rutas elegidas que siguen con cambios (evita pathspecs que ya no existen).
  const chosen = files.filter((f) => picked.has(f.path)).map((f) => f.path)

  const generate = async (): Promise<void> => {
    if (!provider) return
    setGenerating(true)
    try {
      const text = await rpc<string>('ai.commitMessage', { projectId: p.id, mode: 'head', provider: provider.id, model })
      setMessage((text.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 72))
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      setGenerating(false)
    }
  }

  const toggleFile = (path: string): void => {
    const next = new Set(picked)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    setPicked(next)
  }

  const save = (): void => {
    const params: Record<string, unknown> = { includeUntracked: untracked, keepIndex }
    const m = message.trim()
    if (m) params.message = m
    if (some) params.files = chosen
    run('git.stashPush', params, some ? `${chosen.length} archivo(s) guardados en un stash` : 'Cambios guardados en un stash')
    setMessage('')
    setPicked(new Set())
  }

  const snapshot = (): void => {
    run('git.stashSnapshot', { message: message.trim() || `kerbero: copia manual ${nowText()}` }, 'Copia guardada en la lista (tus archivos no cambiaron)')
    setMessage('')
  }

  return (
    <form
      className="flex flex-none flex-col gap-2 border-b border-line-soft px-3 py-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy && !disabled && (!some || chosen.length > 0)) save()
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-medium text-muted">Guardar cambios en un stash</span>
        <span className="text-[11.5px] text-muted">{disabled ? 'Sin cambios' : `${dirty} archivo(s) con cambios`}</span>
      </div>
      <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0 disabled:opacity-60">
        <div className="flex items-center gap-1.5">
          <input
            aria-label="Mensaje del stash"
            value={message}
            maxLength={200}
            onChange={(e) => setMessage(e.target.value.replace(/\n/g, ' '))}
            placeholder="Mensaje (opcional)"
            className={`${field} min-w-0 flex-1`}
          />
          {provider && (
            <Button size="sm" disabled={generating} title={`Generar el mensaje con ${provider.name}`} onClick={() => void generate()}>
              {generating ? 'Generando…' : 'IA'}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
          <label className="flex items-center gap-1.5" title="Guarda también los archivos sin seguimiento (--include-untracked)">
            <input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} className="accent-ink" />
            Incluir archivos nuevos
          </label>
          <label className="flex items-center gap-1.5" title="Lo preparado queda también en tu disco (--keep-index)">
            <input type="checkbox" checked={keepIndex} onChange={(e) => setKeepIndex(e.target.checked)} className="accent-ink" />
            Conservar lo preparado
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={some} onChange={(e) => setSome(e.target.checked)} className="accent-ink" />
            Solo algunos archivos
          </label>
        </div>
        {some && (
          <div className="max-h-40 overflow-auto rounded-lg border border-line">
            {status.isLoading && <div className="px-2.5 py-2 text-[12px] text-muted">Cargando archivos…</div>}
            {status.isError && <div className="px-2.5 py-2 text-[12px] text-danger">{errText(status.error)}</div>}
            {status.isSuccess && files.length === 0 && <div className="px-2.5 py-2 text-[12px] text-muted">No hay archivos con cambios</div>}
            {files.map((f) => (
              <label key={f.path} className="flex items-center gap-2 border-b border-line-soft px-2.5 py-1 text-[12px] last:border-b-0 hover:bg-hover">
                <input type="checkbox" checked={picked.has(f.path)} onChange={() => toggleFile(f.path)} className="accent-ink" />
                <span className="w-3 flex-none font-mono text-[11px] text-muted">{f.kind}</span>
                <span className="min-w-0 flex-1 truncate font-mono" title={f.path}>
                  {f.path}
                </span>
              </label>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" type="submit" disabled={busy || (some && chosen.length === 0)}>
            <Archive size={12} aria-hidden />
            Guardar en stash
          </Button>
          <Button size="sm" disabled={busy} title="Guarda una copia de tus cambios (incluidos los archivos nuevos) en la lista sin tocar tu disco" onClick={snapshot}>
            Guardar copia sin limpiar
          </Button>
        </div>
      </fieldset>
    </form>
  )
}

// ───────────────────────── lista ─────────────────────────

function StashRow({ s, active, onPick }: { s: StashEntry; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      aria-current={active || undefined}
      onClick={onPick}
      className={`flex w-full flex-col gap-0.5 border-0 border-b border-line-soft px-3 py-2 text-left ${active ? 'bg-sel' : 'bg-transparent hover:bg-hover'}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex-none font-mono text-[11.5px] text-muted">{s.selector}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink" title={s.message}>
          {cleanMsg(s)}
        </span>
        {isAgent(s) && <AgentChip />}
      </div>
      <div className="flex min-w-0 items-center gap-2 text-[11.5px] text-muted">
        {s.branch && <span className="min-w-0 truncate font-mono">{s.branch}</span>}
        <span className="flex-none">· {s.files} archivo(s)</span>
        <span className="ml-auto flex-none">{fmtAgo(s.at)}</span>
      </div>
    </button>
  )
}

// ───────────────────────── detalle ─────────────────────────

function Detail({ p, s, run, busy }: { p: Project; s: StashEntry; run: RunGit; busy: boolean }) {
  const [renaming, setRenaming] = useState(false)
  const [newMsg, setNewMsg] = useState('')
  const show = useQuery({
    queryKey: ['git', p.id, 'stashShow', s.hash, s.index],
    queryFn: () => rpc<string>('git.stashShow', { projectId: p.id, index: s.index, hash: s.hash })
  })
  const text = show.data ?? ''
  const files = useMemo(() => filesFromDiff(text), [text])

  const apply = (pop: boolean): void =>
    run('git.stashApply', { index: s.index, hash: s.hash, pop }, pop ? `${s.selector} aplicado y borrado` : `${s.selector} aplicado`)

  const rename = (): void => {
    const m = newMsg.trim()
    setRenaming(false)
    if (m && m !== cleanMsg(s)) run('git.stashRename', { index: s.index, hash: s.hash, message: m }, 'Stash renombrado (ahora es stash@{0})')
  }

  const drop = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Borrar ${s.selector}?`,
      detail: `«${cleanMsg(s)}» · ${s.files} archivo(s).\n\nSe pierden los cambios guardados en este stash. No se puede deshacer.`,
      confirmLabel: 'Borrar',
      danger: true
    })
    if (ok) run('git.stashDrop', { index: s.index, hash: s.hash }, `${s.selector} borrado`)
  }

  const bring = async (file: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Traer ${file} desde ${s.selector}?`,
      detail: 'Se sobrescribe la versión de este archivo en tu disco con la del stash. Los cambios que tenga ahora se pierden.',
      confirmLabel: 'Traer archivo',
      danger: true
    })
    if (ok) run('git.stashApplyFile', { index: s.index, hash: s.hash, file }, `${file} traído desde ${s.selector}`)
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-none flex-col gap-2 border-b border-line-soft px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex-none font-mono text-[12px] text-muted">{s.selector}</span>
          {renaming ? (
            <form
              className="flex min-w-0 flex-1 items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                rename()
              }}
            >
              <input
                autoFocus
                aria-label="Nuevo mensaje del stash"
                value={newMsg}
                onChange={(e) => setNewMsg(e.target.value.replace(/\n/g, ' '))}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRenaming(false)
                }}
                className={`${field} min-w-0 flex-1`}
              />
              <Button size="sm" type="submit" disabled={busy || !newMsg.trim()}>
                Guardar
              </Button>
              <Button size="sm" onClick={() => setRenaming(false)}>
                Cancelar
              </Button>
            </form>
          ) : (
            <span className="selectable min-w-0 flex-1 truncate text-[13.5px] font-semibold" title={s.message}>
              {cleanMsg(s)}
            </span>
          )}
          {isAgent(s) && <AgentChip />}
        </div>
        {renaming && <div className="text-[11.5px] text-muted">Al renombrarlo, el stash pasa a ser stash@{'{0}'} (queda arriba de la lista).</div>}
        <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted">
          {s.branch && (
            <span>
              Rama <span className="font-mono text-ink-2">{s.branch}</span>
            </span>
          )}
          <span>· {s.files} archivo(s)</span>
          <span>· {fmtAgo(s.at)}</span>
          <span className="font-mono">· {s.hash.slice(0, 8)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={busy} title="Aplica los cambios y conserva el stash" onClick={() => apply(false)}>
            Aplicar
          </Button>
          <Button size="sm" disabled={busy} title="Aplica los cambios y borra el stash si no hubo conflictos" onClick={() => apply(true)}>
            Aplicar y borrar
          </Button>
          <Button
            size="sm"
            disabled={busy || renaming}
            onClick={() => {
              setNewMsg(cleanMsg(s) === '(sin mensaje)' ? '' : cleanMsg(s))
              setRenaming(true)
            }}
          >
            Renombrar
          </Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void drop()}>
            Borrar
          </Button>
        </div>
        <div className="text-[11.5px] text-muted">Si al aplicar hay conflictos, resuélvelos en Cambios; el stash se conserva hasta que lo borres.</div>
      </div>
      {files.length > 0 && (
        <div className="max-h-40 flex-none overflow-auto border-b border-line-soft">
          {files.map((f) => (
            <div key={f} className="group flex items-center gap-2 border-b border-line-soft px-4 py-1 last:border-b-0 hover:bg-hover">
              <FileText size={12} aria-hidden className="flex-none text-muted" />
              <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px]" title={f}>
                {f}
              </span>
              <Button size="sm" disabled={busy} title="Sobrescribe la versión del disco con la del stash" onClick={() => void bring(f)}>
                Traer este archivo
              </Button>
            </div>
          ))}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <DiffViewer
          text={text}
          loading={show.isLoading}
          error={show.isError ? errText(show.error) : null}
          title={`Cambios de ${s.selector}`}
          emptyText="Este stash no tiene cambios para mostrar"
          imageCtx={{ projectId: p.id, b: s.hash, newFilesB: `${s.hash}^3` }}
        />
      </div>
    </div>
  )
}

// ───────────────────────── vista ─────────────────────────

/** Subvista Stash: guardar cambios aparte, revisarlos y volver a aplicarlos. */
export default function GitStash(props: Props) {
  const { p, run, busy } = props
  const [selected, setSelected] = useState<string | null>(null)
  const stashes = useQuery({
    queryKey: ['git', p.id, 'stashList'],
    queryFn: () => rpc<StashEntry[]>('git.stashList', { projectId: p.id })
  })
  const list = stashes.data ?? []
  // Se selecciona por hash: los índices cambian al borrar o renombrar.
  const current = list.find((s) => s.hash === selected) ?? list[0] ?? null

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 w-[42%] min-w-[320px] flex-none flex-col border-r border-line">
        <SaveBar {...props} />
        <div className="flex flex-none items-center justify-between px-3 pt-2.5 pb-1.5">
          <span className="text-[12.5px] font-medium text-muted">Stashes{list.length ? ` (${list.length})` : ''}</span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {stashes.isLoading && <Empty>Cargando stashes…</Empty>}
          {stashes.isError && <ErrorBox>{errText(stashes.error)}</ErrorBox>}
          {stashes.isSuccess && list.length === 0 && (
            <Empty>No hay stashes. Guarda tus cambios aquí para dejarlos aparte y recuperarlos después.</Empty>
          )}
          {list.map((s) => (
            <StashRow key={s.hash + s.index} s={s} active={current?.hash === s.hash} onPick={() => setSelected(s.hash)} />
          ))}
        </div>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {current ? <Detail key={current.hash} p={p} s={current} run={run} busy={busy || stashes.isFetching} /> : <Empty>Elige un stash para ver sus cambios</Empty>}
      </div>
    </div>
  )
}
