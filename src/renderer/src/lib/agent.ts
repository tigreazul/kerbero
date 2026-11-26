import { create } from 'zustand'
import type { AgentTool, EngineEvent } from '@shared/types'
import type { Catalog } from './queries'
import { queryClient } from './qc'

interface Live {
  messageId: number
  text: string
  tools: AgentTool[]
}

// Turnos en curso por sesión. Vive fuera de React: cambiar de pestaña o de proyecto
// no debe perder lo que el agente va transmitiendo.
export const useAgentLive = create<{ live: Record<number, Live> }>(() => ({ live: {} }))

export function beginTurn(sessionId: number, messageId: number): void {
  useAgentLive.setState((s) => ({ live: { ...s.live, [sessionId]: { messageId, text: '', tools: [] } } }))
}

/** Una herramienta llega al invocarse y de nuevo si su resultado fue un error. */
const upsertTool = (list: AgentTool[], tool: AgentTool): AgentTool[] =>
  list.some((t) => t.id === tool.id) ? list.map((t) => (t.id === tool.id ? tool : t)) : [...list, tool]

export function handleAgentEvent(ev: EngineEvent): void {
  const { sessionId, messageId } = ev.params as { sessionId: number; messageId: number }
  if (ev.method === 'agent.done') {
    // ['agent'] cubre también ['agent', 'isolation', sessionId]: el turno pudo commitear en la rama aislada.
    void queryClient.invalidateQueries({ queryKey: ['agent'] }).then(() =>
      useAgentLive.setState((s) => {
        const { [sessionId]: _gone, ...rest } = s.live
        return { live: rest }
      })
    )
    const project = ev.params.project
    if (project) {
      queryClient.setQueryData<Catalog>(['catalog'], (old) =>
        old ? { ...old, projects: old.projects.map((x) => (x.id === project.id ? project : x)) } : old
      )
      void queryClient.invalidateQueries({ queryKey: ['git', project.id] })
    }
    return
  }
  useAgentLive.setState((s) => {
    const cur = s.live[sessionId] ?? { messageId, text: '', tools: [] }
    const next =
      ev.method === 'agent.delta'
        ? { ...cur, text: cur.text + ev.params.text }
        : { ...cur, tools: upsertTool(cur.tools, ev.params.tool as AgentTool) }
    return { live: { ...s.live, [sessionId]: next } }
  })
}
