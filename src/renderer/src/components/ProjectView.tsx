import { Folder } from 'lucide-react'
import type { Project } from '@shared/types'
import { type Tab, useStore } from '../lib/store'
import AgentTab from './AgentTab'
import GitTab from './GitTab'
import InfoTab from './InfoTab'
import TerminalTab from './TerminalTab'
import { Button, Segmented } from './ui'

export default function ProjectView({ project }: { project: Project }) {
  const { tab, set, toast } = useStore()
  const tabs: { value: Tab; label: string }[] = [
    { value: 'agente', label: 'Agente' },
    { value: 'terminal', label: 'Terminal' },
    { value: 'git', label: project.dirtyCount ? `Git · ${project.dirtyCount}` : 'Git' },
    { value: 'info', label: 'Info' }
  ]

  const openEditor = async (): Promise<void> => {
    const err = await window.kerbero.openInEditor(project.path)
    if (err) toast(err, 'error')
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center gap-3.5 border-b border-line-soft pr-4 pl-[22px]">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Folder size={16} strokeWidth={1.8} className="flex-none text-sub" />
          <span className="truncate text-[14px] font-semibold">{project.name}</span>
          <span className="flex-none text-[12.5px] text-muted">
            {project.groupName} · {project.tech}
          </span>
        </div>
        <Segmented value={tab} options={tabs} onChange={(t) => set({ tab: t })} className="flex-none" />
        <div className="flex flex-1 items-center justify-end gap-2">
          <Button size="sm" disabled={project.missing} onClick={() => void window.kerbero.reveal(project.path)}>
            Finder
          </Button>
          <Button size="sm" variant="primary" disabled={project.missing} onClick={() => void openEditor()}>
            Abrir en VS Code
          </Button>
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
