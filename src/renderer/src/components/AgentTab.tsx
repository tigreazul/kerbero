import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, Folder, GitBranch, Monitor, PanelRightOpen, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { AgentMessage, AgentTool, Project } from '@shared/types'
import { beginTurn, useAgentLive } from '../lib/agent'
import { errText, rpc } from '../lib/api'
import { useAgentSessions, useAppInfo, useResources } from '../lib/queries'
import { useStore } from '../lib/store'
import AgentIsolation from './AgentIsolation'
import ResourcePanel from './ResourcePanel'
import { Button, Segmented } from './ui'

const QUICK = [
  ['Explicar el proyecto', 'Explícame qué hace este proyecto y cómo está organizado.'],
  ['Revisar cambios sin commitear', 'Revisa los cambios sin commitear y dime si ves algún problema.'],
  ['Proponer mensaje de commit', 'Propón un mensaje de commit para los cambios actuales.'],
  ['Rehacer el README', 'Rehaz el README con descripción, requisitos y cómo levantar el proyecto.']
]

const MODELS = [
  ['', 'Modelo predeterminado'],
  ['haiku', 'Haiku'],
  ['sonnet', 'Sonnet'],
  ['opus', 'Opus']
]

const TOOL_VERB: Record<string, string> = { Read: 'Leyó', Grep: 'Buscó', Glob: 'Listó', Edit: 'Editó', Write: 'Escribió', Skill: 'Skill' }

/** mcp__servidor__herramienta → "servidor · herramienta" */
const toolLabel = (name: string): string => {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  return m ? `${m[1]} · ${m[2]}` : (TOOL_VERB[name] ?? name)
}

/** Texto del agente: sin HTML; solo separa los bloques de código cercados. */
function AgentText({ text }: { text: string }) {
  const parts = text.split(/```[^\n]*\n?/)
  return (
    <div className="selectable text-[14px] leading-[1.6] text-ink">
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-2 overflow-x-auto rounded-[10px] bg-panel px-3 py-2.5 font-mono text-[12.5px] leading-[1.55]">
            {part.replace(/\n$/, '')}
          </pre>
        ) : (
          part.trim() && (
            <div key={i} className="whitespace-pre-wrap">
              {part.trim()}
            </div>
          )
        )
      )}
    </div>
  )
}

function Tools({ tools }: { tools: AgentTool[] }) {
  if (!tools.length) return null
  return (
    <div className="mb-2 flex flex-col gap-1">
      {tools.map((t, i) => (
        <div key={i} className="flex items-center gap-1.5 font-mono text-[12px] text-muted">
          <span className={`flex-none rounded-[5px] px-1.5 py-px ${t.failed ? 'bg-danger-bg text-danger' : 'bg-seg text-sub'}`}>
            {t.failed ? `No pudo: ${toolLabel(t.name)}` : toolLabel(t.name)}
          </span>
          <span className={`truncate ${t.failed ? 'line-through' : ''}`}>{t.detail}</span>
        </div>
      ))}
    </div>
  )
}

export default function AgentTab({ project: p }: { project: Project }) {
  const qc = useQueryClient()
  const { agentSession, agentModel, agentGitContext, panelCollapsed, set, toast } = useStore()
  const input = useRef<HTMLTextAreaElement>(null)
  const { data: info } = useAppInfo()
  const sessions = useAgentSessions()
  const resources = useResources(p.id)
  const mcpOn = (resources.data?.mcp ?? []).filter((m) => m.enabled).length
  const [prompt, setPrompt] = useState('')
  const [canEdit, setCanEdit] = useState(false)
  /** Solo al crear sesión: trabajar en una rama kerbero/… con su propio worktree. */
  const [isolated, setIsolated] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)

  const known = (sessions.data?.sessions ?? []).filter((s) => s.projectId === p.id)
  const wanted = agentSession[p.id] ?? null
  // Una sesión borrada o de otra base de datos no debe quedar seleccionada.
  const sessionId = wanted != null && (sessions.isLoading || known.some((s) => s.id === wanted)) ? wanted : null
  const session = known.find((s) => s.id === sessionId)
  const live = useAgentLive((s) => (sessionId != null ? s.live[sessionId] : undefined))
  const running = !!live || (sessionId != null && (sessions.data?.running ?? []).includes(sessionId))
  const claude = info?.providers.find((x) => x.id === 'claude')
  const setSession = (id: number | null): void => set({ agentSession: { ...agentSession, [p.id]: id } })
  const gitContext = p.hasGit && !!agentGitContext[p.id]
  const creatingIsolated = sessionId == null && p.hasGit && isolated
  const isoState = session?.isoState ?? null
  // Una sesión aislada fusionada o descartada ya no tiene dónde trabajar.
  const isoEnded = isoState === 'merged' || isoState === 'discarded'

  const messages = useQuery({
    queryKey: ['agent', 'messages', sessionId],
    queryFn: () => rpc<AgentMessage[]>('agent.messages', { sessionId }),
    enabled: sessionId != null
  })

  useEffect(() => {
    if (session) setCanEdit(session.canEdit)
    else if (sessionId == null) {
      setCanEdit(false)
      setIsolated(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, session?.canEdit])

  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.data, live?.text, live?.tools.length])

  const send = useMutation({
    mutationFn: (text: string) =>
      rpc<{ sessionId: number; messageId: number }>('agent.send', {
        projectId: p.id,
        sessionId,
        text,
        canEdit: canEdit || creatingIsolated,
        model: agentModel || undefined,
        gitContext,
        ...(creatingIsolated ? { isolated: true } : {})
      }),
    onSuccess: (r) => {
      beginTurn(r.sessionId, r.messageId)
      setPrompt('')
      setSession(r.sessionId)
      void qc.invalidateQueries({ queryKey: ['agent'] })
    },
    onError: (e) => toast(errText(e), 'error')
  })

  // La caja crece con el texto hasta un tope; después hace scroll.
  useEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`
  }, [prompt])

  const submit = (): void => {
    if (prompt.trim() && !running && !send.isPending && !isoEnded) send.mutate(prompt)
  }

  const changeMode = async (edit: boolean): Promise<void> => {
    if (edit) {
      const ok = await window.kerbero.confirm({
        message: '¿Permitir que el agente modifique archivos?',
        detail: `Podrá crear y editar archivos dentro de ${p.path} sin pedir confirmación en cada cambio. No puede ejecutar comandos ni usar servidores MCP.`,
        confirmLabel: 'Permitir edición'
      })
      if (!ok) return
    }
    setCanEdit(edit)
  }

  const remove = async (): Promise<void> => {
    if (sessionId == null) return
    const ok = await window.kerbero.confirm({
      message: '¿Eliminar esta sesión?',
      detail:
        isoState === 'active'
          ? `Se borra la conversación guardada en Kerbero y se descarta su rama aislada${session?.branch ? ` ${session.branch}` : ''} con su worktree (queda un respaldo en refs/kerbero/backup/agente-${sessionId}-…). Tu carpeta no cambia.`
          : 'Se borra la conversación guardada en Kerbero. Los archivos del proyecto no cambian.',
      confirmLabel: 'Eliminar',
      danger: true
    })
    if (!ok) return
    const ok2 = await rpc('agent.deleteSession', { sessionId }).then(
      () => true,
      (e) => {
        toast(errText(e), 'error')
        return false
      }
    )
    if (!ok2) return
    setSession(null)
    void qc.invalidateQueries({ queryKey: ['agent'] })
    if (isoState === 'active') void qc.invalidateQueries({ queryKey: ['git', p.id] })
  }

  const list = messages.data ?? []
  const status = p.hasGit
    ? `${p.branch ?? 'sin rama'} · ${p.dirtyCount ? `${p.dirtyCount} archivos sin commitear` : 'sin cambios pendientes'}`
    : 'carpeta sin repositorio git'

  return (
    <div className="relative flex min-h-0 flex-1">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {sessionId == null ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3.5 p-6 text-center">
          <div className="text-[27px] font-medium tracking-tight text-balance">¿Qué hacemos en {p.name}?</div>
          <div className={`font-mono text-[12.5px] ${p.dirtyCount ? 'text-warn-ink' : 'text-muted'}`}>{status}</div>
          <div className="mt-2 flex max-w-[620px] flex-wrap justify-center gap-2">
            {QUICK.map(([label, text]) => (
              <button
                key={label}
                type="button"
                onClick={() => setPrompt(text)}
                className="rounded-full border border-field bg-card px-3 py-[7px] text-[12.5px] text-ink-2 hover:bg-hover"
              >
                {label}
              </button>
            ))}
          </div>
          {p.hasGit && (
            <div className="mt-3 flex flex-col items-center gap-1.5">
              <span id="agent-where" className="text-[12.5px] font-medium text-muted">
                Dónde trabaja
              </span>
              <div role="group" aria-labelledby="agent-where">
                <Segmented
                  value={isolated ? 'aislada' : 'proyecto'}
                  onChange={(v) => setIsolated(v === 'aislada')}
                  options={[
                    { value: 'proyecto', label: 'En el proyecto' },
                    { value: 'aislada', label: 'En rama aislada' }
                  ]}
                />
              </div>
              {isolated && (
                <div className="max-w-md text-[12px] text-sub">
                  El agente trabaja en una rama <span className="font-mono">kerbero/…</span> con su propia copia del repo; tu carpeta no cambia hasta que fusiones.
                </div>
              )}
            </div>
          )}
          {claude && !claude.available && (
            <div className="mt-2 max-w-md text-[12.5px] text-danger">
              No se encontró la CLI <span className="font-mono">claude</span>. Instálala para usar el agente.
            </div>
          )}
        </div>
      ) : (
        <div ref={scroller} className={`min-h-0 flex-1 overflow-y-auto py-[22px] pl-6 ${panelCollapsed ? 'pr-14' : 'pr-6'}`}>
          <div className="mx-auto flex max-w-[860px] flex-col gap-5">
            <div className="flex items-center justify-end gap-1.5">
              {isoState && session?.branch && (
                <span
                  className="mr-auto inline-flex min-w-0 items-center gap-1.5 rounded-full bg-seg px-2.5 py-[3px] text-[12px] text-sub"
                  title="Sesión aislada: el agente trabaja en su propia rama y worktree"
                >
                  <GitBranch size={13} strokeWidth={1.8} className="flex-none" />
                  <span className="truncate font-mono text-ink-2">{session.branch}</span>
                  <span className={isoState === 'active' ? 'text-ok' : 'text-muted'}>
                    · {isoState === 'active' ? 'activa' : isoState === 'merged' ? 'fusionada' : 'descartada'}
                  </span>
                </span>
              )}
              <Button size="sm" variant="danger" disabled={running} title={running ? 'Detén el agente para eliminar la sesión' : undefined} onClick={() => void remove()}>
                Eliminar
              </Button>
              <Button size="sm" onClick={() => setSession(null)}>
                Nueva sesión
              </Button>
            </div>
            {isoState && <AgentIsolation key={sessionId} p={p} sessionId={sessionId} running={running} />}
            {list.map((m) => {
              if (m.role === 'user') {
                return (
                  <div key={m.id} className="selectable max-w-[80%] self-end rounded-2xl bg-seg px-[15px] py-2.5 text-[14px] leading-normal whitespace-pre-wrap">
                    {m.content}
                  </div>
                )
              }
              const streaming = live?.messageId === m.id
              const text = streaming ? live.text : m.content
              const tools = streaming ? live.tools : m.tools
              return (
                <div key={m.id}>
                  <div className="mb-1.5 text-[12.5px] font-medium text-muted">Claude</div>
                  <Tools tools={tools} />
                  {text && <AgentText text={text} />}
                  {(streaming || m.status === 'running') && (
                    <div className="mt-1.5 animate-pulse text-[12.5px] text-muted">{text ? 'Escribiendo…' : 'Pensando…'}</div>
                  )}
                  {!streaming && m.status === 'stopped' && <div className="mt-1.5 text-[12.5px] text-muted">Respuesta detenida.</div>}
                  {!streaming && m.status === 'error' && (
                    <div className="selectable mt-1.5 rounded-[10px] border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap text-danger">
                      {m.error ?? 'El agente terminó con error.'}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="flex-none px-6 pb-5">
        <div className="mx-auto max-w-[860px] rounded-2xl bg-panel">
          <div className="flex items-center gap-4 px-4 py-[9px] text-[12.5px] font-medium text-ink-2">
            <span className="inline-flex items-center gap-1.5">
              <Monitor size={14} strokeWidth={1.8} />
              Esta computadora
            </span>
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Folder size={14} strokeWidth={1.8} className="flex-none" />
              <span className="truncate">{p.name}</span>
            </span>
            <span className="truncate font-mono text-[12px] font-normal text-muted">
              {p.hasGit ? (p.branch ?? 'sin rama') : 'sin git'}
            </span>
          </div>
          <div
            onClick={(e) => e.target === e.currentTarget && input.current?.focus()}
            className="cursor-text rounded-2xl border border-field bg-card px-4 pt-3.5 pb-3 shadow-[0_6px_22px_-14px_rgba(20,24,30,.3)] transition-colors focus-within:border-focus"
          >
            <textarea
              ref={input}
              aria-label="Instrucción para el agente"
              rows={3}
              disabled={isoEnded}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  submit()
                }
              }}
              placeholder={isoEnded ? 'Esta sesión aislada terminó: empieza una nueva' : 'Pide lo que quieras sobre este proyecto'}
              className="block min-h-[66px] w-full resize-none border-0 bg-transparent p-0 text-[14.5px] leading-[1.55] outline-none placeholder:text-muted"
            />
            <div className="mt-2.5 flex cursor-default items-center gap-2">
              {creatingIsolated || (isoState != null && !isoEnded) ? (
                <span
                  className="inline-flex items-center gap-1.5 rounded-[9px] bg-seg px-3 py-[6px] text-[12.5px] font-medium text-ink"
                  title="En su rama aislada el agente siempre puede editar: tu carpeta no cambia hasta que fusiones"
                >
                  Puede editar
                  <span className="font-normal text-muted">· en su rama</span>
                </span>
              ) : (
                <Segmented
                  value={canEdit ? 'editar' : 'leer'}
                  onChange={(v) => void changeMode(v === 'editar')}
                  options={[
                    { value: 'leer', label: 'Solo lectura' },
                    { value: 'editar', label: 'Puede editar' }
                  ]}
                />
              )}
              {p.hasGit && (
                <button
                  type="button"
                  aria-pressed={gitContext}
                  title="Adjunta rama, estado, últimos commits y diff sin commitear (truncado) a cada mensaje"
                  onClick={() => set({ agentGitContext: { ...agentGitContext, [p.id]: !gitContext } })}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-[4px] text-[12px] font-medium ${
                    gitContext ? 'border-transparent bg-ok-bg text-ok' : 'border-line bg-transparent text-sub hover:bg-hover'
                  }`}
                >
                  <GitBranch size={12} strokeWidth={2} />
                  Contexto git
                </button>
              )}
              {mcpOn > 0 && (
                <span className="font-mono text-[11.5px] font-medium text-warn-ink" title="Servidores MCP activos: el agente los usa sin pedir confirmación">
                  MCP · {mcpOn}
                </span>
              )}
              <span className="flex-1" />
              <select
                aria-label="Modelo"
                value={agentModel}
                onChange={(e) => set({ agentModel: e.target.value })}
                className="rounded-lg border-0 bg-transparent py-1 pr-1 pl-2 text-[12px] text-sub outline-none"
              >
                {MODELS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
              {running ? (
                <button
                  type="button"
                  aria-label="Detener"
                  title="Detener"
                  onClick={() => void rpc('agent.stop', { sessionId })}
                  className="flex size-[30px] flex-none items-center justify-center rounded-full border-0 bg-primary text-primary-ink hover:bg-primary-hover"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Enviar"
                  title="Enviar"
                  disabled={!prompt.trim() || send.isPending || claude?.available === false || isoEnded}
                  onClick={submit}
                  className="flex size-[30px] flex-none items-center justify-center rounded-full border-0 bg-primary text-primary-ink hover:bg-primary-hover"
                >
                  <ArrowUp size={15} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
    <button
      type="button"
      aria-label="Mostrar panel de MCP y skills"
      title="MCP y skills"
      tabIndex={panelCollapsed ? 0 : -1}
      onClick={() => set({ panelCollapsed: false })}
      className={`absolute top-3 right-3.5 z-10 flex h-7 items-center gap-1.5 rounded-[7px] border border-line bg-card px-2 text-sub transition-opacity duration-200 hover:bg-hover ${
        panelCollapsed ? 'opacity-100 delay-150' : 'pointer-events-none opacity-0'
      }`}
    >
      <PanelRightOpen size={15} strokeWidth={1.8} />
      {mcpOn > 0 && <span className="font-mono text-[11px] font-medium text-warn-ink">{mcpOn}</span>}
    </button>
    {/* El panel conserva su ancho y se desliza: el contenedor anima el ancho y recorta. */}
    <div
      inert={panelCollapsed}
      className={`flex flex-none justify-end overflow-hidden transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none ${
        panelCollapsed ? 'w-0 opacity-0' : 'w-[282px] opacity-100'
      }`}
    >
      <ResourcePanel project={p} />
    </div>
    </div>
  )
}
