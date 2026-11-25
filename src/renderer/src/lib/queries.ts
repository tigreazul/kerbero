import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AgentSession, AppInfo, Group, Project, Resources, Root } from '@shared/types'
import { errText, rpc } from './api'
import { useStore } from './store'

export interface Catalog {
  projects: Project[]
  groups: Group[]
}

export const useCatalog = () =>
  useQuery({ queryKey: ['catalog'], queryFn: () => rpc<Catalog>('projects.list') })

export const useRoots = () => useQuery({ queryKey: ['roots'], queryFn: () => rpc<Root[]>('roots.list') })

export const useAppInfo = () =>
  useQuery({ queryKey: ['app.info'], queryFn: () => rpc<AppInfo>('app.info'), staleTime: 60_000 })

/** Reemplaza un proyecto en la caché del catálogo con la versión devuelta por el motor. */
export function usePatchProject(): (p: Project) => void {
  const qc = useQueryClient()
  return (p) =>
    qc.setQueryData<Catalog>(['catalog'], (old) =>
      old ? { ...old, projects: old.projects.map((x) => (x.id === p.id ? p : x)) } : old
    )
}

export function useUpdateProject() {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  return useMutation({
    mutationFn: (patch: { id: number } & Record<string, unknown>) => rpc<Project>('projects.update', patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['catalog'] }),
    onError: (e) => toast(errText(e), 'error')
  })
}

export function useScan() {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  return useMutation({
    mutationFn: () => rpc<{ scanned: number; offline: string[] }>('projects.scan'),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      if (r.offline.length) toast(`Sin acceso a: ${r.offline.join(', ')}`, 'error')
      else toast(`${r.scanned} proyectos actualizados`)
    },
    onError: (e) => toast(errText(e), 'error')
  })
}

/** Proveedor de IA elegido (o el primero disponible) y su modelo. */
export function useProvider() {
  const { data } = useAppInfo()
  const chosen = useStore((s) => s.provider)
  const ollamaModel = useStore((s) => s.ollamaModel)
  const available = (data?.providers ?? []).filter((p) => p.available)
  const provider = available.find((p) => p.id === chosen) ?? available[0] ?? null
  const model = provider?.id === 'ollama' ? (ollamaModel ?? provider.models[0] ?? null) : null
  return { provider, model, available }
}

export const useAgentSessions = () =>
  useQuery({
    queryKey: ['agent', 'sessions'],
    queryFn: () => rpc<{ sessions: AgentSession[]; running: number[] }>('agent.sessions')
  })

export const useResources = (projectId: number) =>
  useQuery({
    queryKey: ['resources', projectId],
    queryFn: () => rpc<Resources>('projects.resources', { projectId })
  })
