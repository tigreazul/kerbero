import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Play, Trash2 } from 'lucide-react'
import { useId, useRef, useState, type FormEvent } from 'react'
import type { CommandTemplate, CustomCommand, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { reviewRepoCommands, runCustomCommand, useCommandList } from '../lib/commands'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import Modal from './Modal'
import { Button, SectionLabel, Segmented } from './ui'
import { groupOptions } from '../lib/groups'

const field =
  'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

const iconBtn =
  'inline-flex size-7 flex-none items-center justify-center rounded-md text-sub hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus'

const VARIABLES: { v: string; hint: string }[] = [
  { v: '${project}', hint: 'nombre del proyecto' },
  { v: '${path}', hint: 'carpeta del proyecto' },
  { v: '${branch}', hint: 'rama actual' },
  { v: '${sha}', hint: 'commit de HEAD' },
  { v: '${files}', hint: 'archivos con cambios' },
  { v: '${input:Etiqueta}', hint: 'se pide al ejecutar' }
]

type Scope = 'global' | 'group' | 'project'

interface Draft {
  id: number | null
  name: string
  command: string
  scope: Scope
  group: string
  /** Id del proyecto (string) cuando el ámbito es proyecto. */
  projectTarget: string
}

function Editor({
  draft: initial,
  project,
  onClose
}: {
  draft: Draft
  project?: Project
  onClose: () => void
}) {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  const { data: catalog } = useCatalog()
  const base = useId()
  const cmdRef = useRef<HTMLInputElement>(null)
  const [d, setD] = useState<Draft>(initial)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const groups = catalog?.groups ?? []
  const canProject = !!d.projectTarget

  const scopeOptions: { value: Scope; label: string }[] = [
    { value: 'global', label: 'Global' },
    { value: 'group', label: 'Grupo' },
    ...(canProject ? [{ value: 'project' as const, label: project ? 'Este proyecto' : 'Proyecto' }] : [])
  ]

  const insert = (v: string): void => {
    const el = cmdRef.current
    const start = el?.selectionStart ?? d.command.length
    const end = el?.selectionEnd ?? d.command.length
    const next = d.command.slice(0, start) + v + d.command.slice(end)
    setD({ ...d, command: next })
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(start + v.length, start + v.length)
    })
  }

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setError(null)
    if (d.scope === 'group' && !d.group) {
      setError('Elige un grupo')
      return
    }
    setSaving(true)
    try {
      await rpc('commands.save', {
        ...(d.id != null ? { id: d.id } : {}),
        scope: d.scope,
        target: d.scope === 'global' ? '' : d.scope === 'group' ? d.group : d.projectTarget,
        name: d.name.trim(),
        command: d.command.trim()
      })
      void qc.invalidateQueries({ queryKey: ['commands'] })
      toast(d.id != null ? 'Comando actualizado' : 'Comando guardado')
      onClose()
    } catch (err) {
      setError(errText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal label={d.id != null ? 'Editar comando' : 'Nuevo comando'} onClose={onClose} width={600}>
      <form onSubmit={(e) => void save(e)} className="flex flex-col gap-3.5">
        <div className="text-[15px] font-semibold">{d.id != null ? 'Editar comando' : 'Nuevo comando'}</div>
        <label htmlFor={`${base}-name`} className="flex flex-col gap-1">
          <span className="text-[12.5px] font-medium text-sub">Nombre</span>
          <input
            id={`${base}-name`}
            autoFocus
            value={d.name}
            maxLength={80}
            onChange={(e) => setD({ ...d, name: e.target.value })}
            placeholder="Ej.: Empezar feature"
            className={field}
          />
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${base}-cmd`} className="text-[12.5px] font-medium text-sub">
            Comando
          </label>
          <input
            id={`${base}-cmd`}
            ref={cmdRef}
            value={d.command}
            onChange={(e) => setD({ ...d, command: e.target.value })}
            placeholder="git switch -c feature/${input:Nombre} develop"
            spellCheck={false}
            className={`${field} font-mono`}
            aria-describedby={`${base}-vars`}
          />
          <div id={`${base}-vars`} className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="Insertar variable">
            {VARIABLES.map((x) => (
              <button
                key={x.v}
                type="button"
                title={x.hint}
                onClick={() => insert(x.v)}
                className="rounded-md bg-seg px-1.5 py-0.5 font-mono text-[11.5px] text-sub hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
              >
                {x.v}
              </button>
            ))}
          </div>
          <p className="m-0 text-[11.5px] leading-relaxed text-muted">
            Una sola línea. Los valores de las variables se pasan entre comillas; cambia «Etiqueta» por el texto que
            quieras ver al ejecutar.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[12.5px] font-medium text-sub">Ámbito</span>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              className="max-w-[360px] flex-1"
              value={d.scope}
              options={scopeOptions}
              onChange={(scope) => setD({ ...d, scope })}
            />
            {d.scope === 'group' && (
              <select
                aria-label="Grupo"
                value={d.group}
                onChange={(e) => setD({ ...d, group: e.target.value })}
                className="rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] outline-none focus:border-focus"
              >
                {!d.group && <option value="">Elige un grupo</option>}
                {groupOptions(groups).map((g) => (
                  <option key={g.name} value={g.name}>
                    {g.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" disabled={saving || !d.name.trim() || !d.command.trim()}>
            {saving ? 'Guardando…' : 'Guardar'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function TemplatePicker({ onPick, onClose }: { onPick: (t: CommandTemplate) => void; onClose: () => void }) {
  const q = useQuery({ queryKey: ['commands', 'templates'], queryFn: () => rpc<CommandTemplate[]>('commands.templates'), staleTime: Infinity })
  return (
    <Modal label="Plantillas de comandos" onClose={onClose} width={600}>
      <div className="text-[15px] font-semibold">Agregar desde plantilla</div>
      {q.isLoading && <div className="text-[12.5px] text-sub">Cargando…</div>}
      {q.isError && <div className="text-[12.5px] text-danger">{errText(q.error)}</div>}
      <div className="overflow-hidden rounded-xl border border-line">
        {(q.data ?? []).map((t, i) => (
          <button
            key={t.name}
            type="button"
            autoFocus={i === 0}
            onClick={() => onPick(t)}
            className="flex w-full flex-col items-start gap-0.5 border-b border-line-soft px-3.5 py-2.5 text-left last:border-b-0 hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
          >
            <span className="text-[13px] font-medium text-ink">{t.name}</span>
            <span className="font-mono text-[12px] break-all text-sub">{t.command}</span>
          </button>
        ))}
      </div>
      <div className="flex justify-end">
        <Button onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  )
}

/** Comandos personalizados: sin proyecto, todos los de la base; con proyecto, los que aplican y los del repo. */
export default function CommandsSettings({ project }: { project?: Project }) {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  const { data: catalog } = useCatalog()
  const list = useCommandList(project?.id ?? null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [picking, setPicking] = useState(false)

  const projectName = (id: string): string => catalog?.projects.find((x) => String(x.id) === id)?.name ?? `proyecto ${id}`
  const scopeText = (c: CustomCommand): string =>
    c.scope === 'global'
      ? 'Global'
      : c.scope === 'group'
        ? `Grupo · ${c.target}`
        : c.scope === 'project'
          ? project && String(project.id) === c.target
            ? 'Este proyecto'
            : `Proyecto · ${projectName(c.target)}`
          : 'Repositorio'

  const blank = (name = '', command = ''): Draft => ({
    id: null,
    name,
    command,
    scope: project ? 'project' : 'global',
    group: (project ? project.groupName : catalog?.groups[0]?.name) ?? '',
    projectTarget: project ? String(project.id) : ''
  })

  const edit = (c: CustomCommand): void =>
    setDraft({
      id: c.id,
      name: c.name,
      command: c.command,
      scope: c.scope === 'repo' ? 'global' : c.scope,
      group: c.scope === 'group' ? c.target : ((project ? project.groupName : catalog?.groups[0]?.name) ?? ''),
      projectTarget: c.scope === 'project' ? c.target : project ? String(project.id) : ''
    })

  const remove = async (c: CustomCommand): Promise<void> => {
    if (c.id == null) return
    const ok = await window.kerbero.confirm({
      message: `¿Borrar el comando "${c.name}"?`,
      detail: c.command,
      confirmLabel: 'Borrar',
      danger: true
    })
    if (!ok) return
    try {
      await rpc('commands.delete', { id: c.id })
      void qc.invalidateQueries({ queryKey: ['commands'] })
      toast('Comando borrado')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const review = async (): Promise<void> => {
    if (!project) return
    try {
      const r = await reviewRepoCommands(project)
      if (r) toast('Comandos del repositorio aceptados')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const all = list.data?.commands ?? []
  const own = all.filter((c) => c.scope !== 'repo')
  const repo = all.filter((c) => c.scope === 'repo')
  const data = list.data

  return (
    <div className="flex flex-col gap-4">
      <div>
        <div className="overflow-hidden rounded-xl border border-line">
          {list.isLoading && <div className="px-3.5 py-3 text-[12.5px] text-muted">Cargando…</div>}
          {list.isError && <div className="px-3.5 py-3 text-[12.5px] text-danger">{errText(list.error)}</div>}
          {data && own.length === 0 && (
            <div className="px-3.5 py-3 text-[12.5px] text-muted">
              {project ? 'Ningún comando aplica a este proyecto todavía.' : 'Aún no creas comandos.'}
            </div>
          )}
          {own.map((c) => (
            <div key={c.id} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] font-medium">{c.name}</span>
                  <span className="flex-none rounded-[5px] bg-seg px-1.5 py-px text-[11px] text-sub">{scopeText(c)}</span>
                </div>
                <div className="selectable mt-0.5 truncate font-mono text-[12px] text-sub" title={c.command}>
                  {c.command}
                </div>
              </div>
              {project && (
                <Button size="sm" onClick={() => void runCustomCommand(c, project)} aria-label={`Ejecutar ${c.name}`}>
                  <Play size={12} aria-hidden /> Ejecutar
                </Button>
              )}
              <button type="button" className={iconBtn} aria-label={`Editar ${c.name}`} title="Editar" onClick={() => edit(c)}>
                <Pencil size={14} aria-hidden />
              </button>
              <button
                type="button"
                className={`${iconBtn} hover:text-danger`}
                aria-label={`Borrar ${c.name}`}
                title="Borrar"
                onClick={() => void remove(c)}
              >
                <Trash2 size={14} aria-hidden />
              </button>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="primary" onClick={() => setDraft(blank())}>
            Nuevo comando
          </Button>
          <Button size="sm" onClick={() => setPicking(true)}>
            Agregar desde plantilla
          </Button>
        </div>
        <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
          Se ejecutan en una terminal del proyecto, después de mostrarte el comando armado. Los globales aplican a todos
          los proyectos; los de grupo, a los proyectos de ese grupo.
        </p>
      </div>

      {project && data?.repoFile && (
        <div>
          <SectionLabel
            right={
              !data.repoError && (
                <Button size="sm" onClick={() => void review()}>
                  {data.repoTrusted ? 'Revisar' : 'Revisar y aceptar'}
                </Button>
              )
            }
          >
            Del repositorio (<span className="font-mono">.kerbero/commands.json</span>)
          </SectionLabel>
          {data.repoError ? (
            <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
              El archivo tiene errores: {data.repoError}
            </div>
          ) : (
            <>
              <div className={`mb-2 text-[12.5px] ${data.repoTrusted ? 'text-ok' : 'text-warn-ink'}`}>
                {data.repoTrusted
                  ? 'Aceptados: se ejecutan tras confirmar cada vez.'
                  : 'Sin aceptar: revísalos antes de ejecutar (es código del repositorio).'}
              </div>
              <div className="overflow-hidden rounded-xl border border-line">
                {repo.length === 0 && <div className="px-3.5 py-3 text-[12.5px] text-muted">El archivo no define comandos.</div>}
                {repo.map((c) => (
                  <div key={c.index ?? c.name} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium">{c.name}</div>
                      <div className="selectable mt-0.5 truncate font-mono text-[12px] text-sub" title={c.command}>
                        {c.command}
                      </div>
                    </div>
                    <Button size="sm" onClick={() => void runCustomCommand(c, project)} aria-label={`Ejecutar ${c.name}`}>
                      <Play size={12} aria-hidden /> Ejecutar
                    </Button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {draft && <Editor draft={draft} project={project} onClose={() => setDraft(null)} />}
      {picking && (
        <TemplatePicker
          onClose={() => setPicking(false)}
          onPick={(t) => {
            setPicking(false)
            setDraft(blank(t.name, t.command))
          }}
        />
      )}
    </div>
  )
}
