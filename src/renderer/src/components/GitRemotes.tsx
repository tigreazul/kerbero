import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { GitIdentity, GitRemote, HostingCli, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useGitPrefs, useSetGitPrefs } from '../lib/git'
import { useStore } from '../lib/store'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'
import { inherited } from '../lib/groups'
import { useCatalog } from '../lib/queries'

const field =
  'rounded-[10px] border border-line-strong bg-card px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-muted focus:border-focus'

/** Publicar un repo sin remoto en GitHub (gh) o GitLab (glab), sin cuentas propias de Kerbero. */
function Publish({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const hosting = useQuery({ queryKey: ['git.hosting'], queryFn: () => rpc<HostingCli[]>('git.hosting'), staleTime: 60_000 })
  const [name, setName] = useState(p.name.replace(/[^A-Za-z0-9._-]+/g, '-'))
  const [priv, setPriv] = useState(true)
  const label = { gh: 'GitHub', glab: 'GitLab' }

  const publish = async (h: HostingCli): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Crear "${name}" en ${label[h.id]} y publicar la rama actual?`,
      detail: `Repositorio ${priv ? 'privado' : 'PÚBLICO'} con tu cuenta de ${h.id}${h.detail ? ` (${h.detail})` : ''}. Se agrega como remoto origin.`,
      confirmLabel: 'Publicar',
      danger: !priv
    })
    if (ok) run('git.publish', { provider: h.id, name, private: priv }, `Publicado en ${label[h.id]}`)
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-dashed border-dash p-3.5">
      <div className="text-[13px] font-semibold">Este proyecto no tiene remoto</div>
      <div className="text-[12.5px] leading-relaxed text-sub">
        Publícalo con la CLI de GitHub o GitLab que ya uses, o agrega un remoto existente abajo.
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="Nombre del repositorio" value={name} onChange={(e) => setName(e.target.value)} className={`${field} w-56 font-mono`} />
        <label className="flex items-center gap-1.5 text-[12.5px]">
          <input type="checkbox" checked={priv} onChange={(e) => setPriv(e.target.checked)} className="accent-ink" />
          Privado
        </label>
        {(hosting.data ?? []).map((h) => (
          <Button
            key={h.id}
            size="sm"
            disabled={busy || !h.installed || !h.authed || !name.trim()}
            title={!h.installed ? `${h.id} no está instalado` : !h.authed ? `Inicia sesión con: ${h.id} auth login` : h.detail ?? undefined}
            onClick={() => void publish(h)}
          >
            Publicar en {label[h.id]}
          </Button>
        ))}
      </div>
      {hosting.data && !hosting.data.some((h) => h.installed && h.authed) && (
        <div className="text-[12px] text-muted">
          {hosting.data.some((h) => h.installed)
            ? 'Inicia sesión en la terminal con gh auth login o glab auth login.'
            : 'Instala gh (GitHub) o glab (GitLab) para publicar desde aquí: brew install gh'}
        </div>
      )}
    </div>
  )
}

/** Remotos del repo: probar conexión, renombrar, cambiar URL, quitar y agregar. */
export function GitRemotes({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const toast = useStore((s) => s.toast)
  const remotes = useQuery({ queryKey: ['git', p.id, 'remotes'], queryFn: () => rpc<GitRemote[]>('git.remotes', { projectId: p.id }) })
  const [shown, setShown] = useState(false)
  const [name, setName] = useState('origin')
  const [url, setUrl] = useState('')
  const [testing, setTesting] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const list = remotes.data ?? []

  const test = async (r: string): Promise<void> => {
    setTesting(r)
    try {
      const n = await rpc<number>('git.remoteTest', { projectId: p.id, name: r })
      toast(`Conexión correcta con ${r}: ${n} rama(s)`)
    } catch (e) {
      toast(`No se pudo conectar con ${r}:\n${errText(e)}`, 'error')
    } finally {
      setTesting(null)
    }
  }

  const rename = (r: GitRemote): void => {
    const nn = newName.trim()
    setRenaming(null)
    if (nn && nn !== r.name) run('git.remoteRename', { name: r.name, newName: nn }, 'Remoto renombrado')
  }

  const remove = async (r: GitRemote): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Quitar el remoto ${r.name}?`,
      detail: `${r.fetchUrl}\n\nSolo se quita la referencia en este repo; el repositorio remoto no se toca.`,
      confirmLabel: 'Quitar',
      danger: true
    })
    if (ok) run('git.remoteRemove', { name: r.name }, 'Remoto quitado')
  }

  return (
    <div className="flex flex-col gap-3">
      {remotes.isSuccess && list.length === 0 && <Publish p={p} run={run} busy={busy} />}
      <div>
        <SectionLabel>
          <button
            type="button"
            aria-expanded={shown}
            onClick={() => setShown(!shown)}
            className="border-0 bg-transparent p-0 text-[12.5px] font-medium text-muted hover:text-ink"
          >
            {shown ? '▾' : '▸'} Remotos{list.length ? ` (${list.length})` : ''}
          </button>
        </SectionLabel>
        {shown && (
          <div className="overflow-hidden rounded-xl border border-line">
            {list.map((r) => (
              <div key={r.name} className="flex items-center gap-3 border-b border-line-soft px-[13px] py-2 last:border-b-0">
                {renaming === r.name ? (
                  <input
                    autoFocus
                    aria-label={`Nuevo nombre para ${r.name}`}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') rename(r)
                      if (e.key === 'Escape') setRenaming(null)
                    }}
                    onBlur={() => setRenaming(null)}
                    className={`${field} w-24 font-mono`}
                  />
                ) : (
                  <span className="w-24 flex-none truncate font-mono text-[12.5px] font-semibold">{r.name}</span>
                )}
                <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px] text-sub" title={r.pushUrl !== r.fetchUrl ? `push: ${r.pushUrl}` : undefined}>
                  {r.fetchUrl}
                </span>
                <Button size="sm" disabled={testing != null} onClick={() => void test(r.name)}>
                  {testing === r.name ? 'Probando…' : 'Probar'}
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setNewName(r.name)
                    setRenaming(r.name)
                  }}
                >
                  Renombrar
                </Button>
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void remove(r)}>
                  Quitar
                </Button>
              </div>
            ))}
            <form
              className="flex items-center gap-2 px-[13px] py-2.5"
              onSubmit={(e) => {
                e.preventDefault()
                run('git.remoteAdd', { name: name.trim(), url: url.trim() }, `Remoto ${name.trim()} agregado`)
                setUrl('')
              }}
            >
              <input aria-label="Nombre del remoto" value={name} onChange={(e) => setName(e.target.value)} className={`${field} w-24 font-mono`} />
              <input
                aria-label="URL del remoto"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="git@github.com:usuario/repo.git"
                className={`${field} min-w-0 flex-1 font-mono`}
              />
              <Button size="sm" type="submit" disabled={busy || !name.trim() || !url.trim()}>
                Agregar remoto
              </Button>
            </form>
          </div>
        )}
      </div>
    </div>
  )
}

/** Autor de los commits de este proyecto y aviso si no es el esperado para su grupo. */
export function GitIdentityLine({ p, run, busy }: { p: Project; run: RunGit; busy: boolean }) {
  const id = useQuery({ queryKey: ['git', p.id, 'identity'], queryFn: () => rpc<GitIdentity>('git.identity', { projectId: p.id }) })
  const prefs = useGitPrefs()
  const setPrefs = useSetGitPrefs()
  const [edit, setEdit] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [forGroup, setForGroup] = useState(false)
  const catalog = useCatalog()
  const { value: expected, owner } = inherited(catalog.data?.groups ?? [], prefs.data?.identities, p.groupName)
  const cur = id.data
  const mismatch = !!expected && !!cur && cur.email?.toLowerCase() !== expected.email.toLowerCase()

  const open = (): void => {
    setName(cur?.name ?? expected?.name ?? '')
    setEmail(cur?.email ?? expected?.email ?? '')
    setForGroup(false)
    setEdit(true)
  }

  const save = (): void => {
    run('git.setIdentity', { name, email }, 'Identidad del proyecto actualizada')
    if (forGroup && prefs.data) {
      setPrefs.mutate({ ...prefs.data, identities: { ...prefs.data.identities, [p.groupName]: { name: name.trim(), email: email.trim() } } })
    }
    setEdit(false)
  }

  if (!cur) return null
  return (
    <div className="flex flex-col gap-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2 text-muted">
        <span>
          Autor:{' '}
          <span className="font-mono text-ink-2">
            {cur.name ?? 'sin nombre'} &lt;{cur.email ?? 'sin email'}&gt;
          </span>{' '}
          {cur.scope && <span>({cur.scope === 'local' ? 'solo este proyecto' : cur.scope})</span>}
        </span>
        {!edit && (
          <button type="button" onClick={open} className="border-0 bg-transparent p-0 text-[12px] text-link hover:underline">
            Cambiar
          </button>
        )}
      </div>
      {mismatch && !edit && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-warn px-3 py-2 text-warn-ink">
          <span className="min-w-0 flex-1">
            El grupo {owner} usa {expected.email}, pero aquí se commitea como {cur.email ?? 'sin email'}.
          </span>
          <Button size="sm" disabled={busy} onClick={() => run('git.setIdentity', expected, `Autor: ${expected.email}`)}>
            Usar {expected.email}
          </Button>
        </div>
      )}
      {edit && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
          <input aria-label="Nombre del autor" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre" className={`${field} w-44`} />
          <input aria-label="Email del autor" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@ejemplo.com" className={`${field} w-60`} />
          {p.groupName && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={forGroup} onChange={(e) => setForGroup(e.target.checked)} className="accent-ink" />
              Esperar esta identidad en todo el entorno {p.groupName}
            </label>
          )}
          <Button size="sm" type="submit" disabled={busy || !name.trim() || !email.includes('@')}>
            Guardar
          </Button>
          <Button size="sm" onClick={() => setEdit(false)}>
            Cancelar
          </Button>
        </form>
      )}
    </div>
  )
}
