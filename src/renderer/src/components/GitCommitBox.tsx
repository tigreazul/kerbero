import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, Check, FileText, GitCommitHorizontal, History, Sparkles, Split, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CommitInfo, CommitOpts, FileChange, GitIdentity, GitStatus, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useGitPrefs } from '../lib/git'
import { useCatalog, usePatchProject, useProvider } from '../lib/queries'
import { useStore, INTENT_TTL } from '../lib/store'
import CommitComposer from './CommitComposer'
import { fmtSize } from './GitChanges'
import type { RunGit } from './GitToolbar'
import { Button, IconButton, Toggle } from './ui'
import { inherited } from '../lib/groups'

const HUGE = 50 * 1024 * 1024

/** Commit: un único botón bajo la lista de archivos que abre, a la derecha, el panel con el
 *  mensaje (y su generación con IA), las opciones, la identidad del proyecto y commit / commit y push.
 *  El borrador vive aquí, así que sobrevive a cerrar y abrir el panel. Los commits nunca llevan
 *  co-autoría de una IA (el motor además la quita de cualquier mensaje). */
export default function GitCommitBox({
  p,
  st,
  files,
  busy,
  setBusy,
  run,
  panelHost
}: {
  p: Project
  st: GitStatus | undefined
  files: FileChange[]
  busy: boolean
  setBusy: (b: boolean) => void
  run: RunGit
  /** Contenedor a la derecha de la vista Cambios donde se monta el panel. */
  panelHost: HTMLElement | null
}) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const { provider, model } = useProvider()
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

  const [open, setOpen] = useState(false)
  const openPanel = (): void => {
    setOpen(true)
    requestAnimationFrame(() => area.current?.focus())
  }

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
      requestAnimationFrame(openPanel)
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
      trailers: []
    }
    setFailure(null)
    setBusy(true)
    try {
      const r = await rpc<{ project: Project; pushError: string | null }>('git.commitIndex', { projectId: p.id, message, opts, push })
      patch(r.project)
      setMessage('')
      setAmend(false)
      setNoVerify(false)
      setOpen(false)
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

  // ⌘↩ fuera del mensaje abre el panel (dentro, commitea).
  useEffect(() => {
    const onWin = (e: KeyboardEvent): void => {
      if (!e.metaKey || e.key !== 'Enter' || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t?.id === 'commit-msg' || t?.tagName === 'TEXTAREA' || t?.tagName === 'INPUT') return
      if (pending === 0 && !st?.hasCommits) return
      e.preventDefault()
      openPanel()
    }
    window.addEventListener('keydown', onWin)
    return () => window.removeEventListener('keydown', onWin)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, st?.hasCommits])

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      return
    }
    if (e.metaKey && e.key === 'Enter') {
      e.preventDefault()
      // ⌘⇧↩ prepara todo y commitea; ⌘↩ commitea lo preparado (o todo si no hay nada).
      const shiftOk = e.shiftKey && !busy && !op && !amend && pending > 0 && message.trim().length > 0
      if (e.shiftKey ? shiftOk : canCommit) void commit(false, e.shiftKey)
    }
  }

  const over = firstLine.length > 72 ? 'text-danger' : firstLine.length > 50 ? 'text-warn-ink' : 'text-muted'
  const what = amend
    ? staged.length
      ? `Enmienda el último commit con ${staged.length} archivo(s) preparado(s)`
      : 'Reescribe el mensaje del último commit'
    : all
      ? `Incluye los ${pending} archivo(s) con cambios (no hay nada preparado)`
      : `Incluye ${staged.length} archivo(s) preparado(s)${pending > staged.length ? ` · ${pending - staged.length} quedan fuera` : ''}`

  const panel = (
    <aside
      aria-label="Commit"
      onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
      className="flex h-full w-[380px] flex-col border-l border-line bg-sidebar"
    >
      <div className="flex flex-none items-center gap-2 border-b border-line px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">{amend ? 'Enmendar commit' : 'Nuevo commit'}</div>
          <div className="text-[11.5px] leading-snug text-muted">
            en <span className="font-mono">{st?.branch ?? 'HEAD'}</span>
            <span className="block">{what}</span>
          </div>
        </div>
        <IconButton tone="ghost" label="Cerrar (Esc)" onClick={() => setOpen(false)}>
          <X size={15} />
        </IconButton>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
        {op && (
          <div className="rounded-lg border border-warn bg-warn/5 px-3 py-2 text-[12px] text-warn-ink">
            Hay una operación en curso: termínala o abórtala antes de commitear.
          </div>
        )}

        <section className="flex flex-col gap-1.5">
          <div className="relative flex items-center gap-1">
            <label htmlFor="commit-msg" className="flex-1 text-[11.5px] font-semibold tracking-wide text-muted uppercase">
              Mensaje
            </label>
            <IconButton tone="ghost" disabled={!info.data?.recent.length} aria-expanded={showRecent} label="Mensajes recientes" onClick={() => setShowRecent(!showRecent)}>
              <History size={14} />
            </IconButton>
            {info.data?.template && (
              <IconButton tone="ghost" label="Insertar commit.template" onClick={() => setMessage(info.data!.template!)}>
                <FileText size={14} />
              </IconButton>
            )}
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
          <div className="relative">
            <textarea
              ref={area}
              id="commit-msg"
              rows={7}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={onKey}
              placeholder={'feat: describe el cambio\n\nCuerpo opcional: el porqué del cambio.'}
              className="block w-full resize-y rounded-[10px] border border-line-strong bg-card px-3 py-2 pb-5 font-mono text-[12.5px] leading-normal outline-none placeholder:text-muted focus:border-focus"
            />
            <span className={`pointer-events-none absolute right-2.5 bottom-1.5 font-mono text-[10.5px] ${over}`} title="Largo del asunto: ideal ≤ 50, máximo 72">
              {firstLine.length}/72
            </span>
          </div>
          <Button
            className="justify-center"
            disabled={!provider || generating || (pending === 0 && !amend)}
            title={provider ? `Generar con ${provider.name} a partir de ${amend ? 'lo enmendado' : staged.length ? 'lo preparado' : 'todos los cambios'}` : 'No se detectó ninguna CLI de IA'}
            onClick={() => void generate()}
          >
            <Sparkles size={14} aria-hidden className={generating ? 'animate-pulse' : ''} />
            {generating ? 'Generando mensaje…' : provider ? `Generar mensaje con ${provider.name}` : 'Generar mensaje con IA'}
          </Button>
        </section>

        <section className="flex flex-col gap-1.5">
          <div className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">Opciones</div>
          <div className="flex flex-wrap gap-1.5">
            <Toggle on={amend} disabled={!st?.hasCommits} onChange={toggleAmend} title="Reescribe el último commit con lo preparado y/o este mensaje">
              Amend
            </Toggle>
            <Toggle on={signoff} onChange={setSignoff} title="Agrega Signed-off-by con tu identidad">
              Sign-off
            </Toggle>
            <Toggle on={sign} onChange={setSign} title="Firma el commit con GPG o SSH (-S), según tu configuración">
              Firmar
            </Toggle>
            {hooks.length > 0 && (
              <Toggle on={noVerify} onChange={setNoVerify} title={`Hooks activos: ${hooks.join(', ')}`}>
                Sin hooks
              </Toggle>
            )}
          </div>
          {pending > 0 && (
            <button
              type="button"
              disabled={busy || !!op}
              onClick={() => setComposing(true)}
              className="flex items-center gap-1.5 self-start border-0 bg-transparent p-0 text-[12px] text-link hover:underline disabled:opacity-50"
            >
              <Split size={13} aria-hidden /> Dividir los cambios en varios commits…
            </button>
          )}
        </section>

        <CommitIdentity p={p} busy={busy} run={run} />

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
      </div>

      <div className="flex flex-none flex-col gap-2 border-t border-line p-3.5">
        <Button variant="primary" className="justify-center py-2" disabled={!canCommit} title="⌘↩" onClick={() => void commit(false)}>
          <Check size={14} aria-hidden />
          {amend ? 'Enmendar commit' : all && pending ? `Preparar todo y commit (${pending})` : `Commit (${count})`}
          <span className="ml-1 text-[11px] opacity-60">⌘↩</span>
        </Button>
        <Button className="justify-center" disabled={!canCommit} onClick={() => void commit(true)}>
          <ArrowUp size={14} aria-hidden /> {amend ? 'Enmendar y push' : 'Commit y push'}
        </Button>
      </div>
    </aside>
  )

  const label = amend
    ? 'Enmendar commit…'
    : all
      ? pending
        ? `Preparar todo y commit (${pending})…`
        : 'Commit…'
      : `Commit (${staged.length})…`

  return (
    <div className="flex flex-none flex-col gap-1.5 border-t border-line bg-sidebar p-2.5">
      {message.trim() && !open && (
        <button type="button" onClick={openPanel} className="truncate border-0 bg-transparent p-0 text-left font-mono text-[11.5px] text-muted hover:text-ink" title="Borrador del mensaje">
          ✎ {firstLine}
        </button>
      )}
      <Button
        variant="primary"
        className="justify-center py-2"
        aria-expanded={open}
        disabled={busy || (pending === 0 && !amend && !st?.hasCommits)}
        title={op ? 'Hay una operación en curso' : 'Abrir el panel de commit (⌘↩)'}
        onClick={() => (open ? area.current?.focus() : openPanel())}
      >
        <GitCommitHorizontal size={15} aria-hidden /> {label}
      </Button>
      {open && panelHost && createPortal(panel, panelHost)}
      {composing && <CommitComposer p={p} run={run} busy={busy} onClose={() => setComposing(false)} />}
    </div>
  )
}

/** Autor de los commits de este proyecto (se guarda en su .git/config, no en el global). */
function CommitIdentity({ p, busy, run }: { p: Project; busy: boolean; run: RunGit }) {
  const id = useQuery({ queryKey: ['git', p.id, 'identity'], queryFn: () => rpc<GitIdentity>('git.identity', { projectId: p.id }) })
  const prefs = useGitPrefs()
  const catalog = useCatalog()
  const { value: expected, owner } = inherited(catalog.data?.groups ?? [], prefs.data?.identities, p.groupName)
  const cur = id.data
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  useEffect(() => {
    setName(cur?.name ?? '')
    setEmail(cur?.email ?? '')
  }, [cur?.name, cur?.email])
  const dirty = !!cur && (name.trim() !== (cur.name ?? '') || email.trim() !== (cur.email ?? ''))
  const valid = !!name.trim() && email.includes('@')
  const mismatch = !!expected && !!cur && cur.email?.toLowerCase() !== expected.email.toLowerCase()
  const field = 'w-full rounded-lg border border-line-strong bg-card px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-muted focus:border-focus'
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[11.5px] font-semibold tracking-wide text-muted uppercase">Autor</span>
        {cur?.scope && (
          <span className={`rounded-full px-2 text-[10.5px] leading-[18px] ${cur.scope === 'local' ? 'bg-ok-bg text-ok' : 'bg-seg text-muted'}`}>
            {cur.scope === 'local' ? 'de este proyecto' : `heredado (${cur.scope})`}
          </span>
        )}
      </div>
      <input aria-label="Nombre del autor" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre" className={field} />
      <input aria-label="Email del autor" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@ejemplo.com" className={`${field} font-mono`} />
      {mismatch && !dirty && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warn px-2.5 py-1.5 text-[12px] text-warn-ink">
          <span className="min-w-0 flex-1">El grupo {owner} usa {expected.email}.</span>
          <Button size="sm" disabled={busy} onClick={() => run('git.setIdentity', expected, `Autor: ${expected.email}`)}>
            Usar
          </Button>
        </div>
      )}
      {(dirty || cur?.scope !== 'local') && (
        <Button
          size="sm"
          className="self-start"
          disabled={busy || !valid}
          title="Se guarda en la configuración local del repositorio (git config user.name / user.email)"
          onClick={() => run('git.setIdentity', { name: name.trim(), email: email.trim() }, 'Autor guardado para este proyecto')}
        >
          Guardar para este proyecto
        </Button>
      )}
    </section>
  )
}
