import { useMutation, useQueryClient } from '@tanstack/react-query'
import { PanelRightClose } from 'lucide-react'
import type { Project, Resources } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useResources } from '../lib/queries'
import { useStore } from '../lib/store'

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`relative h-[18px] w-[30px] flex-none rounded-full border-0 p-0 ${on ? 'bg-primary' : 'bg-dash'}`}
    >
      <span
        className={`absolute top-0.5 size-3.5 rounded-full transition-[left] ${on ? 'left-3.5 bg-primary-ink' : 'left-0.5 bg-white'}`}
      />
    </button>
  )
}

/** MCP y skills que el agente recibe en este proyecto. Todo empieza desactivado. */
export default function ResourcePanel({ project: p }: { project: Project }) {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  const set = useStore((s) => s.set)
  const { data } = useResources(p.id)

  const toggle = useMutation({
    mutationFn: (v: { kind: 'mcp' | 'skill'; name: string; enabled: boolean }) =>
      rpc<Resources>('projects.setResource', { projectId: p.id, ...v }),
    onSuccess: (r) => qc.setQueryData(['resources', p.id], r),
    onError: (e) => toast(errText(e), 'error')
  })

  const toggleMcp = async (name: string, kind: string, scope: string, on: boolean): Promise<void> => {
    if (on) {
      const ok = await window.kerbero.confirm({
        message: `¿Dar al agente acceso al servidor MCP "${name}"?`,
        detail:
          `En ${p.name}, el agente podrá usar TODAS las herramientas de este servidor sin pedir confirmación en cada llamada, también en modo "Solo lectura". ` +
          'Si el servidor puede escribir en bases de datos, enviar correos o mensajes, el agente también podrá.' +
          (scope === 'proyecto' ? '\n\nEste servidor está definido en el .mcp.json del repositorio: al activarlo se ejecuta el comando que indica ese archivo.' : '') +
          `\n\nTipo: ${kind}. Si su configuración cambia, se desactiva solo.`,
        confirmLabel: 'Dar acceso',
        danger: true
      })
      if (!ok) return
    }
    toggle.mutate({ kind: 'mcp', name, enabled: on })
  }

  const mcp = data?.mcp ?? []
  const skills = data?.skills ?? []

  return (
    <aside
      aria-label="MCP y skills del proyecto"
      className="mt-3.5 mr-3.5 mb-5 flex max-h-[calc(100%-34px)] w-[252px] flex-none flex-col self-start overflow-hidden rounded-[14px] border border-line bg-card shadow-[0_10px_30px_-18px_rgba(20,24,30,.35)]"
    >
      <div className="min-h-0 overflow-y-auto px-3.5 pt-3.5 pb-2">
        <div className="mb-1.5 flex items-center justify-between text-[12.5px] font-medium text-muted">
          <span className="flex-1">Servidores MCP</span>
          <span className="font-mono text-[11.5px]">
            {mcp.filter((m) => m.enabled).length}/{mcp.length}
          </span>
          <button
            type="button"
            aria-label="Ocultar panel de MCP y skills"
            title="Ocultar panel"
            onClick={() => set({ panelCollapsed: true })}
            className="-mr-1 ml-1.5 flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-sub hover:bg-hover"
          >
            <PanelRightClose size={15} strokeWidth={1.8} />
          </button>
        </div>
        {mcp.length === 0 && <div className="py-1.5 text-[12.5px] text-muted">Sin servidores configurados</div>}
        {mcp.map((m) => (
          <div key={m.name} className="flex items-center gap-2.5 py-1.5" title={`${m.kind} · ${m.scope}`}>
            <span className={`min-w-0 flex-1 truncate text-[13px] ${m.usable ? '' : 'text-muted line-through'}`}>{m.name}</span>
            <Switch
              on={m.enabled}
              label={m.name}
              disabled={!m.usable || toggle.isPending}
              onChange={() => void toggleMcp(m.name, m.kind, m.scope, !m.enabled)}
            />
          </div>
        ))}
        <div className="my-2 h-px bg-line-soft" />
        <div className="mb-1.5 flex items-center justify-between text-[12.5px] font-medium text-muted">
          <span>Skills</span>
          <span className="font-mono text-[11.5px]">
            {skills.filter((s) => s.enabled).length}/{skills.length}
          </span>
        </div>
        {skills.length === 0 && <div className="py-1.5 text-[12.5px] text-muted">Sin skills detectadas</div>}
        {skills.map((s) => (
          <div key={s.name} className="flex items-center gap-2.5 py-1.5" title={s.description || s.scope}>
            <span className="min-w-0 flex-1 truncate text-[13px]">{s.name}</span>
            <Switch
              on={s.enabled}
              label={s.name}
              disabled={toggle.isPending}
              onChange={() => toggle.mutate({ kind: 'skill', name: s.name, enabled: !s.enabled })}
            />
          </div>
        ))}
      </div>
    </aside>
  )
}
