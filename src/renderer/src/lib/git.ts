import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { GitPrefs, Project } from '@shared/types'
import { errText, rpc } from './api'
import { usePatchProject } from './queries'
import { useStore } from './store'

export const PULL_LABEL: Record<GitPrefs['pullMode'], string> = {
  'ff-only': 'Solo avanzar (fast-forward)',
  merge: 'Merge si hace falta',
  rebase: 'Rebase sobre el remoto'
}

export const useGitPrefs = () => useQuery({ queryKey: ['git.prefs'], queryFn: () => rpc<GitPrefs>('git.prefs') })

export function useSetGitPrefs() {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  return useMutation({
    mutationFn: (p: GitPrefs) => rpc<GitPrefs>('git.setPrefs', p),
    onSuccess: (p) => qc.setQueryData(['git.prefs'], p),
    onError: (e) => toast(errText(e), 'error')
  })
}

/** Aplica al catálogo la lista de proyectos que el motor dice que cambiaron. */
export function usePatchProjects(): (list: Project[]) => void {
  const patch = usePatchProject()
  return (list) => list.forEach(patch)
}

/** Notificación nativa de macOS (si el usuario las permite en Ajustes). */
export function notify(title: string, body: string): void {
  try {
    new Notification(title, { body, silent: true })
  } catch {
    /* sin permiso o no disponible */
  }
}

/** Estado remoto corto: "↑2 ↓1", "al día", "sin upstream". */
export function remoteText(p: Project): string {
  if (!p.hasGit) return ''
  if (!p.upstream) return 'sin upstream'
  if (!p.ahead && !p.behind) return 'al día'
  return [p.ahead ? `↑${p.ahead}` : '', p.behind ? `↓${p.behind}` : ''].filter(Boolean).join(' ')
}
