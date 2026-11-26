import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AgentIsolation as Iso, AgentSession, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useAgentSessions, usePatchProject } from '../lib/queries'
import { useStore } from '../lib/store'
import Modal from './Modal'
import { Button } from './ui'

const STATUS_LABEL: Record<string, string> = {
  A: 'agregado', M: 'modificado', D: 'eliminado', R: 'renombrado', C: 'copiado', T: 'cambio de tipo'
}

const statusColor = (s: string): string =>
  s === 'A' || s === 'C' ? 'text-ok' : s === 'D' ? 'text-danger' : s === 'R' ? 'text-link' : 'text-warn-ink'

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

type Action = { kind: 'merge'; squash: boolean; message?: string } | { kind: 'close'; force: boolean } | { kind: 'discard' }

interface ActionResult {
  result: { conflict?: boolean; output?: string | null } | null
  project: Project
}

/** Tarjeta de una sesión de agente aislada: rama, cambios y fusionar / squash / descartar. */
export default function AgentIsolation({ p, sessionId, running }: { p: Project; sessionId: number; running: boolean }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const set = useStore((s) => s.set)
  const sessions = useAgentSessions()
  const session: AgentSession | undefined = sessions.data?.sessions.find((s) => s.id === sessionId)
  const [conflict, setConflict] = useState<string | null | false>(false)
  const [squashMsg, setSquashMsg] = useState<string | null>(null)
  const [showFiles, setShowFiles] = useState(false)

  const iso = useQuery({
    queryKey: ['agent', 'isolation', sessionId],
    queryFn: () => rpc<Iso>('agent.isolation', { sessionId })
  })

  const act = useMutation({
    mutationFn: (a: Action) => {
      if (a.kind === 'merge') return rpc<ActionResult>('agent.isoMerge', { sessionId, squash: a.squash, message: a.message })
      if (a.kind === 'close') return rpc<ActionResult>('agent.isoClose', { sessionId, force: a.force || undefined })
      return rpc<ActionResult>('agent.isoDiscard', { sessionId })
    },
    onSuccess: (r, a) => {
      if (r.project) patch(r.project)
      if (a.kind === 'merge') {
        if (r.result?.conflict) {
          setConflict(r.result.output ?? null)
          toast('La fusión tiene conflictos: resuélvelos en la pestaña Git', 'error')
        } else {
          setConflict(false)
          toast(a.squash ? 'Cambios del agente fusionados en un commit' : 'Rama del agente fusionada')
        }
      } else if (a.kind === 'close') {
        setConflict(false)
        toast(a.force ? 'Sesión aislada cerrada sin fusionar' : 'Sesión aislada cerrada')
      } else {
        setConflict(false)
        toast('Rama del agente descartada')
      }
    },
    onError: async (e, a) => {
      const msg = errText(e)
      if (a.kind === 'close' && !a.force && /no está fusionada/.test(msg)) {
        const ok = await window.kerbero.confirm({
          message: 'La rama del agente no está fusionada',
          detail: 'Si hiciste squash y ya resolviste y commiteaste, sus cambios ya están en tu rama. Si no, se pierden de tu ' +
            `rama: se borra la rama del agente y su worktree. Queda un respaldo en refs/kerbero/backup/agente-${sessionId}-….`,
          confirmLabel: 'Cerrar sin fusionar',
          danger: true
        })
        if (ok) act.mutate({ kind: 'close', force: true })
        return
      }
      toast(msg, 'error')
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['agent'] })
      void qc.invalidateQueries({ queryKey: ['git', p.id] })
    }
  })

  // Si el merge con conflictos se abortó por fuera, el aviso local deja de valer.
  useEffect(() => {
    if (iso.data && !iso.data.merging && !iso.data.merged && conflict !== false && !act.isPending) setConflict(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iso.data?.merging])

  if (iso.isLoading) {
    return <div className="rounded-xl border border-line bg-card px-3.5 py-2.5 text-[12.5px] text-muted">Cargando la rama del agente…</div>
  }
  if (iso.error || !iso.data) {
    return (
      <div role="alert" className="rounded-xl border border-danger-line bg-danger-bg px-3.5 py-2.5 text-[12.5px] text-danger">
        No se pudo leer la rama aislada: {errText(iso.error)}
      </div>
    )
  }

  const d = iso.data
  const target = d.targetBranch ?? 'la rama actual'
  const base = d.baseBranch ?? d.baseSha.slice(0, 7)

  if (d.state !== 'active') {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-line bg-card px-3.5 py-2.5 text-[12.5px] text-sub">
        <GitBranch size={14} strokeWidth={1.8} className="flex-none text-muted" />
        <span className="font-medium text-ink">{d.state === 'merged' ? 'Rama fusionada' : 'Rama descartada'}</span>
        <span className="truncate font-mono text-[12px] text-muted">{d.branch}</span>
        {d.state === 'discarded' && (
          <span className="ml-auto truncate text-[12px] text-muted">
            respaldo en <span className="font-mono">refs/kerbero/backup/agente-{sessionId}-…</span>
          </span>
        )}
      </div>
    )
  }

  const busy = running || act.isPending
  const noChanges = d.commits === 0 && d.pending === 0
  // Conflicto de la fusión que se acaba de pedir, o un merge de ESTA rama a medias en el
  // proyecto (el motor lo sabe por MERGE_HEAD), p. ej. al volver a la sesión sin resolver.
  const inConflict = (conflict !== false || d.merging) && !d.merged
  // Tras resolver a mano: la rama ya está en HEAD pero la sesión sigue activa.
  const needsClose = inConflict || d.merged

  const merge = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Fusionar la rama del agente en ${target}?`,
      detail: `Se crea un commit de merge en ${target} con ${plural(d.commits, 'commit', 'commits')} del agente` +
        (d.pending ? ` (y sus ${d.pending} cambios sin commitear, que se commitean antes)` : '') +
        '. Después se borra la rama y su worktree.',
      confirmLabel: 'Fusionar'
    })
    if (ok) act.mutate({ kind: 'merge', squash: false })
  }

  const discard = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: '¿Descartar la rama del agente?',
      detail: `Se borra la rama ${d.branch} y su worktree; tu carpeta no cambia. Queda un respaldo en refs/kerbero/backup/agente-${sessionId}-….`,
      confirmLabel: 'Descartar rama',
      danger: true
    })
    if (ok) act.mutate({ kind: 'discard' })
  }

  return (
    <section aria-label="Rama aislada del agente" className="flex flex-col gap-2.5 rounded-xl border border-line bg-card px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
        <GitBranch size={14} strokeWidth={1.8} className="flex-none text-muted" />
        <span className="font-mono font-medium text-ink">{d.branch}</span>
        <span className="text-muted">
          desde <span className="font-mono">{base}</span>
        </span>
        <span className="flex-1" />
        <button
          type="button"
          aria-expanded={showFiles}
          disabled={!d.files.length}
          onClick={() => setShowFiles((v) => !v)}
          className="rounded-md border-0 bg-transparent px-1 text-[12px] text-sub hover:text-ink disabled:hover:text-sub"
        >
          {plural(d.commits, 'commit', 'commits')} · {plural(d.files.length, 'archivo', 'archivos')}
        </button>
        {d.pending > 0 && (
          <span className="text-[12px] text-warn-ink" title="Cambios del agente aún sin commitear en su worktree; se commitean al fusionar">
            {plural(d.pending, 'pendiente', 'pendientes')} sin commitear
          </span>
        )}
      </div>

      {showFiles && d.files.length > 0 && (
        <ul className="flex max-h-[180px] flex-col gap-0.5 overflow-y-auto rounded-lg bg-panel px-2.5 py-2">
          {d.files.map((f) => (
            <li key={f.path} className="flex min-w-0 items-center gap-2 text-[12px]">
              <span
                title={STATUS_LABEL[f.status] ?? f.status}
                className={`w-3.5 flex-none text-center font-mono font-semibold ${statusColor(f.status)}`}
              >
                {f.status}
              </span>
              <span className="truncate font-mono text-ink-2">{f.origPath ? `${f.origPath} → ${f.path}` : f.path}</span>
              {!f.binary && f.add != null && (
                <span className="ml-auto flex-none font-mono text-[11.5px] text-muted">
                  <span className="text-ok">+{f.add}</span> <span className="text-danger">−{f.del ?? 0}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {!d.exists && (
        <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
          El worktree ya no existe. Solo puedes descartar esta rama.
        </div>
      )}

      {inConflict && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
          <div>Hay conflictos: resuélvelos en la pestaña Git y continúa el merge; luego pulsa Cerrar sesión aislada.</div>
          {conflict && <pre className="max-h-[120px] overflow-auto font-mono text-[11.5px] whitespace-pre-wrap">{conflict}</pre>}
        </div>
      )}

      {running && <div className="text-[12px] text-muted">El agente está trabajando: espera a que termine o detenlo para fusionar o descartar.</div>}

      <div className="flex flex-wrap gap-1.5">
        {d.exists && !needsClose && (
          <>
            <Button size="sm" variant="primary" disabled={busy || noChanges} onClick={() => void merge()}>
              Fusionar en {target}
            </Button>
            <Button size="sm" disabled={busy || noChanges} onClick={() => setSquashMsg(`agente: ${session?.title ?? ''}`.trim())}>
              Squash en {target}
            </Button>
          </>
        )}
        {needsClose && (
          <>
            {inConflict && (
              <Button size="sm" onClick={() => set({ tab: 'git', gitView: 'cambios' })}>
                Ir a Git
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={busy} onClick={() => act.mutate({ kind: 'close', force: false })}>
              Cerrar sesión aislada
            </Button>
          </>
        )}
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void discard()}>
          Descartar rama
        </Button>
        {act.isPending && <span className="self-center text-[12px] text-muted">Trabajando…</span>}
        {d.exists && noChanges && !needsClose && <span className="self-center text-[12px] text-muted">El agente aún no hizo cambios en su rama.</span>}
      </div>

      {squashMsg != null && (
        <Modal label="Squash de la rama del agente" onClose={() => setSquashMsg(null)} width={480}>
          <div className="text-[15px] font-medium text-ink">Squash en {target}</div>
          <div className="text-[12.5px] text-sub">
            Los {plural(d.commits, 'commit', 'commits')} del agente se juntan en un solo commit en {target}. Después se borra la rama y su worktree.
          </div>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!squashMsg.trim()) return
              act.mutate({ kind: 'merge', squash: true, message: squashMsg.trim() })
              setSquashMsg(null)
            }}
          >
            <label className="flex flex-col gap-1 text-[12.5px] text-muted">
              Mensaje del commit
              <input
                autoFocus
                value={squashMsg}
                onChange={(e) => setSquashMsg(e.target.value)}
                className="rounded-lg border border-field bg-card px-2.5 py-1.5 font-mono text-[12.5px] text-ink outline-none focus:border-focus"
              />
            </label>
            <div className="flex justify-end gap-1.5">
              <Button onClick={() => setSquashMsg(null)}>Cancelar</Button>
              <Button type="submit" variant="primary" disabled={!squashMsg.trim() || busy}>
                Hacer squash
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  )
}
