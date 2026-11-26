import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Commit, FileChange, GitStatus, Project } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { isAuthError, OP_LABEL, useGitActivity } from '../lib/gitActivity'
import { runInTerminal } from '../lib/terminals'
import { usePatchProject, useProvider } from '../lib/queries'
import { useStore } from '../lib/store'
import { ActivityPanel, RunningOps } from './GitActivity'
import { Button, SectionLabel } from './ui'

/** Último comando git del repo que terminó con error (para saber en qué paso falló). */
function lastFailed(repo: string): string | null {
  const items = Object.values(useGitActivity.getState().items)
    .filter((a) => a.repo === repo && (a.status === 'error' || a.status === 'timeout'))
    .sort((a, b) => b.id - a.id)
  return items[0]?.command ?? null
}

const KIND_LABEL: Record<FileChange['kind'], string> = {
  M: 'modificado', A: 'agregado', D: 'eliminado', R: 'renombrado', '?': 'nuevo', U: 'conflicto'
}

function DiffView({ projectId, file }: { projectId: number; file: string }) {
  const diff = useQuery({
    queryKey: ['git', projectId, 'diff', file],
    queryFn: () => rpc<string>('git.diff', { projectId, files: [file] })
  })
  const lines = (diff.data ?? '').split('\n')
  return (
    <pre className="m-0 max-h-80 overflow-auto border-b border-line-soft bg-code px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.55]">
      {diff.isLoading
        ? 'Cargando…'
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
  )
}

export default function GitTab({ project: p }: { project: Project }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const { provider, model } = useProvider()
  const [off, setOff] = useState<Record<string, boolean>>({})
  const [message, setMessage] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [showBranches, setShowBranches] = useState(false)

  const status = useQuery({
    queryKey: ['git', p.id, 'status'],
    queryFn: () => rpc<GitStatus>('git.status', { projectId: p.id }),
    enabled: p.hasGit
  })
  const log = useQuery({
    queryKey: ['git', p.id, 'log'],
    queryFn: () => rpc<Commit[]>('git.log', { projectId: p.id, limit: 30 }),
    enabled: p.hasGit
  })
  const branches = useQuery({
    queryKey: ['git', p.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: p.id }),
    enabled: p.hasGit && showBranches
  })

  const files = status.data?.files ?? []

  // El repo pudo cambiar desde fuera: si el conteo guardado no coincide, se refresca el proyecto.
  const liveCount = status.data?.files.length
  useEffect(() => {
    if (liveCount != null && liveCount !== p.dirtyCount) {
      void rpc<Project>('projects.refresh', { projectId: p.id }).then(patch).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCount, p.id])
  const selected = files.filter((f) => !off[f.path])
  // Un renombrado necesita ambas rutas para quedar completo en el commit.
  const paths = (list: FileChange[]): string[] => list.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path]))

  const run = useMutation({
    mutationFn: ({ method, params }: { method: string; params?: Record<string, unknown>; done: string }) =>
      rpc<{ project: Project; output?: string }>(method, { projectId: p.id, ...params }),
    onSuccess: (r, v) => {
      patch(r.project)
      toast(v.done)
      if (v.method === 'git.commit') {
        setMessage('')
        setOff({})
      }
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
    onSettled: () => qc.invalidateQueries({ queryKey: ['git', p.id] })
  })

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

  const generate = useMutation({
    mutationFn: () =>
      rpc<string>('ai.commitMessage', { projectId: p.id, files: paths(selected), provider: provider!.id, model }),
    onSuccess: setMessage,
    onError: (e) => toast(errText(e), 'error')
  })

  const commit = async (push: boolean): Promise<void> => {
    if (push) {
      const ok = await window.kerbero.confirm({
        message: `¿Hacer commit y push de ${selected.length} archivo(s)?`,
        detail: `Se enviará la rama ${status.data?.branch ?? ''} al remoto.`,
        confirmLabel: 'Commit y push'
      })
      if (!ok) return
    }
    run.mutate({
      method: 'git.commit',
      params: { files: paths(selected), message, push },
      done: push ? 'Commit creado y enviado' : 'Commit creado'
    })
  }

  const push = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Enviar la rama ${status.data?.branch ?? ''} al remoto?`,
      detail: status.data?.ahead ? `${status.data.ahead} commit(s) por enviar.` : undefined,
      confirmLabel: 'Push'
    })
    if (ok) run.mutate({ method: 'git.push', done: 'Push completado' })
  }

  const discard = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Descartar los cambios de ${selected.length} archivo(s)?`,
      detail: 'Se pierden las modificaciones y se eliminan los archivos nuevos seleccionados. No se puede deshacer.',
      confirmLabel: 'Descartar',
      danger: true
    })
    if (ok) run.mutate({ method: 'git.discard', params: { files: selected.map((f) => f.path) }, done: 'Cambios descartados' })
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
  const busy = run.isPending
  const op = st?.opState ?? null
  const conflicts = files.filter((f) => f.kind === 'U').length
  // El motor solo informa la edad si el lock parece huérfano (viejo y sin git vivo en el repo).
  const staleLock = st?.indexLockAge != null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-6">
      <div className="mx-auto flex max-w-[860px] flex-col gap-6">
        <div className="relative flex items-center gap-2 font-mono text-[12.5px] font-medium text-ink-2">
          <GitBranch size={14} strokeWidth={2} className="flex-none" />
          <span className="truncate">{st?.branch ?? p.branch ?? 'sin rama'}</span>
          {st?.upstream ? (
            <span className="font-normal text-muted">
              ↑{st.ahead} ↓{st.behind}
            </span>
          ) : (
            st && <span className="font-normal text-muted">sin remoto asociado</span>
          )}
          <span className="flex-1" />
          <Button size="sm" disabled={busy} onClick={() => run.mutate({ method: 'git.pull', done: 'Pull completado' })}>
            Pull
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void push()}>
            Push
          </Button>
          <Button size="sm" disabled={busy} aria-expanded={showBranches} onClick={() => setShowBranches(!showBranches)}>
            Cambiar rama
          </Button>
          {showBranches && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setShowBranches(false)} />
              <div className="absolute top-9 right-0 z-20 max-h-64 w-60 overflow-y-auto rounded-[10px] border border-field bg-card p-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]">
                {(branches.data ?? []).map((b) => (
                  <button
                    key={b}
                    type="button"
                    disabled={b === st?.branch}
                    onClick={() => {
                      setShowBranches(false)
                      run.mutate({ method: 'git.switch', params: { branch: b }, done: `Rama ${b}` })
                    }}
                    className={`block w-full truncate rounded-md border-0 px-2 py-1.5 text-left font-mono text-[12px] ${
                      b === st?.branch ? 'bg-seg font-semibold opacity-100!' : 'bg-transparent hover:bg-hover'
                    }`}
                  >
                    {b}
                  </button>
                ))}
                {branches.data?.length === 0 && <div className="px-2 py-1.5 text-[12px] text-muted">Sin ramas</div>}
              </div>
            </>
          )}
        </div>

        <RunningOps repo={p.path} />

        {op && (
          <div role="alert" className="flex flex-col gap-2.5 rounded-xl border border-warn px-3.5 py-3">
            <div className="text-[13px] font-semibold text-warn-ink">
              {OP_LABEL[op] ?? op} en curso
              {conflicts > 0 && ` · ${conflicts} archivo(s) en conflicto`}
            </div>
            <div className="text-[12.5px] leading-relaxed text-sub">
              {op === 'bisect'
                ? 'Marca los commits buenos y malos desde la terminal. Aquí puedes terminar el bisect.'
                : conflicts > 0
                  ? 'Resuelve los conflictos en tu editor y márcalos con git add (o usa la terminal); después continúa. Mientras tanto el commit normal está desactivado.'
                  : 'No quedan conflictos: puedes continuar. Mientras tanto el commit normal está desactivado.'}
            </div>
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

        {files.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div>
              <div className="mb-2 text-[12.5px] font-medium text-warn-ink">
                {files.length} archivos modificados · {selected.length} seleccionados
              </div>
              <div className="overflow-hidden rounded-xl border border-line">
                {files.map((f) => (
                  <div key={f.path}>
                    <div className="flex items-center gap-2.5 border-b border-line-soft px-[13px] py-[9px] last:border-b-0">
                      <input
                        type="checkbox"
                        aria-label={`Incluir ${f.path}`}
                        checked={!off[f.path]}
                        onChange={() => setOff({ ...off, [f.path]: !off[f.path] })}
                        className="flex-none accent-ink"
                      />
                      <span
                        title={KIND_LABEL[f.kind]}
                        className={`w-3.5 flex-none font-mono text-[12px] font-semibold ${
                          f.kind === 'A' || f.kind === '?' ? 'text-ok' : f.kind === 'D' || f.kind === 'U' ? 'text-danger' : 'text-warn-ink'
                        }`}
                      >
                        {f.kind === '?' ? 'N' : f.kind}
                      </span>
                      <button
                        type="button"
                        aria-expanded={open === f.path}
                        onClick={() => setOpen(open === f.path ? null : f.path)}
                        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-mono text-[12.5px] hover:underline"
                      >
                        {f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                      </button>
                      {f.add != null && <span className="flex-none font-mono text-[11.5px] font-medium text-ok">+{f.add}</span>}
                      {f.del != null && <span className="flex-none font-mono text-[11.5px] font-medium text-danger">−{f.del}</span>}
                    </div>
                    {open === f.path && <DiffView projectId={p.id} file={f.path} />}
                  </div>
                ))}
              </div>
            </div>
            <div>
              <SectionLabel
                right={
                  <Button
                    size="sm"
                    disabled={!provider || generate.isPending || selected.length === 0}
                    title={provider ? undefined : 'No se detectó ninguna CLI de IA (claude, codex, ollama)'}
                    onClick={() => generate.mutate()}
                  >
                    {generate.isPending ? 'Generando…' : provider ? `Generar con ${provider.name}` : 'Sin proveedor de IA'}
                  </Button>
                }
              >
                <label htmlFor="commit-msg">Mensaje de commit</label>
              </SectionLabel>
              <textarea
                id="commit-msg"
                rows={3}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="feat: describe el cambio"
                className="w-full resize-y rounded-[10px] border border-line-strong px-3 py-2.5 font-mono text-[13px] leading-normal outline-none placeholder:text-muted focus:border-focus"
              />
              <div className="mt-2.5 flex gap-2">
                <Button
                  variant="primary"
                  disabled={busy || !!op || !selected.length || !message.trim()}
                  title={op ? `Termina el ${OP_LABEL[op]?.toLowerCase() ?? op} en curso primero` : undefined}
                  onClick={() => void commit(false)}
                >
                  Commit ({selected.length})
                </Button>
                <Button
                  disabled={busy || !!op || !selected.length || !message.trim()}
                  title={op ? `Termina el ${OP_LABEL[op]?.toLowerCase() ?? op} en curso primero` : undefined}
                  onClick={() => void commit(true)}
                >
                  Commit y push
                </Button>
                <Button variant="danger" disabled={busy || !selected.length} onClick={() => void discard()}>
                  Descartar cambios
                </Button>
              </div>
            </div>
          </div>
        ) : (
          st && (
            <div className="flex items-center gap-2 rounded-xl border border-ok-line bg-ok-bg px-3.5 py-3 text-[13px] font-medium text-ok">
              <span aria-hidden className="size-[7px] rounded-full bg-ok" />
              Árbol de trabajo limpio, nada por commitear
            </div>
          )
        )}

        <div>
          <SectionLabel>Historial</SectionLabel>
          <div className="overflow-hidden rounded-xl border border-line">
            {(log.data ?? []).map((c) => (
              <div key={c.hash} className="flex items-center gap-3 border-b border-line-soft px-[13px] py-2.5 last:border-b-0">
                <span className="selectable flex-none font-mono text-[11.5px] text-muted">{c.short}</span>
                <span className="selectable min-w-0 flex-1 truncate font-mono text-[13px]" title={c.subject}>
                  {c.subject}
                </span>
                <span className="flex-none text-[12px] text-muted">{c.author}</span>
                <span className="w-20 flex-none text-right text-[12px] text-muted">{fmtAgo(c.at)}</span>
              </div>
            ))}
            {log.data?.length === 0 && <div className="px-[13px] py-2.5 text-[12.5px] text-muted">Sin commits todavía</div>}
          </div>
        </div>

        <ActivityPanel repo={p.path} projectId={p.id} />
      </div>
    </div>
  )
}

function fmtLockAge(secs: number): string {
  if (secs < 60) return `${secs} s`
  if (secs < 3600) return `${Math.floor(secs / 60)} min`
  if (secs < 172800) return `${Math.floor(secs / 3600)} h`
  return `${Math.floor(secs / 86400)} días`
}
