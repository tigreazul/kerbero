import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { GitRemote, Project, Refs, StaleBranch, Worktree } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useCatalog, usePatchProject } from '../lib/queries'
import { useStore } from '../lib/store'
import { runInTerminal } from '../lib/terminals'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel, Segmented } from './ui'

interface Props {
  p: Project
  run: RunGit
  busy: boolean
  onOpenProject: (projectId: number) => void
}

interface AddResult {
  output: string
  project: Project
  worktreeProject: Project
  setupError: string | null
}

const field =
  'rounded-[10px] border border-line-strong bg-card px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-muted focus:border-focus'

// Normaliza rutas para comparar (git informa /private/var/… en vez de /var/…).
const norm = (path: string): string => path.replace(/\/+$/, '').replace(/^\/private(?=\/)/, '')

/** «…/repo.worktrees/feat-x»: las dos últimas carpetas. */
const shortPath = (path: string): string => {
  const parts = path.replace(/\/+$/, '').split('/')
  return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : path
}

const slug = (branch: string): string => branch.trim().replace(/\//g, '-')

/** Comandos activos: líneas no vacías que no empiezan por '#'. */
const activeCommands = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))

function Popover({ onClose, children, className = 'top-8 right-0 w-64' }: { onClose: () => void; children: ReactNode; className?: string }) {
  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div
        role="menu"
        className={`absolute z-20 rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)] ${className}`}
      >
        {children}
      </div>
    </>
  )
}

function MenuItem({ children, hint, onClick, danger, disabled }: { children: ReactNode; hint?: string; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`block w-full rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] enabled:hover:bg-hover disabled:opacity-50 ${danger ? 'text-danger' : ''}`}
    >
      {children}
      {hint && <span className="mt-0.5 block text-[11.5px] text-muted">{hint}</span>}
    </button>
  )
}

function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="selectable rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] text-danger">{children}</div>
}

function Chip({ children, tone = 'default', title }: { children: ReactNode; tone?: 'default' | 'warn' | 'danger' | 'ok'; title?: string }) {
  const tones = {
    default: 'border-line-strong text-sub',
    warn: 'border-warn text-warn-ink',
    danger: 'border-danger-line bg-danger-bg text-danger',
    ok: 'border-ok-line bg-ok-bg text-ok'
  }
  return (
    <span title={title} className={`inline-flex max-w-56 items-center truncate rounded-full border px-2 py-[1px] text-[11.5px] font-medium ${tones[tone]}`}>
      {children}
    </span>
  )
}

/** Formulario para crear un worktree con una rama existente o nueva. */
function NewWorktree({ p, refs, onClose, onOpenProject }: { p: Project; refs: Refs | undefined; onClose: () => void; onOpenProject: (id: number) => void }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const branches = refs?.branches ?? []
  const current = branches.find((b) => b.current && !b.remote)?.name ?? p.branch ?? ''
  // Ramas locales libres: no abiertas aquí ni en otro worktree.
  const free = branches.filter((b) => !b.remote && !b.current && b.worktree == null)
  const [mode, setMode] = useState<'existing' | 'new'>(free.length ? 'existing' : 'new')
  const [existing, setExisting] = useState(free[0]?.name ?? '')
  const [name, setName] = useState('')
  const [from, setFrom] = useState(current)
  const [dest, setDest] = useState('')
  const [touched, setTouched] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const branch = (mode === 'existing' ? existing : name).trim()

  useEffect(() => {
    if (!existing && free[0]) setExisting(free[0].name)
    if (!from && current) setFrom(current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refs])

  const defDir = useQuery({
    queryKey: ['git', p.id, 'worktreeDefaultDir', branch],
    queryFn: () => rpc<string>('git.worktreeDefaultDir', { projectId: p.id, branch }),
    enabled: !!branch
  })
  useEffect(() => {
    if (!touched) setDest(branch ? (defDir.data ?? '') : '')
  }, [touched, branch, defDir.data])

  const choose = async (): Promise<void> => {
    const parent = await window.kerbero.pickFolder()
    if (!parent) return
    setDest(`${parent.replace(/\/+$/, '')}/${slug(branch) || 'worktree'}`)
    setTouched(true)
  }

  const create = async (): Promise<void> => {
    setCreating(true)
    setError(null)
    try {
      const r = await rpc<AddResult>('git.worktreeAdd', {
        projectId: p.id,
        branch,
        newBranch: mode === 'new',
        ...(mode === 'new' && from ? { from } : {}),
        ...(dest.trim() ? { dest: dest.trim() } : {})
      })
      patch(r.project)
      patch(r.worktreeProject)
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      void qc.invalidateQueries({ queryKey: ['git', p.id] })
      toast(`Worktree de ${branch} creado`, 'ok', { label: 'Abrir proyecto', run: () => onOpenProject(r.worktreeProject.id) })
      if (r.setupError) toast(`Los comandos de preparación fallaron: ${r.setupError}`, 'error')
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setCreating(false)
    }
  }

  const valid = !!branch && (mode === 'existing' || !branches.some((b) => !b.remote && b.name === branch))

  return (
    <form
      className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (valid && !creating) void create()
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-[13px] font-semibold">Nuevo worktree</span>
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { value: 'existing', label: 'Rama existente' },
            { value: 'new', label: 'Rama nueva' }
          ]}
        />
      </div>
      {mode === 'existing' ? (
        free.length ? (
          <label className="flex items-center gap-2 text-[12.5px]">
            <span className="w-16 flex-none text-muted">Rama</span>
            <select aria-label="Rama existente" value={existing} onChange={(e) => setExisting(e.target.value)} className={`${field} min-w-0 flex-1 font-mono`}>
              {free.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="text-[12.5px] text-muted">Todas las ramas locales ya están abiertas en algún worktree. Crea una rama nueva.</div>
        )
      ) : (
        <>
          <label className="flex items-center gap-2 text-[12.5px]">
            <span className="w-16 flex-none text-muted">Nombre</span>
            <input
              autoFocus
              aria-label="Nombre de la rama nueva"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="feat/nueva-funcion"
              className={`${field} min-w-0 flex-1 font-mono`}
            />
          </label>
          {branch && !valid && <div className="text-[12px] text-danger">Ya existe una rama local con ese nombre.</div>}
          <label className="flex items-center gap-2 text-[12.5px]">
            <span className="w-16 flex-none text-muted">Desde</span>
            <select aria-label="Punto de partida" value={from} onChange={(e) => setFrom(e.target.value)} className={`${field} min-w-0 flex-1 font-mono`}>
              <option value="">HEAD (actual)</option>
              {branches.map((b) => (
                <option key={(b.remote ? 'r:' : 'l:') + b.name} value={b.name}>
                  {b.name}
                  {b.current ? ' (actual)' : ''}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <label className="flex items-center gap-2 text-[12.5px]">
        <span className="w-16 flex-none text-muted">Carpeta</span>
        <input
          aria-label="Carpeta destino"
          value={dest}
          onChange={(e) => {
            setDest(e.target.value)
            setTouched(true)
          }}
          placeholder={defDir.isFetching ? 'Calculando…' : '/ruta/absoluta/del/worktree'}
          className={`${field} min-w-0 flex-1 font-mono`}
        />
        <Button size="sm" disabled={!branch} onClick={() => void choose()}>
          Elegir…
        </Button>
        {touched && (
          <Button size="sm" onClick={() => setTouched(false)} title="Volver a la carpeta sugerida">
            Sugerida
          </Button>
        )}
      </label>
      {branch && dest.trim() && (
        <div className="text-[12px] text-sub">
          Se creará en <span className="selectable font-mono text-ink-2">{dest.trim()}</span>
          {mode === 'new' && (
            <>
              {' '}
              con la rama nueva <span className="font-mono text-ink-2">{branch}</span> desde <span className="font-mono text-ink-2">{from || 'HEAD'}</span>
            </>
          )}
          .{activeCommands(p.setupCommands).length > 0 && ` Luego se ejecutan ${activeCommands(p.setupCommands).length} comando(s) de preparación.`}
        </div>
      )}
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose} disabled={creating}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!valid || creating || !dest.trim()}>
          {creating ? 'Creando…' : 'Crear worktree'}
        </Button>
      </div>
    </form>
  )
}

/** Comandos que se ejecutan en cada worktree nuevo (guardados en el proyecto). */
function SetupCommands({ p, onClose }: { p: Project; onClose: () => void }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const [text, setText] = useState(p.setupCommands)
  const [saving, setSaving] = useState(false)

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const np = await rpc<Project>('projects.update', { id: p.id, setupCommands: text })
      patch(np)
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      toast('Comandos de preparación guardados')
      onClose()
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
      <div className="text-[13px] font-semibold">Comandos de preparación</div>
      <div className="text-[12.5px] leading-relaxed text-sub">
        Se ejecutan con /bin/sh, en orden, dentro de la carpeta de cada worktree nuevo de este proyecto. Uno por línea; las líneas que empiezan por # se ignoran. Se detienen en el
        primero que falle y su salida queda en Actividad.
      </div>
      <textarea
        aria-label="Comandos de preparación"
        rows={5}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'# Ejemplos\nnpm install\ncp ../app/.env .env'}
        spellCheck={false}
        className={`${field} resize-y font-mono leading-relaxed`}
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] text-muted">{activeCommands(text).length} comando(s) activo(s)</span>
        <div className="flex gap-2">
          <Button size="sm" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button size="sm" variant="primary" disabled={saving || text === p.setupCommands} onClick={() => void save()}>
            {saving ? 'Guardando…' : 'Guardar'}
          </Button>
        </div>
      </div>
    </div>
  )
}

interface Suggestion {
  w: Worktree
  stale: StaleBranch
  /** Rama remota (remoto, nombre) si sigue existiendo. */
  remote: { remote: string; name: string; full: string } | null
}

/** Sugerencias de limpieza: worktrees de ramas fusionadas o sin remoto, y referencias huérfanas. */
function Cleanup({ p, run, busy, suggestions, prunable }: { p: Project; run: RunGit; busy: boolean; suggestions: Suggestion[]; prunable: number }) {
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const [working, setWorking] = useState<string | null>(null)
  const [withRemote, setWithRemote] = useState<Record<string, boolean>>({})

  // Pasos en secuencia (no se puede con run: no espera); mismo efecto que run al terminar.
  const clean = async (s: Suggestion): Promise<void> => {
    const alsoRemote = !!s.remote && !!withRemote[s.w.path]
    const steps = [
      `Quitar el worktree ${s.w.path}`,
      `Borrar la rama local ${s.stale.name}${s.stale.reason === 'gone' ? ' (forzado: su remoto ya no existe)' : ''}`,
      ...(alsoRemote && s.remote ? [`Borrar la rama remota ${s.remote.full} (publica en el remoto)`] : [])
    ]
    const ok = await window.kerbero.confirm({
      message: `¿Quitar el worktree y borrar la rama ${s.stale.name}?`,
      detail: `Se hará en este orden:\n${steps.map((t, i) => `${i + 1}. ${t}`).join('\n')}`,
      confirmLabel: 'Limpiar',
      danger: true
    })
    if (!ok) return
    setWorking(s.w.path)
    let last: Project | null = null
    try {
      last = (await rpc<{ project: Project }>('git.worktreeRemove', { projectId: p.id, worktree: s.w.path, force: false })).project
      // 'merged' se comprobó contra la rama principal; git -d compara con HEAD y podría negarse.
      last = (await rpc<{ project: Project }>('git.branchDelete', { projectId: p.id, name: s.stale.name, force: true })).project
      if (alsoRemote && s.remote) {
        last = (await rpc<{ project: Project }>('git.branchDeleteRemote', { projectId: p.id, remote: s.remote.remote, name: s.remote.name })).project
      }
      toast(`Worktree y rama ${s.stale.name} eliminados`)
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      if (last) patch(last)
      setWorking(null)
      void qc.invalidateQueries({ queryKey: ['git', p.id] })
    }
  }

  if (!suggestions.length && !prunable) return null
  return (
    <div>
      <SectionLabel
        right={
          prunable > 0 && (
            <Button size="sm" disabled={busy} onClick={() => run('git.worktreePrune', {}, 'Referencias de carpetas borradas limpiadas')}>
              Limpiar referencias de carpetas borradas ({prunable})
            </Button>
          )
        }
      >
        Limpieza
      </SectionLabel>
      {suggestions.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-line">
          {suggestions.map((s) => {
            const blocked = s.w.locked != null ? 'Está bloqueado: desbloquéalo primero.' : (s.w.dirty ?? 0) > 0 ? 'Tiene cambios sin commitear: revísalos o quítalo desde la lista.' : null
            return (
              <div key={s.w.path} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line-soft px-[13px] py-2.5 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px]">
                    <span className="font-mono font-semibold">{s.stale.name}</span>{' '}
                    <span className="text-sub">{s.stale.reason === 'gone' ? 'perdió su rama remota' : 'ya está fusionada en la principal'}</span>
                  </div>
                  <div className="selectable truncate font-mono text-[11.5px] text-muted" title={s.w.path}>
                    {shortPath(s.w.path)}
                  </div>
                  {blocked && <div className="text-[11.5px] text-warn-ink">{blocked}</div>}
                </div>
                {s.remote && (
                  <label className="flex items-center gap-1.5 text-[12px] text-sub">
                    <input
                      type="checkbox"
                      checked={!!withRemote[s.w.path]}
                      onChange={(e) => setWithRemote({ ...withRemote, [s.w.path]: e.target.checked })}
                      className="accent-ink"
                    />
                    También borrar <span className="font-mono">{s.remote.full}</span>
                  </label>
                )}
                <Button size="sm" variant="danger" disabled={busy || working != null || !!blocked} onClick={() => void clean(s)}>
                  {working === s.w.path ? 'Limpiando…' : 'Quitar worktree y borrar rama'}
                </Button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function WorktreeRow({
  w,
  p,
  run,
  busy,
  catalogProject,
  onOpenProject
}: {
  w: Worktree
  p: Project
  run: RunGit
  busy: boolean
  catalogProject: Project | null
  onOpenProject: (id: number) => void
}) {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  const [menu, setMenu] = useState(false)
  const [locking, setLocking] = useState(false)
  const [reason, setReason] = useState('')
  const [adding, setAdding] = useState(false)
  const dirty = w.dirty ?? 0
  const label = w.branch ?? (w.detached ? `HEAD separado (${w.head?.slice(0, 7) ?? '?'})` : w.bare ? 'repositorio bare' : 'sin rama')

  const addToCatalog = async (): Promise<void> => {
    setAdding(true)
    try {
      const np = await rpc<Project>('projects.add', { path: w.path, group: p.groupName })
      await qc.invalidateQueries({ queryKey: ['catalog'] })
      toast(`${np.name} agregado al catálogo`)
      onOpenProject(np.id)
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      setAdding(false)
    }
  }

  const remove = async (): Promise<void> => {
    setMenu(false)
    const ok = await window.kerbero.confirm({
      message: `¿Quitar el worktree ${shortPath(w.path)}?`,
      detail: `${w.path}\n\nSe borra la carpeta del worktree.${w.branch ? ` La rama ${w.branch} se conserva en el repo.` : ''}${
        dirty > 0 ? `\n\nTiene ${dirty} cambio(s) sin commitear que se perderán.` : ''
      }`,
      confirmLabel: 'Quitar',
      danger: true
    })
    if (!ok) return
    if (dirty > 0) {
      const sure = await window.kerbero.confirm({
        message: `¿Descartar ${dirty} cambio(s) sin commitear y forzar?`,
        detail: 'Esos cambios no se pueden recuperar después.',
        confirmLabel: 'Forzar y quitar',
        danger: true
      })
      if (!sure) return
    }
    run('git.worktreeRemove', { worktree: w.path, force: dirty > 0 }, 'Worktree quitado')
  }

  const toggleLock = (): void => {
    setMenu(false)
    if (w.locked != null) run('git.worktreeLock', { worktree: w.path, lock: false }, 'Worktree desbloqueado')
    else {
      setReason('')
      setLocking(true)
    }
  }

  const canRemove = !w.main && !w.current
  return (
    <div className="flex flex-col gap-2 border-b border-line-soft px-[13px] py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`truncate font-mono text-[12.5px] font-semibold ${w.prunable ? 'text-muted line-through' : ''}`}>{label}</span>
            {w.main && <Chip>principal</Chip>}
            {w.current && <Chip tone="ok">este proyecto</Chip>}
            {w.locked != null && (
              <Chip tone="warn" title={w.locked || undefined}>
                {w.locked ? `bloqueado: ${w.locked}` : 'bloqueado'}
              </Chip>
            )}
            {w.prunable && <Chip tone="danger">carpeta borrada</Chip>}
            {dirty > 0 && <Chip tone="warn">{dirty} sin commitear</Chip>}
          </div>
          <div className="selectable truncate font-mono text-[11.5px] text-muted" title={w.path}>
            {shortPath(w.path)}
          </div>
        </div>
        {!w.prunable && !w.current && (
          catalogProject ? (
            <Button size="sm" onClick={() => onOpenProject(catalogProject.id)}>
              Abrir en Kerbero
            </Button>
          ) : (
            !w.bare && (
              <Button size="sm" disabled={adding} onClick={() => void addToCatalog()}>
                {adding ? 'Agregando…' : 'Agregar al catálogo'}
              </Button>
            )
          )
        )}
        {!w.prunable && (
          <div className="relative">
            <Button size="sm" aria-label={`Más acciones para ${w.path}`} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              ⋯
            </Button>
            {menu && (
              <Popover onClose={() => setMenu(false)}>
                <MenuItem
                  onClick={() => {
                    setMenu(false)
                    void window.kerbero.reveal(w.path)
                  }}
                >
                  Revelar en Finder
                </MenuItem>
                {catalogProject && (
                  <MenuItem
                    onClick={() => {
                      setMenu(false)
                      void runInTerminal(catalogProject.id).catch((e) => toast(errText(e), 'error'))
                    }}
                  >
                    Abrir en terminal
                  </MenuItem>
                )}
                {!w.main && (
                  <MenuItem disabled={busy} onClick={toggleLock} hint={w.locked != null ? undefined : 'Evita que git lo quite o lo limpie (útil en discos externos).'}>
                    {w.locked != null ? 'Desbloquear' : 'Bloquear…'}
                  </MenuItem>
                )}
                {canRemove && (
                  <MenuItem
                    danger
                    disabled={busy || w.locked != null}
                    onClick={() => void remove()}
                    hint={w.locked != null ? 'Desbloquéalo primero.' : 'Borra la carpeta; la rama se conserva.'}
                  >
                    Quitar worktree…
                  </MenuItem>
                )}
              </Popover>
            )}
          </div>
        )}
      </div>
      {locking && (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            run('git.worktreeLock', { worktree: w.path, lock: true, ...(reason.trim() ? { reason: reason.trim() } : {}) }, 'Worktree bloqueado')
            setLocking(false)
          }}
        >
          <input
            autoFocus
            aria-label="Motivo del bloqueo"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setLocking(false)}
            placeholder="Motivo (opcional): en el disco externo"
            className={`${field} min-w-0 flex-1`}
          />
          <Button size="sm" type="submit" disabled={busy}>
            Bloquear
          </Button>
          <Button size="sm" onClick={() => setLocking(false)}>
            Cancelar
          </Button>
        </form>
      )}
    </div>
  )
}

/** Subvista Worktrees: varias carpetas de trabajo del mismo repo, cada una con su rama. */
export default function GitWorktrees({ p, run, busy, onOpenProject }: Props) {
  const [panel, setPanel] = useState<'new' | 'setup' | null>(null)
  const worktrees = useQuery({ queryKey: ['git', p.id, 'worktrees'], queryFn: () => rpc<Worktree[]>('git.worktrees', { projectId: p.id }) })
  const refs = useQuery({ queryKey: ['git', p.id, 'refs'], queryFn: () => rpc<Refs>('git.refs', { projectId: p.id }) })
  const stale = useQuery({ queryKey: ['git', p.id, 'staleBranches'], queryFn: () => rpc<StaleBranch[]>('git.staleBranches', { projectId: p.id }) })
  const remotes = useQuery({ queryKey: ['git', p.id, 'remotes'], queryFn: () => rpc<GitRemote[]>('git.remotes', { projectId: p.id }) })
  const catalog = useCatalog()
  const list = worktrees.data ?? []

  const byPath = useMemo(() => {
    const m = new Map<string, Project>()
    for (const x of catalog.data?.projects ?? []) m.set(norm(x.path), x)
    return m
  }, [catalog.data])

  const suggestions = useMemo<Suggestion[]>(() => {
    const out: Suggestion[] = []
    const remoteNames = (remotes.data ?? []).map((r) => r.name).sort((a, b) => b.length - a.length)
    for (const s of stale.data ?? []) {
      const w = list.find((x) => x.branch === s.name && !x.main && !x.current && !x.prunable)
      if (!w) continue
      let remote: Suggestion['remote'] = null
      const up = refs.data?.branches.find((b) => !b.remote && b.name === s.name)?.upstream
      if (up && s.reason === 'merged') {
        // El remoto es el prefijo más largo que encaje (los nombres pueden tener '/').
        const r = remoteNames.find((n) => up.startsWith(n + '/'))
        if (r) remote = { remote: r, name: up.slice(r.length + 1), full: up }
      }
      out.push({ w, stale: s, remote })
    }
    return out
  }, [stale.data, list, refs.data, remotes.data])

  const prunable = list.filter((w) => w.prunable).length
  const setupCount = activeCommands(p.setupCommands).length

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold">Worktrees</div>
              <div className="text-[12px] text-sub">Trabaja en varias ramas a la vez, cada una en su propia carpeta, sin stash ni cambios de rama.</div>
            </div>
            <Button size="sm" aria-expanded={panel === 'setup'} onClick={() => setPanel(panel === 'setup' ? null : 'setup')}>
              Comandos de preparación{setupCount ? ` (${setupCount})` : ''}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} aria-expanded={panel === 'new'} onClick={() => setPanel(panel === 'new' ? null : 'new')}>
              Nuevo worktree
            </Button>
          </div>

          {panel === 'new' && <NewWorktree p={p} refs={refs.data} onClose={() => setPanel(null)} onOpenProject={onOpenProject} />}
          {panel === 'setup' && <SetupCommands p={p} onClose={() => setPanel(null)} />}

          <div>
            <SectionLabel>Carpetas de trabajo{list.length ? ` (${list.length})` : ''}</SectionLabel>
            {worktrees.isError ? (
              <ErrorBox>No se pudieron leer los worktrees: {errText(worktrees.error)}</ErrorBox>
            ) : worktrees.isPending ? (
              <div className="rounded-xl border border-line px-[13px] py-3 text-[12.5px] text-muted">Cargando worktrees…</div>
            ) : list.length === 0 ? (
              <div className="rounded-xl border border-dashed border-dash px-[13px] py-4 text-center text-[12.5px] text-muted">Este repositorio no tiene worktrees.</div>
            ) : (
              <div className="rounded-xl border border-line [&>*:first-child]:rounded-t-xl [&>*:last-child]:rounded-b-xl">
                {list.map((w) => (
                  <WorktreeRow
                    key={w.path}
                    w={w}
                    p={p}
                    run={run}
                    busy={busy}
                    catalogProject={byPath.get(norm(w.path)) ?? null}
                    onOpenProject={onOpenProject}
                  />
                ))}
              </div>
            )}
            {worktrees.isSuccess && list.length === 1 && panel !== 'new' && (
              <div className="mt-2 text-[12px] text-muted">Solo está la carpeta principal. Crea un worktree para abrir otra rama en paralelo.</div>
            )}
          </div>

          {stale.isError && <ErrorBox>No se pudieron calcular las ramas sobrantes: {errText(stale.error)}</ErrorBox>}
          <Cleanup p={p} run={run} busy={busy} suggestions={suggestions} prunable={prunable} />
        </div>
      </div>
    </div>
  )
}
