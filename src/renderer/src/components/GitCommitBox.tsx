import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Split } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { CommitInfo, CommitOpts, FileChange, GitStatus, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useAgentSessions, usePatchProject, useProvider } from '../lib/queries'
import { useStore, INTENT_TTL } from '../lib/store'
import CommitComposer from './CommitComposer'
import { fmtSize } from './GitChanges'
import { GitIdentityLine } from './GitRemotes'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

const CLAUDE_TRAILER = 'Co-authored-by: Claude <noreply@anthropic.com>'
const HUGE = 50 * 1024 * 1024

/** Mensaje, opciones (amend, co-autor, hooks, firma) y commit del índice. */
export default function GitCommitBox({
  p,
  st,
  files,
  busy,
  setBusy,
  run
}: {
  p: Project
  st: GitStatus | undefined
  files: FileChange[]
  busy: boolean
  setBusy: (b: boolean) => void
  run: RunGit
}) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const { provider, model } = useProvider()
  const agent = useAgentSessions()
  const info = useQuery({ queryKey: ['git', p.id, 'commitInfo'], queryFn: () => rpc<CommitInfo>('git.commitInfo', { projectId: p.id }) })
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const [noVerify, setNoVerify] = useState(false)
  const [signoff, setSignoff] = useState(false)
  const [sign, setSign] = useState(false)
  const [showRecent, setShowRecent] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [composing, setComposing] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)

  // Co-autor «Claude» marcado de entrada si el agente pudo editar el proyecto desde el último commit.
  const agentEdited = (agent.data?.sessions ?? []).some((s) => s.projectId === p.id && s.canEdit && s.updatedAt > (p.lastCommitAt ?? 0))
  const [coauthor, setCoauthor] = useState(agentEdited)
  useEffect(() => setCoauthor(agentEdited), [agentEdited])

  const staged = files.filter((f) => f.staged)
  const pending = files.length
  const hooks = info.data?.hooks ?? []
  const firstLine = message.split('\n')[0] ?? ''
  const op = st?.opState
  // Sin nada preparado, el botón prepara todo (modo simple). Con amend nunca: un amend sin nada
  // preparado solo reescribe el mensaje.
  const all = staged.length === 0 && !amend
  const count = all ? pending : staged.length
  const canCommit = !busy && !op && (count > 0 || amend) && (message.trim().length > 0 || amend)

  // Pedidos desde la paleta de comandos: enfocar el mensaje o abrir el compositor.
  const intent = useStore((s) => s.gitIntent)
  useEffect(() => {
    if (!intent || intent.projectId !== p.id || intent.intent.kind !== 'action') return
    if (useStore.getState().gitIntent?.n !== intent.n) return // ya atendido (StrictMode)
    if (Date.now() - intent.at > INTENT_TTL) return void useStore.setState({ gitIntent: null })
    const action = intent.intent.action
    if (action !== 'commitFocus' && action !== 'compose') return
    if (!st) return // se espera al estado para decidir igual que el botón
    useStore.setState({ gitIntent: null })
    if (action === 'commitFocus') {
      // Tras cerrar la paleta, para que nada le robe el foco.
      requestAnimationFrame(() => area.current?.focus())
      return
    }
    if (pending === 0) return toast('No hay cambios sin commitear para dividir.', 'error')
    if (busy || op) return toast(op ? 'Termina primero la operación en curso.' : 'Espera a que termine la operación git en curso.', 'error')
    setComposing(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.n, p.id, !!st])

  const toggleAmend = (on: boolean): void => {
    setAmend(on)
    if (on && !message.trim() && info.data?.lastMessage) setMessage(info.data.lastMessage)
    if (!on && message === info.data?.lastMessage) setMessage('')
  }

  const commit = async (push: boolean, forceAll = false, skipHooks = false): Promise<void> => {
    const useAll = forceAll || all
    const going = useAll ? files : staged
    const heavy = going.filter((f) => f.size != null && f.size >= HUGE && !f.lfs)
    if (heavy.length) {
      const ok = await window.kerbero.confirm({
        message: `${heavy.length} archivo(s) muy grandes sin Git LFS`,
        detail: `${heavy.map((f) => `${f.path} (${fmtSize(f.size!)})`).join('\n')}\n\nGitHub rechaza archivos de más de 100 MB y los repos crecen para siempre. Considera ignorarlos o usar git lfs track.`,
        confirmLabel: 'Commitear igual',
        danger: true
      })
      if (!ok) return
    }
    if (push) {
      const ok = await window.kerbero.confirm({
        message: `¿Commit${amend ? ' (amend)' : ''} y push de ${st?.branch ?? 'la rama'}?`,
        detail: amend && st?.upstream && st.ahead === 0 ? 'El commit enmendado ya estaba publicado: el push normal será rechazado y tendrás que forzarlo.' : undefined,
        confirmLabel: 'Commit y push'
      })
      if (!ok) return
    }
    const opts: CommitOpts = {
      amend,
      all: useAll,
      noVerify: noVerify || skipHooks,
      signoff,
      sign: sign ? true : null,
      trailers: coauthor ? [CLAUDE_TRAILER] : []
    }
    setFailure(null)
    setBusy(true)
    try {
      const r = await rpc<{ project: Project; pushError: string | null }>('git.commitIndex', { projectId: p.id, message, opts, push })
      patch(r.project)
      setMessage('')
      setAmend(false)
      setNoVerify(false)
      if (r.pushError) {
        // El commit entró; solo falló el push.
        toast(`Commit creado, pero el push falló:\n${r.pushError}`, 'error', {
          label: 'Reintentar push',
          run: () => run('git.push', undefined, 'Push completado')
        })
      } else {
        toast(push ? 'Commit creado y enviado' : amend ? 'Commit enmendado' : 'Commit creado')
      }
    } catch (e) {
      // La salida completa (hooks incluidos) se muestra aquí, no en un toast que desaparece.
      setFailure(errText(e))
    } finally {
      setBusy(false)
      void qc.invalidateQueries({ queryKey: ['git', p.id] })
    }
  }

  const generate = async (): Promise<void> => {
    if (!provider) return
    setGenerating(true)
    try {
      const mode = amend ? 'amend' : staged.length ? 'staged' : 'head'
      setMessage(await rpc<string>('ai.commitMessage', { projectId: p.id, mode, provider: provider.id, model }))
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      setGenerating(false)
    }
  }

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.metaKey && e.key === 'Enter') {
      e.preventDefault()
      // ⌘⇧↩ prepara todo y commitea; ⌘↩ commitea lo preparado (o todo si no hay nada).
      const shiftOk = e.shiftKey && !busy && !op && !amend && pending > 0 && message.trim().length > 0
      if (e.shiftKey ? shiftOk : canCommit) void commit(false, e.shiftKey)
    }
  }

  const over = firstLine.length > 72 ? 'text-danger' : firstLine.length > 50 ? 'text-warn-ink' : 'text-muted'
  const check = 'flex items-center gap-1.5 text-[12px]'

  return (
    <div className="flex max-h-[60%] flex-none flex-col gap-2 overflow-y-auto border-t border-line p-2.5">
      <div className="relative flex items-center gap-1.5">
        <label htmlFor="commit-msg" className="flex-1 text-[12px] font-semibold text-muted">
          Mensaje de commit
        </label>
        <span className={`font-mono text-[11px] ${over}`} title="Largo del asunto: ideal ≤ 50, máximo 72">
          {firstLine.length}/72
        </span>
        <Button size="sm" disabled={!info.data?.recent.length} aria-expanded={showRecent} onClick={() => setShowRecent(!showRecent)}>
          Recientes
        </Button>
        {info.data?.template && (
          <Button size="sm" title="Insertar commit.template" onClick={() => setMessage(info.data!.template!)}>
            Plantilla
          </Button>
        )}
        <Button
          size="sm"
          disabled={!provider || generating || (pending === 0 && !amend)}
          title={provider ? `Generar con ${provider.name} a partir de ${amend ? 'lo enmendado' : staged.length ? 'lo preparado' : 'todos los cambios'}` : 'No se detectó ninguna CLI de IA'}
          onClick={() => void generate()}
        >
          {generating ? 'Generando…' : 'IA'}
        </Button>
        {showRecent && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setShowRecent(false)} />
            <div role="menu" className="absolute top-8 right-0 z-20 max-h-64 w-80 overflow-y-auto rounded-[10px] border border-field bg-card p-1.5 shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]">
              {(info.data?.recent ?? []).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMessage(m)
                    setShowRecent(false)
                    area.current?.focus()
                  }}
                  className="block w-full truncate rounded-md border-0 bg-transparent px-2 py-1.5 text-left font-mono text-[12px] hover:bg-hover"
                >
                  {m}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      <textarea
        ref={area}
        id="commit-msg"
        rows={3}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={onKey}
        placeholder={'feat: describe el cambio\n\n(⌘↩ commit · ⌘⇧↩ preparar todo y commit)'}
        className="w-full resize-y rounded-[10px] border border-line-strong px-3 py-2 font-mono text-[12.5px] leading-normal outline-none placeholder:text-muted focus:border-focus"
      />
      <div className="flex flex-wrap gap-x-3 gap-y-1.5">
        <label className={check} title="Reescribe el último commit con lo preparado y/o este mensaje">
          <input type="checkbox" checked={amend} disabled={!st?.hasCommits} onChange={(e) => toggleAmend(e.target.checked)} className="accent-ink" />
          Amend
        </label>
        <label className={check} title={CLAUDE_TRAILER}>
          <input type="checkbox" checked={coauthor} onChange={(e) => setCoauthor(e.target.checked)} className="accent-ink" />
          Co-autor: Claude
        </label>
        {hooks.length > 0 && (
          <label className={check} title={`Hooks activos: ${hooks.join(', ')}`}>
            <input type="checkbox" checked={noVerify} onChange={(e) => setNoVerify(e.target.checked)} className="accent-ink" />
            Sin hooks
          </label>
        )}
        <label className={check} title="Agrega Signed-off-by con tu identidad">
          <input type="checkbox" checked={signoff} onChange={(e) => setSignoff(e.target.checked)} className="accent-ink" />
          Sign-off
        </label>
        <label className={check} title="Firma el commit con GPG o SSH (-S), según tu configuración">
          <input type="checkbox" checked={sign} onChange={(e) => setSign(e.target.checked)} className="accent-ink" />
          Firmar
        </label>
      </div>
      {failure && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg border border-danger-line bg-danger-bg p-2.5">
          <div className="text-[12.5px] font-semibold text-danger">El commit falló</div>
          <pre className="selectable m-0 max-h-48 overflow-auto font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap text-danger">{failure}</pre>
          <div className="flex gap-2">
            {hooks.length > 0 && !noVerify && (
              <Button
                size="sm"
                variant="danger"
                onClick={async () => {
                  const ok = await window.kerbero.confirm({
                    message: '¿Reintentar sin hooks?',
                    detail: `Se salta ${hooks.join(', ')} (--no-verify). Lo que el hook revisa (lint, tests, formato) no se comprobará en este commit.`,
                    confirmLabel: 'Commit sin hooks',
                    danger: true
                  })
                  if (ok) void commit(false, false, true)
                }}
              >
                Reintentar sin hooks
              </Button>
            )}
            <Button size="sm" onClick={() => setFailure(null)}>
              Cerrar
            </Button>
          </div>
        </div>
      )}
      <div className="flex gap-2">
        <Button
          variant="primary"
          className="flex-1 justify-center"
          disabled={!canCommit}
          title={op ? 'Termina primero la operación en curso' : undefined}
          onClick={() => void commit(false)}
        >
          {amend ? 'Amend' : all && pending ? `Preparar todo y commit (${pending})` : `Commit (${count})`}
        </Button>
        <Button disabled={!canCommit} onClick={() => void commit(true)}>
          y push
        </Button>
      </div>
      {pending > 0 && (
        <Button
          size="sm"
          className="justify-center"
          disabled={busy || !!op}
          title={op ? 'Termina primero la operación en curso' : 'Repartir los cambios sin commitear en varios commits'}
          onClick={() => setComposing(true)}
        >
          <Split size={13} aria-hidden /> Dividir en commits…
        </Button>
      )}
      {composing && <CommitComposer p={p} run={run} busy={busy} onClose={() => setComposing(false)} />}
      <GitIdentityLine p={p} busy={busy} run={run} />
    </div>
  )
}
