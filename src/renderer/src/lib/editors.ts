import { useQuery } from '@tanstack/react-query'
import type { EditorInfo, Project } from '@shared/types'
import { errText, rpc } from './api'
import { queryClient } from './qc'
import { useStore } from './store'

const editorsQuery = {
  queryKey: ['editors'],
  queryFn: () => window.kerbero.listEditors(),
  staleTime: Infinity
} as const

const projectEditorQuery = (projectId: number) => ({
  queryKey: ['editor', 'project', projectId],
  queryFn: () => rpc<string | null>('projects.editor', { projectId }),
  staleTime: Infinity
})

const globalEditorQuery = {
  queryKey: ['editor', 'global'],
  queryFn: () => rpc<string | null>('app.getSetting', { key: 'editor' }).then((v) => (typeof v === 'string' ? v : null)),
  staleTime: Infinity
} as const

/** Editores externos instalados (se piden una vez y quedan en caché). */
export const useEditors = () => useQuery(editorsQuery)

/** Editor por defecto global (setting 'editor'). */
export const useGlobalEditor = () => useQuery(globalEditorQuery)

/** Editor elegido para el proyecto (null = usar el global). */
export const useProjectEditor = (projectId: number) => useQuery(projectEditorQuery(projectId))

/** El del proyecto, si no el global, si no el primero instalado (ignora los que ya no están instalados). */
export function pickEditor(installed: EditorInfo[], project: string | null | undefined, global: string | null | undefined): EditorInfo | null {
  const find = (id: string | null | undefined): EditorInfo | undefined => (id ? installed.find((e) => e.id === id) : undefined)
  return find(project) ?? find(global) ?? installed[0] ?? null
}

/** Editor con el que se abriría el proyecto (para la etiqueta del botón). */
export function useResolvedEditor(projectId: number): { editor: EditorInfo | null; installed: EditorInfo[]; projectEditor: string | null; loading: boolean } {
  const list = useEditors()
  const proj = useProjectEditor(projectId)
  const glob = useGlobalEditor()
  const installed = list.data ?? []
  return {
    editor: pickEditor(installed, proj.data, glob.data),
    installed,
    projectEditor: proj.data ?? null,
    loading: list.isPending || proj.isPending || glob.isPending
  }
}

/** Abre el proyecto (o un archivo en una línea) en el editor del proyecto, el global o el primero instalado. */
export async function openProjectIn(p: Project, opts: { file?: string; line?: number; editor?: string } = {}): Promise<void> {
  const toast = useStore.getState().toast
  try {
    let id = opts.editor
    if (!id) {
      const [installed, proj, glob] = await Promise.all([
        queryClient.fetchQuery(editorsQuery),
        queryClient.fetchQuery(projectEditorQuery(p.id)).catch(() => null),
        queryClient.fetchQuery(globalEditorQuery).catch(() => null)
      ])
      id = pickEditor(installed, proj, glob)?.id
    }
    if (!id) {
      toast('No se encontró ningún editor instalado', 'error')
      return
    }
    const err = await window.kerbero.openIn({
      editor: id,
      root: p.path,
      ...(opts.file ? { file: opts.file } : {}),
      ...(opts.line ? { line: opts.line } : {})
    })
    if (err) toast(err, 'error')
  } catch (e) {
    toast(errText(e), 'error')
  }
}

/** Fija (o quita, con null) el editor del proyecto. */
export async function setProjectEditor(projectId: number, editor: string | null): Promise<void> {
  await rpc('projects.setEditor', { projectId, editor })
  await queryClient.invalidateQueries({ queryKey: ['editor', 'project', projectId] })
}

/** Cambia el editor por defecto global. */
export async function setGlobalEditor(editor: string | null): Promise<void> {
  await rpc('app.setSetting', { key: 'editor', value: editor })
  await queryClient.invalidateQueries({ queryKey: ['editor', 'global'] })
}
