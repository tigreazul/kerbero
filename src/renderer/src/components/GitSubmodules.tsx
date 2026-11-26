import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, ChevronDown, ChevronRight, FolderOpen, Loader2, RefreshCw } from 'lucide-react'
import { Fragment, useState } from 'react'
import type { Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'

/** Respuesta de git.submodules (no está en @shared/types). */
export interface Submodule {
  name: string
  path: string
  url: string | null
  branch: string | null
  /** Commit que registra el repo padre. */
  recorded: string | null
  /** Commit que tiene sacado el submódulo (si está inicializado). */
  checkedOut: string | null
  state: 'ok' | 'modified' | 'uninit' | 'conflict'
  /** Cambios sin commitear dentro del submódulo. */
  dirty: boolean
  /** El commit sacado no está en ninguna rama remota del submódulo. */
  unpushed: boolean
}

const STATE: Record<Submodule['state'], { label: string; cls: string; hint: string }> = {
  ok: { label: 'Al día', cls: 'bg-ok-bg text-ok', hint: 'El commit sacado coincide con el registrado' },
  modified: { label: 'Otro commit', cls: 'bg-seg text-warn-ink', hint: 'El submódulo tiene sacado un commit distinto del que registra el proyecto' },
  uninit: { label: 'Sin inicializar', cls: 'bg-seg text-muted', hint: 'El submódulo aún no se ha clonado' },
  conflict: { label: 'Conflicto', cls: 'bg-danger-bg text-danger', hint: 'El commit registrado está en conflicto (merge o rebase)' }
}

const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : '—')
const norm = (path: string): string => path.replace(/[\\/]+$/, '')

/** Commits entre el registrado y el sacado (git diff --submodule=log). */
function SubLog({ p, path }: { p: Project; path: string }) {
  const q = useQuery({
    queryKey: ['git', p.id, 'submoduleLog', path],
    queryFn: () => rpc<string>('git.submoduleLog', { projectId: p.id, path, staged: false })
  })
  return (
    <pre className="selectable m-0 max-h-48 overflow-auto rounded-md bg-code px-3 py-2 font-mono text-[11.5px] leading-[1.55] whitespace-pre-wrap text-sub">
      {q.isLoading ? 'Cargando…' : q.isError ? errText(q.error) : q.data?.trim() || 'Sin diferencias respecto al commit registrado'}
    </pre>
  )
}

/** Submódulos del proyecto: estado, commits registrado/sacado, avisos y acciones de git submodule. */
export default function GitSubmodules({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const select = useStore((s) => s.select)
  const catalog = useCatalog()
  const [open, setOpen] = useState<string | null>(null)
  const q = useQuery({
    queryKey: ['git', p.id, 'submodules'],
    queryFn: () => rpc<Submodule[]>('git.submodules', { projectId: p.id })
  })
  const list = q.data ?? []
  const anyUninit = list.some((s) => s.state === 'uninit')

  const update = (paths: string[] | undefined, label: string, recursive = false): void =>
    run('git.submoduleUpdate', { ...(paths ? { paths } : {}), init: true, recursive, remote: false }, label)

  const sync = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: '¿Sincronizar las URLs de los submódulos?',
      detail: 'Copia las URLs de .gitmodules a la configuración local de cada submódulo (git submodule sync --recursive). Útil si alguien cambió la URL de un submódulo.',
      confirmLabel: 'Sincronizar'
    })
    if (ok) run('git.submoduleSync', {}, 'URLs de los submódulos sincronizadas')
  }

  const projectFor = (s: Submodule): Project | undefined => {
    const full = norm(`${norm(p.path)}/${s.path}`)
    return catalog.data?.projects.find((x) => norm(x.path) === full)
  }

  if (q.isLoading) {
    return (
      <div role="status" className="flex items-center gap-2 p-6 text-[13px] text-sub">
        <Loader2 size={14} className="animate-spin" aria-hidden /> Cargando submódulos…
      </div>
    )
  }
  if (q.isError) {
    return (
      <div role="alert" className="m-4 rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">
        No se pudieron leer los submódulos: {errText(q.error)}
      </div>
    )
  }
  if (list.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 p-8 text-center">
        <div className="text-[14px] font-medium text-ink">Este proyecto no tiene submódulos</div>
        <p className="m-0 max-w-md text-[12.5px] text-muted">
          Los submódulos son otros repositorios incluidos dentro de este, fijados a un commit concreto. Se declaran en el archivo
          .gitmodules (con git submodule add).
        </p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
      <SectionLabel
        right={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" disabled={busy} onClick={() => update(undefined, 'Submódulos inicializados y actualizados')}>
              <RefreshCw size={13} aria-hidden /> Inicializar y actualizar
            </Button>
            <Button size="sm" disabled={busy} title="Incluye los submódulos de los submódulos" onClick={() => update(undefined, 'Submódulos actualizados (recursivo)', true)}>
              Actualizar recursivo
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void sync()}>
              Sincronizar URLs
            </Button>
          </div>
        }
      >
        {list.length} {list.length === 1 ? 'submódulo' : 'submódulos'}
        {anyUninit && ' · hay submódulos sin inicializar'}
      </SectionLabel>

      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-line-soft bg-panel text-left text-[11.5px] font-medium text-muted">
              <th scope="col" className="px-3 py-2 font-medium">Ruta</th>
              <th scope="col" className="px-3 py-2 font-medium">Estado</th>
              <th scope="col" className="px-3 py-2 font-medium">Registrado → sacado</th>
              <th scope="col" className="px-3 py-2 font-medium">URL</th>
              <th scope="col" className="px-3 py-2 font-medium"><span className="sr-only">Acciones</span></th>
            </tr>
          </thead>
          <tbody>
            {list.map((s) => {
              const st = STATE[s.state] ?? STATE.ok
              const proj = projectFor(s)
              const expanded = open === s.path
              const canLog = s.state === 'modified'
              return (
                <Fragment key={s.path}>
                  <tr className="border-b border-line-soft align-top last:border-b-0">
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1">
                        {canLog ? (
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={expanded ? `Ocultar commits de ${s.path}` : `Ver commits de ${s.path}`}
                            onClick={() => setOpen(expanded ? null : s.path)}
                            className="flex size-5 flex-none items-center justify-center rounded border-0 bg-transparent text-sub hover:bg-hover"
                          >
                            {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                          </button>
                        ) : (
                          <span className="size-5 flex-none" aria-hidden />
                        )}
                        <span className="selectable font-mono font-medium text-ink">{s.path}</span>
                      </div>
                      {s.name !== s.path && <div className="ml-6 text-[11.5px] text-muted">{s.name}</div>}
                      {(s.dirty || s.unpushed) && (
                        <ul className="m-0 mt-1 ml-6 flex list-none flex-col gap-0.5 p-0 text-[11.5px] text-warn-ink">
                          {s.dirty && (
                            <li className="flex items-center gap-1">
                              <AlertTriangle size={11} aria-hidden /> Tiene cambios sin commitear
                            </li>
                          )}
                          {s.unpushed && (
                            <li className="flex items-center gap-1" title="Si publicas el proyecto registrando este commit, otros no podrán obtenerlo">
                              <AlertTriangle size={11} aria-hidden /> Commit sin publicar en el submódulo
                            </li>
                          )}
                        </ul>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <span title={st.hint} className={`inline-block rounded-md px-1.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap ${st.cls}`}>
                        {st.label}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-[12px] whitespace-nowrap">
                      <span title={s.recorded ?? undefined} className="text-sub">{short(s.recorded)}</span>
                      <span className="text-muted" aria-label="frente a"> → </span>
                      <span title={s.checkedOut ?? undefined} className={s.state === 'modified' ? 'text-warn-ink' : 'text-sub'}>
                        {short(s.checkedOut)}
                      </span>
                      {s.branch && <div className="font-sans text-[11.5px] text-muted">rama {s.branch}</div>}
                    </td>
                    <td className="max-w-[260px] px-3 py-2">
                      <span className="selectable block truncate font-mono text-[11.5px] text-muted" title={s.url ?? undefined}>
                        {s.url ?? '—'}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={async () => {
                            // Actualizar saca el commit registrado: avisa si el actual se perdería de vista.
                            if (s.state === 'modified' && (s.unpushed || s.dirty)) {
                              const ok = await window.kerbero.confirm({
                                message: `¿Actualizar ${s.path}?`,
                                detail: `El submódulo se moverá al commit que registra el proyecto. ${s.dirty ? 'Tiene cambios sin commitear que pueden impedirlo o perderse. ' : ''}${s.unpushed ? 'Su commit actual no está en ninguna rama remota: quedará solo en el reflog del submódulo.' : ''}`,
                                confirmLabel: 'Actualizar',
                                danger: true
                              })
                              if (!ok) return
                            }
                            update([s.path], s.state === 'uninit' ? `${s.path} inicializado` : `${s.path} actualizado`)
                          }}
                        >
                          {s.state === 'uninit' ? 'Inicializar' : 'Actualizar'}
                        </Button>
                        {proj && (
                          <Button size="sm" aria-label={`Abrir ${proj.name}`} title="Abrir el submódulo como proyecto" onClick={() => select(proj.id, 'git')}>
                            <FolderOpen size={13} aria-hidden /> Abrir
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="border-b border-line-soft last:border-b-0">
                      <td colSpan={5} className="px-3 pb-2.5">
                        <SubLog p={p} path={s.path} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-[11.5px] text-muted">
        Actualizar saca en cada submódulo el commit que registra este proyecto (git submodule update --init). Para registrar otro commit,
        commitea el cambio del submódulo desde la vista de cambios.
      </p>
    </div>
  )
}
