import { Check, ChevronDown, Folder } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Project } from '@shared/types'
import { errText } from '../lib/api'
import { openProjectIn, setProjectEditor, useResolvedEditor } from '../lib/editors'
import { type Tab, useStore } from '../lib/store'
import AgentTab from './AgentTab'
import GitTab from './GitTab'
import InfoTab from './InfoTab'
import TerminalTab from './TerminalTab'
import { Button, Segmented } from './ui'

export default function ProjectView({ project }: { project: Project }) {
  const { tab, set } = useStore()
  const tabs: { value: Tab; label: string }[] = [
    { value: 'agente', label: 'Agente' },
    { value: 'terminal', label: 'Terminal' },
    { value: 'git', label: project.dirtyCount ? `Git · ${project.dirtyCount}` : 'Git' },
    { value: 'info', label: 'Info' }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center gap-3.5 border-b border-line-soft pr-4 pl-[22px]">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Folder size={16} strokeWidth={1.8} className="flex-none text-sub" />
          <span className="truncate text-[14px] font-semibold">{project.name}</span>
          <span className="flex-none text-[12.5px] text-muted">
            {project.groupName ? `${project.groupName} · ` : ''}
            {project.tech}
          </span>
        </div>
        <Segmented value={tab} options={tabs} onChange={(t) => set({ tab: t })} className="flex-none" />
        <div className="flex flex-1 items-center justify-end gap-2">
          <Button size="sm" disabled={project.missing} onClick={() => void window.kerbero.reveal(project.path)}>
            Finder
          </Button>
          <EditorButton project={project} />
        </div>
      </header>

      {project.missing ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <div className="text-[16px] font-semibold">La carpeta no está disponible</div>
          <div className="selectable max-w-lg font-mono text-[12px] text-sub">{project.path}</div>
          <div className="max-w-md text-[13px] text-sub">
            Conecta el disco o vuelve a escanear. Tus notas y ajustes del proyecto se conservan.
          </div>
        </div>
      ) : tab === 'git' ? (
        <GitTab project={project} />
      ) : tab === 'terminal' ? (
        <TerminalTab project={project} />
      ) : tab === 'info' ? (
        <InfoTab project={project} />
      ) : (
        <AgentTab project={project} />
      )}
    </div>
  )
}

/** Botón partido: abre en el editor resuelto; el menú permite elegir otro y fijarlo para el proyecto. */
function EditorButton({ project }: { project: Project }) {
  const toast = useStore((s) => s.toast)
  const { editor, installed, projectEditor, loading } = useResolvedEditor(project.id)
  const [open, setOpen] = useState(false)
  const [always, setAlways] = useState(false)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const disabled = project.missing || (!loading && !editor)

  const choose = async (id: string): Promise<void> => {
    setOpen(false)
    if (always) {
      try {
        await setProjectEditor(project.id, id)
      } catch (e) {
        toast(errText(e), 'error')
      }
    }
    await openProjectIn(project, { editor: id })
  }

  const resetToDefault = async (): Promise<void> => {
    setOpen(false)
    try {
      await setProjectEditor(project.id, null)
      toast('El proyecto usa el editor por defecto')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const base = 'border border-primary bg-primary text-[12px] font-medium text-primary-ink hover:bg-primary-hover disabled:opacity-50'
  return (
    <div className="relative flex">
      <button
        type="button"
        disabled={disabled}
        onClick={() => void openProjectIn(project)}
        title={editor ? `Abrir el proyecto en ${editor.name}` : 'No se encontró ningún editor instalado'}
        className={`${base} rounded-l-lg px-2.5 py-[5px] whitespace-nowrap`}
      >
        {editor ? `Abrir en ${editor.name}` : loading ? 'Abrir en editor' : 'Sin editor'}
      </button>
      <button
        type="button"
        aria-label="Elegir editor"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={project.missing || installed.length === 0}
        onClick={() => {
          setAlways(false)
          setOpen(!open)
        }}
        className={`${base} rounded-r-lg border-l-primary-ink/25 px-1.5`}
      >
        <ChevronDown size={13} strokeWidth={2} />
      </button>
      {open && (
        <>
          <div className="no-drag fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            role="menu"
            aria-label="Abrir en"
            className="no-drag absolute top-8 right-0 z-20 w-64 rounded-[10px] border border-field bg-card p-1.5 text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]"
          >
            <div className="px-2 py-1 text-[11.5px] font-medium text-muted">Abrir en</div>
            {installed.map((e) => (
              <button
                key={e.id}
                type="button"
                role="menuitem"
                onClick={() => void choose(e.id)}
                className="flex w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] hover:bg-hover"
              >
                <span className="flex-1 truncate">{e.name}</span>
                {projectEditor === e.id && <span className="text-[11px] text-muted">este proyecto</span>}
                {editor?.id === e.id && <Check size={13} aria-label="actual" />}
              </button>
            ))}
            <div className="my-1.5 h-px bg-line-soft" />
            <label className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px] hover:bg-hover">
              <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} className="accent-ink" />
              Usar siempre para este proyecto
            </label>
            {projectEditor && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void resetToDefault()}
                className="block w-full rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] text-sub hover:bg-hover"
              >
                Usar el editor por defecto
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
