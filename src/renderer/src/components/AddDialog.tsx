import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { RunningOps } from './GitActivity'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import { Button, Segmented } from './ui'
import { FieldLabel, FolderField, NameField, baseName } from './FormFields'
import { Folder } from 'lucide-react'
import { groupOptions } from '../lib/groups'

type Mode = 'proyecto' | 'clonar' | 'nuevo'
const NEW = '__nuevo__'

const HELP: Record<Mode, string> = {
  proyecto: 'Agrega una sola carpeta que ya existe, aunque esté fuera de tus carpetas de proyectos.',
  clonar: 'Ejecuta git clone en la carpeta destino. Usa tus credenciales de git ya configuradas (SSH o llavero).',
  nuevo: 'Crea una carpeta vacía y la agrega a Kerbero.'
}

const field =
  'min-w-0 flex-1 rounded-[9px] border border-line-strong px-3 py-[9px] text-[13px] outline-none placeholder:text-muted focus:border-focus'
const label = 'mb-[7px] block text-[12.5px] font-medium text-muted'

/** "git@host:org/repo.git" o "https://host/org/repo" → "repo" */
const repoName = (url: string): string =>
  url.trim().replace(/[/\\]+$/, '').replace(/\.git$/, '').split(/[/:]/).pop() ?? ''

export default function AddDialog() {
  const qc = useQueryClient()
  const { data } = useCatalog()
  const { set, select, toast, envOpen, adding } = useStore()
  const groups = data?.groups ?? []
  const [mode, setMode] = useState<Mode>(adding === 'clonar' || adding === 'nuevo' ? adding : 'proyecto')
  const [path, setPath] = useState('')
  // Carpeta existente: nombre opcional (vacío = el de la carpeta).
  const [projName, setProjName] = useState('')
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [nameEdited, setNameEdited] = useState(false)
  const [parent, setParent] = useState('')
  const [parentEdited, setParentEdited] = useState(false)
  const [gitInit, setGitInit] = useState(true)
  // Opciones avanzadas de crear y clonar.
  const [advanced, setAdvanced] = useState(false)
  const [initialBranch, setInitialBranch] = useState('main')
  const [firstCommit, setFirstCommit] = useState(true)
  const [description, setDescription] = useState('')
  const [depth, setDepth] = useState('')
  const [cloneBranch, setCloneBranch] = useState('')
  const [singleBranch, setSingleBranch] = useState(false)
  const [submodules, setSubmodules] = useState(false)
  const [gitignore, setGitignore] = useState<string[]>(['macOS'])
  const templates = useQuery({ queryKey: ['git.gitignoreTemplates'], queryFn: () => rpc<string[]>('git.gitignoreTemplates'), staleTime: Infinity })
  // Por defecto, el entorno abierto en la barra; si no hay ninguno, sin entorno.
  const [group, setGroup] = useState(envOpen && groups.some((g) => g.name === envOpen) ? envOpen : '')
  const [newGroup, setNewGroup] = useState('')
  const close = (): void => set({ adding: false })
  const groupName = (group === NEW ? newGroup : group).trim()
  const makes = mode === 'clonar' || mode === 'nuevo'

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Destino sugerido: la carpeta del grupo bajo una de las raíces, salvo que el usuario elija otra.
  useEffect(() => {
    if (!makes || parentEdited || !groupName) return
    let live = true
    void rpc<string | null>('projects.suggestDir', { group: groupName })
      .then((dir) => live && dir && setParent(dir))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [makes, groupName, parentEdited])

  useEffect(() => {
    if (mode === 'clonar' && !nameEdited) setName(repoName(url))
  }, [url, mode, nameEdited])

  const add = useMutation({
    mutationFn: async () => {
      const p =
        mode === 'proyecto'
          ? await rpc<Project>('projects.add', { path: path.trim(), group: groupName, name: projName.trim() })
          : mode === 'clonar'
            ? await rpc<Project>('projects.clone', {
                url: url.trim(),
                parent,
                name,
                group: groupName,
                options: {
                  depth: Number.parseInt(depth, 10) > 0 ? Math.min(Number.parseInt(depth, 10), 1_000_000) : undefined,
                  branch: cloneBranch.trim() || undefined,
                  singleBranch,
                  recurseSubmodules: submodules
                }
              })
            : await rpc<Project>('projects.create', {
                parent,
                name,
                group: groupName,
                gitInit,
                gitignore,
                initialBranch: initialBranch.trim() || 'main',
                firstCommit: gitInit && firstCommit,
                description
              })
      return { text: mode === 'clonar' ? `${p.name} clonado` : `${p.name} agregado`, id: p.id }
    },
    onSuccess: async (r) => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['catalog'] }), qc.invalidateQueries({ queryKey: ['roots'] })])
      toast(r.text)
      if (r.id != null) select(r.id, 'info')
      close()
    },
    onError: (e) => toast(errText(e), 'error')
  })

  const pick = async (apply: (p: string) => void): Promise<void> => {
    const p = await window.kerbero.pickFolder()
    if (p) apply(p)
  }

  const ready =
    (group !== NEW || !!groupName) &&
        (mode === 'proyecto'
          ? path.trim().startsWith('/')
          : parent.trim().startsWith('/') && !!name.trim() && (mode === 'nuevo' || !!url.trim()))

  const busyLabel = mode === 'clonar' ? 'Clonando…' : 'Agregando…'

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Agregar proyecto"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-full max-w-[540px] flex-col gap-4 rounded-2xl bg-card p-[22px] shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="text-[17px] font-semibold tracking-tight">Agregar proyecto</div>
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { value: 'proyecto', label: 'Carpeta existente' },
            { value: 'clonar', label: 'Clonar repo' },
            { value: 'nuevo', label: 'Proyecto nuevo' }
          ]}
        />
        <p className="m-0 text-[12.5px] leading-relaxed text-sub">{HELP[mode]}</p>

        {mode === 'clonar' && (
          <div>
            <label htmlFor="add-url" className={label}>
              URL del repositorio
            </label>
            <input
              id="add-url"
              autoFocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="git@github.com:usuario/repo.git"
              className={`${field} w-full font-mono`}
            />
          </div>
        )}

        {mode === 'proyecto' && (
          <>
            <div>
              <FieldLabel htmlFor="add-proj-name">Nombre</FieldLabel>
              <NameField
                id="add-proj-name"
                autoFocus
                value={projName}
                onChange={setProjName}
                placeholder={path ? baseName(path) : 'Mi app'}
                icon={<Folder size={15} strokeWidth={1.8} />}
              />
            </div>
            <FolderField
              label="Carpeta"
              folders={path ? [path] : []}
              multiple={false}
              onChange={(f) => setPath(f[0] ?? '')}
              hint="Elige la carpeta en la que se inicia la sesión."
            />
          </>
        )}

        {(
          <div>
            <FieldLabel htmlFor="add-group">Entorno</FieldLabel>
            <div className="flex gap-2">
              <select id="add-group" value={group} onChange={(e) => setGroup(e.target.value)} className={`${field} bg-card`}>
                <option value="">Sin entorno</option>
                {groupOptions(groups).map((g) => (
                  <option key={g.name} value={g.name}>
                    {g.label}
                  </option>
                ))}
                <option value={NEW}>Nuevo entorno…</option>
              </select>
              {group === NEW && (
                <input
                  aria-label="Nombre del nuevo entorno"
                  value={newGroup}
                  onChange={(e) => setNewGroup(e.target.value)}
                  placeholder="Nombre del entorno"
                  className={field}
                />
              )}
            </div>
          </div>
        )}

        {makes && (
          <>
            <div>
              <label htmlFor="add-name" className={label}>
                Nombre de la carpeta
              </label>
              <input
                id="add-name"
                autoFocus={mode === 'nuevo'}
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  setNameEdited(true)
                }}
                placeholder="mi-proyecto"
                className={`${field} w-full font-mono`}
              />
            </div>
            <div>
              <label htmlFor="add-parent" className={label}>
                Crear dentro de
              </label>
              <div className="flex gap-2">
                <input
                  id="add-parent"
                  value={parent}
                  onChange={(e) => {
                    setParent(e.target.value)
                    setParentEdited(true)
                  }}
                  placeholder="/Volumes/ZKATED/PROYECTOS/PERSONAL"
                  className={`${field} font-mono`}
                />
                <Button
                  onClick={() =>
                    void pick((p) => {
                      setParent(p)
                      setParentEdited(true)
                    })
                  }
                >
                  Elegir…
                </Button>
              </div>
              {parent && name.trim() && (
                <div className="selectable mt-1.5 truncate font-mono text-[11.5px] text-muted">
                  → {parent.replace(/\/+$/, '')}/{name.trim()}
                </div>
              )}
            </div>
            {mode === 'nuevo' && (
              <>
                <label className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" checked={gitInit} onChange={(e) => setGitInit(e.target.checked)} className="accent-ink" />
                  Inicializar repositorio git
                </label>
                {gitInit && (
                  <div className="flex flex-col gap-2 pl-6 text-[12.5px]">
                    <label className="flex items-center gap-2">
                      <span className="text-muted">Rama inicial</span>
                      <input
                        aria-label="Rama inicial"
                        value={initialBranch}
                        onChange={(e) => setInitialBranch(e.target.value)}
                        spellCheck={false}
                        className={`${field} w-40 font-mono`}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={firstCommit} onChange={(e) => setFirstCommit(e.target.checked)} className="accent-ink" />
                      Primer commit con README.md y .gitignore
                    </label>
                    {firstCommit && (
                      <input
                        aria-label="Descripción para el README"
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="Descripción breve (opcional, va al README)"
                        className={`${field} w-full`}
                      />
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12.5px]">
                  <span className="text-muted">.gitignore:</span>
                  {(templates.data ?? []).map((t) => (
                    <label key={t} className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={gitignore.includes(t)}
                        onChange={(e) => setGitignore(e.target.checked ? [...gitignore, t] : gitignore.filter((x) => x !== t))}
                        className="accent-ink"
                      />
                      {t}
                    </label>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {mode === 'clonar' && (
          <div className="flex flex-col gap-2 text-[12.5px]">
            <button
              type="button"
              aria-expanded={advanced}
              onClick={() => setAdvanced((v) => !v)}
              className="self-start border-0 bg-transparent p-0 text-[12.5px] text-link hover:underline"
            >
              {advanced ? 'Ocultar opciones avanzadas' : 'Opciones avanzadas…'}
            </button>
            {advanced && (
              <div className="flex flex-col gap-2 rounded-lg border border-line px-3 py-2.5">
                <label className="flex items-center gap-2">
                  <span className="w-44 text-muted">Solo los últimos N commits</span>
                  <input
                    aria-label="Profundidad del clon"
                    inputMode="numeric"
                    value={depth}
                    onChange={(e) => setDepth(e.target.value.replace(/[^0-9]/g, ''))}
                    placeholder="historia completa"
                    className={`${field} w-40 font-mono`}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <span className="w-44 text-muted">Rama</span>
                  <input
                    aria-label="Rama a clonar"
                    value={cloneBranch}
                    onChange={(e) => setCloneBranch(e.target.value)}
                    placeholder="la principal del remoto"
                    spellCheck={false}
                    className={`${field} w-40 font-mono`}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={singleBranch} onChange={(e) => setSingleBranch(e.target.checked)} className="accent-ink" />
                  Traer solo esa rama
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={submodules} onChange={(e) => setSubmodules(e.target.checked)} className="accent-ink" />
                  Clonar también los submódulos
                </label>
                {depth && (
                  <div className="text-muted">
                    Clon superficial: la historia queda incompleta. Luego puedes traerla completa desde la pestaña Git.
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {mode === 'clonar' && add.isPending && parent && name.trim() && (
          <RunningOps repo={`${parent.trim().replace(/\/+$/, '')}/${name.trim()}`} />
        )}

        <div className="mt-1 flex justify-end gap-2">
          <Button onClick={close}>Cancelar</Button>
          <Button variant="primary" disabled={!ready || add.isPending} onClick={() => add.mutate()}>
            {add.isPending ? busyLabel : mode === 'clonar' ? 'Clonar' : mode === 'nuevo' ? 'Crear' : 'Agregar'}
          </Button>
        </div>
      </div>
    </div>
  )
}
