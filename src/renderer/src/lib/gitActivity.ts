import { create } from 'zustand'
import type { BulkItem, EngineEvent, GitActivity, GitProgress } from '@shared/types'
import { rpc } from './api'

interface State {
  /** Por id; se rellena con `git.activity` del motor y con la carga inicial. */
  items: Record<number, GitActivity>
  progress: Record<number, GitProgress>
  /** Estado de cada proyecto en la última acción en lote (por projectId). */
  bulk: Record<number, BulkItem>
}

export const useGitActivity = create<State>(() => ({ items: {}, progress: {}, bulk: {} }))

const MAX = 300

function put(list: GitActivity[]): void {
  useGitActivity.setState((s) => {
    const items = { ...s.items }
    for (const a of list) items[a.id] = a
    const ids = Object.keys(items).map(Number)
    if (ids.length > MAX) for (const id of ids.sort((a, b) => a - b).slice(0, ids.length - MAX)) delete items[id]
    return { items }
  })
}

/** Carga lo que el motor ya tiene registrado (p. ej. tras recargar la ventana). */
export async function loadActivity(): Promise<void> {
  put(await rpc<GitActivity[]>('git.activity'))
}

export async function clearActivity(projectId?: number): Promise<void> {
  await rpc('git.clearActivity', projectId != null ? { projectId } : {})
  // Se vacía lo local y se recarga: el motor conserva lo de otros proyectos y lo que sigue corriendo.
  useGitActivity.setState((s) => ({
    items: Object.fromEntries(Object.entries(s.items).filter(([, a]) => a.status === 'running'))
  }))
  await loadActivity()
}

/** El motor se reinició: lo que estaba en curso murió con él y sus ids se reutilizarán. */
export function resetActivity(): void {
  useGitActivity.setState({ items: {}, progress: {}, bulk: {} })
}

/** Enruta eventos git.* del motor. */
export function handleGitEvent(ev: EngineEvent): void {
  if (ev.method === 'git.activity') {
    const a = ev.params as GitActivity
    put([a])
    if (a.status !== 'running') {
      useGitActivity.setState((s) => {
        const progress = { ...s.progress }
        delete progress[a.id]
        return { progress }
      })
    }
  } else if (ev.method === 'git.bulkItem') {
    const b = ev.params as BulkItem
    useGitActivity.setState((s) => ({ bulk: { ...s.bulk, [b.projectId]: b } }))
  } else if (ev.method === 'git.progress') {
    const p = ev.params as GitProgress
    useGitActivity.setState((s) => ({ progress: { ...s.progress, [p.id]: p } }))
  }
}

/** Errores de push/pull que se resuelven escribiendo credenciales o aceptando una host-key. */
export function isAuthError(text: string): boolean {
  return /Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|HTTP Basic: Access denied|returned error: 40[13]/i.test(
    text
  )
}

export const OP_LABEL: Record<string, string> = {
  merge: 'Merge',
  rebase: 'Rebase',
  am: 'Aplicación de parches (am)',
  'cherry-pick': 'Cherry-pick',
  revert: 'Revert',
  bisect: 'Bisect'
}
