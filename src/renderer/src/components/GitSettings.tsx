import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { GitPrefs, PullMode } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import { PULL_LABEL, useGitPrefs, useSetGitPrefs } from '../lib/git'
import { useAppInfo, useCatalog } from '../lib/queries'
import { Button, SectionLabel, Segmented } from './ui'

const select = 'rounded-lg border border-line-strong bg-card px-2 py-1 text-[12.5px] outline-none'
const input = 'rounded-lg border border-line-strong bg-card px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-muted focus:border-focus'

/**
 * Preferencias de git. `part="git"`: auto-fetch, pull, notificaciones, ejecutable e identidad por grupo.
 * `part="ia"`: instrucciones para los mensajes de commit.
 */
export default function GitSettings({ part }: { part: 'git' | 'ia' }) {
  const prefs = useGitPrefs()
  const save = useSetGitPrefs()
  const { data } = useCatalog()
  const [group, setGroup] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const toast = useStore((s) => s.toast)
  const layout = useStore((s) => s.gitFileLayout)
  const setStore = useStore((s) => s.set)
  const qc = useQueryClient()
  const defPrompt = useQuery({ queryKey: ['ai.defaultCommitPrompt'], queryFn: () => rpc<string>('ai.defaultCommitPrompt'), staleTime: Infinity })
  const [gitPath, setGitPath] = useState('')
  const [prompt, setPrompt] = useState('')
  // Los borradores se cargan una vez y solo se actualizan si cambia ESE valor guardado:
  // guardar otra preferencia no debe pisar lo que el usuario está escribiendo.
  const savedPath = prefs.data?.gitPath
  const savedPrompt = prefs.data?.commitPrompt
  useEffect(() => {
    if (savedPath != null) setGitPath(savedPath)
  }, [savedPath])
  useEffect(() => {
    if (savedPrompt != null) setPrompt(savedPrompt)
  }, [savedPrompt])
  const info = useAppInfo()
  const p = prefs.data
  if (!p) return null
  const put = (patch: Partial<GitPrefs>): void => save.mutate({ ...p, ...patch })
  const groups = (data?.groups ?? []).map((g) => g.name)
  const free = groups.filter((g) => !p.identities[g])

  return (
    <>
      {part === 'git' && (
        <>
          <section>
            <SectionLabel>Sincronización y avisos</SectionLabel>
            <div className="flex flex-col overflow-hidden rounded-xl border border-line text-[13px]">
              <label className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5">
                <input type="checkbox" checked={p.autoFetch} onChange={(e) => put({ autoFetch: e.target.checked })} className="accent-ink" />
                <span className="flex-1">Fetch automático en segundo plano</span>
                <select
                  aria-label="Cada cuántos minutos"
                  disabled={!p.autoFetch}
                  value={p.autoFetchMinutes}
                  onChange={(e) => put({ autoFetchMinutes: Number(e.target.value) })}
                  className={select}
                >
                  {[5, 10, 15, 30, 60].map((m) => (
                    <option key={m} value={m}>
                      cada {m} min
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Qué proyectos"
                  disabled={!p.autoFetch}
                  value={p.autoFetchScope}
                  onChange={(e) => put({ autoFetchScope: e.target.value as GitPrefs['autoFetchScope'] })}
                  className={select}
                >
                  <option value="all">todos (no archivados)</option>
                  <option value="pinned">solo fijados</option>
                </select>
              </label>
              <div className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5">
                <span className="flex-1">
                  Archivos con cambios
                  <span className="block text-[12px] text-muted">
                    Árbol: carpetas plegables con «Sin preparar» arriba y «Preparados» abajo. Lista: rutas completas en una sola columna.
                  </span>
                </span>
                <Segmented
                  value={layout}
                  onChange={(v) => setStore({ gitFileLayout: v })}
                  options={[
                    { value: 'tree', label: 'Árbol' },
                    { value: 'list', label: 'Lista' }
                  ]}
                />
              </div>
              <label className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5">
                <span className="flex-1">Pull por defecto</span>
                <select value={p.pullMode} onChange={(e) => put({ pullMode: e.target.value as PullMode })} className={select}>
                  {(Object.keys(PULL_LABEL) as PullMode[]).map((m) => (
                    <option key={m} value={m}>
                      {PULL_LABEL[m]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5">
                <input type="checkbox" checked={p.autostash} onChange={(e) => put({ autostash: e.target.checked })} className="accent-ink" />
                <span className="flex-1">Guardar y reaplicar cambios sin commitear al hacer pull (autostash)</span>
              </label>
              <label className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5">
                <input
                  type="checkbox"
                  checked={p.snapshotBeforeAgent}
                  onChange={(e) => put({ snapshotBeforeAgent: e.target.checked })}
                  className="accent-ink"
                />
                <span className="flex-1">
                  Guardar una copia de los cambios (en Stash, incluidos los archivos nuevos) antes de que el agente edite un
                  proyecto
                </span>
              </label>
              <label className="flex items-center gap-3 px-3.5 py-2.5">
                <input type="checkbox" checked={p.notify} onChange={(e) => put({ notify: e.target.checked })} className="accent-ink" />
                <span className="flex-1">Notificaciones de macOS (commits nuevos tras el fetch, fin de acciones en lote)</span>
              </label>
            </div>
            <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
              El fetch automático solo actualiza las referencias remotas: no toca tus archivos ni tus ramas. Los proyectos cuyo
              remoto no responde (por ejemplo, sin VPN) quedan en la Actividad con error.
            </p>
          </section>

          <section>
            <SectionLabel>Ejecutable de git</SectionLabel>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                const v = gitPath.trim()
                if (!v) return put({ gitPath: '' })
                void rpc<string>('git.probe', { path: v })
                  .then((ver) => {
                    // Las preferencias actuales, no las del render en que se pulsó Guardar.
                    const now = qc.getQueryData<GitPrefs>(['git.prefs']) ?? p
                    save.mutate({ ...now, gitPath: v })
                    void qc.invalidateQueries({ queryKey: ['app.info'] })
                    toast(`Usando ${ver}`)
                  })
                  .catch((err) => toast(errText(err), 'error'))
              }}
            >
              <input
                aria-label="Ruta del ejecutable de git"
                value={gitPath}
                onChange={(e) => setGitPath(e.target.value)}
                placeholder="Vacío = el git del PATH (p. ej. /opt/homebrew/bin/git)"
                className={`${input} min-w-0 flex-1 font-mono`}
              />
              <Button size="sm" type="submit" disabled={gitPath.trim() === p.gitPath}>
                Guardar
              </Button>
            </form>
            {info.data?.gitPathError && <p className="mt-2 mb-0 text-[12.5px] text-danger">{info.data.gitPathError}</p>}
          </section>

          <section>
            <SectionLabel>Identidad git por grupo</SectionLabel>
            <div className="overflow-hidden rounded-xl border border-line">
              {Object.entries(p.identities).map(([g, id]) => (
                <div key={g} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2 text-[13px]">
                  <span className="w-40 flex-none truncate font-medium">{g}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-sub">
                    {id.name} &lt;{id.email}&gt;
                  </span>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => {
                      const { [g]: _, ...rest } = p.identities
                      put({ identities: rest })
                    }}
                  >
                    Quitar
                  </Button>
                </div>
              ))}
              <form
                className="flex flex-wrap items-center gap-2 px-3.5 py-2.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  put({ identities: { ...p.identities, [group]: { name: name.trim(), email: email.trim() } } })
                  setName('')
                  setEmail('')
                  setGroup('')
                }}
              >
                <select aria-label="Grupo" value={group} onChange={(e) => setGroup(e.target.value)} className={select}>
                  <option value="">Grupo…</option>
                  {free.map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </select>
                <input aria-label="Nombre" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre" className={`${input} w-40`} />
                <input aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@trabajo.com" className={`${input} w-56`} />
                <Button size="sm" type="submit" disabled={!group || !name.trim() || !email.includes('@')}>
                  Agregar
                </Button>
              </form>
            </div>
            <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
              Kerbero avisa en la pestaña Git cuando un proyecto del grupo commitea con otro email y ofrece fijar el correcto solo
              en ese repositorio (git config --local).
            </p>
          </section>
        </>
      )}
      {part === 'ia' && (
        <section>
          <SectionLabel
            right={
              prompt !== p.commitPrompt ? (
                <Button size="sm" onClick={() => put({ commitPrompt: prompt })}>
                  Guardar
                </Button>
              ) : p.commitPrompt ? (
                <Button size="sm" onClick={() => put({ commitPrompt: '' })}>
                  Volver al de Kerbero
                </Button>
              ) : null
            }
          >
            Instrucciones para mensajes de commit con IA
          </SectionLabel>
          <textarea
            aria-label="Instrucciones para la IA"
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={defPrompt.data ?? ''}
            className="w-full resize-y rounded-[10px] border border-line-strong bg-card px-3 py-2 text-[12.5px] leading-relaxed outline-none placeholder:text-muted focus:border-focus"
          />
          <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
            Vacío usa las instrucciones de Kerbero (Conventional Commits en español). El diff se agrega después.
          </p>
        </section>
      )}
    </>
  )
}
