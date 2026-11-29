import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { Project, ProjectStatus } from '@shared/types'
import { errText, fmtDate, rpc } from '../lib/api'
import { useCatalog, useResources, useUpdateProject } from '../lib/queries'
import { useStore } from '../lib/store'
import CommandsSettings from './CommandsSettings'
import Heatmap, { type Activity } from './Heatmap'
import { Button, SectionLabel, Segmented } from './ui'
import { groupOptions } from '../lib/groups'

const STATUS: { value: ProjectStatus; label: string }[] = [
  { value: 'activo', label: 'Activo' },
  { value: 'pausado', label: 'Pausado' },
  { value: 'archivado', label: 'Archivado' }
]

function ResourceList({ title, empty, items }: { title: string; empty: string; items: { name: string; hint: string; tag: string }[] }) {
  return (
    <div className="min-w-0 flex-1 rounded-xl border border-line p-3.5">
      <div className="mb-1.5 flex items-center justify-between text-[12.5px] font-medium text-muted">
        <span>{title}</span>
        <span className="font-mono text-[11.5px]">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <div className="py-1 text-[12.5px] text-muted">{empty}</div>
      ) : (
        <div className="max-h-56 overflow-y-auto">
          {items.map((it) => (
            <div key={it.tag + it.name} className="flex items-center gap-2 py-[5px]" title={it.hint}>
              <span className="min-w-0 flex-1 truncate text-[13px]">{it.name}</span>
              <span className="flex-none rounded-[5px] bg-seg px-1.5 py-px text-[11px] text-sub">{it.tag}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function InfoTab({ project: p }: { project: Project }) {
  const update = useUpdateProject()
  const { data: catalog } = useCatalog()
  const { set, toast } = useStore()
  const [editing, setEditing] = useState(false)
  const [desc, setDesc] = useState(p.description ?? '')
  const [notes, setNotes] = useState(p.notes)
  const [moving, setMoving] = useState(false)

  useEffect(() => setNotes(p.notes), [p.notes])

  const resources = useResources(p.id)

  const facts = [
    { k: 'Estado', v: p.status, cls: p.status === 'activo' ? 'text-ok' : '' },
    { k: 'Rama', v: p.hasGit ? (p.branch ?? 'sin rama') : 'sin git', cls: '' },
    {
      k: 'Cambios',
      v: p.hasGit ? (p.dirtyCount ? `${p.dirtyCount} archivos sin commitear` : 'limpio') : 'sin git',
      cls: p.dirtyCount ? 'text-warn-ink' : ''
    },
    { k: 'Último commit', v: fmtDate(p.lastCommitAt), cls: '' },
    { k: 'Modificado', v: fmtDate(p.modifiedAt), cls: '' },
    { k: 'Tecnología', v: p.tech, cls: '' }
  ]

  const saveDesc = (): void => {
    update.mutate({ id: p.id, description: desc })
    setEditing(false)
  }

  const openReadme = async (): Promise<void> => {
    const file = await rpc<string | null>('projects.readme', { projectId: p.id })
    if (file) await window.kerbero.openPath(file)
    else toast('Este proyecto no tiene README', 'error')
  }

  const remove = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Quitar "${p.name}" de la lista?`,
      detail: 'Solo se oculta en Kerbero. La carpeta y sus archivos no se tocan.',
      confirmLabel: 'Quitar'
    })
    if (!ok) return
    update.mutate({ id: p.id, hidden: true })
    set({ selectedId: null })
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-[26px]">
      <div className="mx-auto flex max-w-[860px] flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[22px] font-semibold tracking-tight">{p.name}</div>
            <div className="selectable mt-1.5 truncate font-mono text-[12px] text-sub">{p.path}</div>
          </div>
          <div className="flex flex-none items-center gap-2">
            <Segmented value={p.status} options={STATUS} onChange={(status) => update.mutate({ id: p.id, status })} />
            <Button size="sm" onClick={() => update.mutate({ id: p.id, pinned: !p.pinned })}>
              {p.pinned ? 'Desfijar' : 'Fijar'}
            </Button>
          </div>
        </div>

        <div>
          <SectionLabel
            right={
              editing ? (
                <div className="flex gap-1.5">
                  <Button size="sm" onClick={() => setEditing(false)}>
                    Cancelar
                  </Button>
                  <Button size="sm" variant="primary" onClick={saveDesc}>
                    Guardar
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  onClick={() => {
                    setDesc(p.description ?? '')
                    setEditing(true)
                  }}
                >
                  Editar
                </Button>
              )
            }
          >
            Descripción
          </SectionLabel>
          {editing ? (
            <textarea
              aria-label="Descripción"
              autoFocus
              rows={3}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="Déjala vacía para usar la del README"
              className="w-full resize-y rounded-[10px] border border-line-strong px-3 py-2.5 text-[14px] leading-relaxed outline-none focus:border-focus"
            />
          ) : (
            <p className={`selectable m-0 text-[14.5px] leading-relaxed text-pretty ${p.description ? '' : 'text-muted'}`}>
              {p.description ?? 'Sin descripción'}
            </p>
          )}
        </div>

        <div className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line">
          {facts.map((f) => (
            <div key={f.k} className="bg-card px-3.5 py-3">
              <div className="text-[12px] text-muted">{f.k}</div>
              <div className={`mt-1 truncate font-mono text-[13px] font-medium ${f.cls}`}>{f.v}</div>
            </div>
          ))}
        </div>

        <div>
          <SectionLabel>Recursos de agentes · se activan en la pestaña Agente</SectionLabel>
          <div className="flex gap-3">
            <ResourceList
              title="Skills"
              empty="Sin skills detectadas"
              items={(resources.data?.skills ?? [])
                .filter((s) => s.enabled || s.scope === 'proyecto' || s.scope === 'usuario')
                .map((s) => ({ name: s.name, hint: s.description, tag: s.enabled ? 'activa' : s.scope }))}
            />
            <ResourceList
              title="Servidores MCP"
              empty="Sin servidores MCP"
              items={(resources.data?.mcp ?? []).map((m) => ({ name: m.name, hint: m.kind, tag: m.enabled ? 'activo' : m.scope }))}
            />
          </div>
          {!!resources.data?.instructions.length && (
            <div className="mt-2 text-[12.5px] text-sub">
              Instrucciones en el proyecto: <span className="font-mono">{resources.data.instructions.join(', ')}</span>
            </div>
          )}
        </div>

        {p.hasGit && <ProjectActivity projectId={p.id} />}

        <div>
          <SectionLabel>Comandos</SectionLabel>
          <CommandsSettings project={p} />
        </div>

        <div>
          <SectionLabel>Notas</SectionLabel>
          <textarea
            aria-label="Notas"
            rows={4}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => notes !== p.notes && update.mutate({ id: p.id, notes })}
            placeholder="Pendientes, credenciales de prueba, cómo levantar el proyecto…"
            className="w-full resize-y rounded-[10px] border border-line-strong px-3 py-2.5 text-[13.5px] leading-relaxed outline-none placeholder:text-muted focus:border-focus"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => void openReadme()}>Abrir README</Button>
          {moving ? (
            <select
              aria-label="Mover a entorno"
              autoFocus
              defaultValue={p.groupName}
              onBlur={() => setMoving(false)}
              onChange={(e) => {
                update.mutate({ id: p.id, groupName: e.target.value })
                setMoving(false)
              }}
              className="rounded-lg border border-line-strong bg-card px-2.5 py-[7px] text-[12.5px] outline-none"
            >
              <option value="">Sin entorno</option>
              {groupOptions(catalog?.groups ?? []).map((g) => (
                <option key={g.name} value={g.name}>
                  {g.label}
                </option>
              ))}
            </select>
          ) : (
            <Button onClick={() => setMoving(true)}>Mover de entorno</Button>
          )}
          <Button variant="danger" onClick={() => void remove()}>
            Quitar de la lista
          </Button>
        </div>
      </div>
    </div>
  )
}

const ACTIVITY_DAYS = 365

function ProjectActivity({ projectId }: { projectId: number }) {
  const stats = useQuery({
    queryKey: ['stats', 'project', projectId, ACTIVITY_DAYS],
    queryFn: () => rpc<Activity>('stats.project', { projectId, days: ACTIVITY_DAYS }),
    staleTime: 5 * 60_000
  })
  return (
    <div>
      <SectionLabel>Actividad</SectionLabel>
      <div className="rounded-xl border border-line p-3.5">
        {stats.isPending ? (
          <div className="py-2 text-[12.5px] text-muted">Leyendo el historial…</div>
        ) : stats.isError ? (
          <div className="py-2 text-[12.5px] text-danger">No se pudo leer la actividad: {errText(stats.error)}</div>
        ) : (
          <Heatmap activity={stats.data} days={ACTIVITY_DAYS} />
        )}
      </div>
    </div>
  )
}
