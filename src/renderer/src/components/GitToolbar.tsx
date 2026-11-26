import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ExternalLink, GitBranch, Redo2, Undo2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { GitRemote, GitStatus, Project, PullMode, UndoInfo } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { PULL_LABEL, useGitPrefs } from '../lib/git'
import { useStore, INTENT_TTL } from '../lib/store'
import BranchReview, { type OpenFinding } from './BranchReview'
import PrTextDialog from './PrTextDialog'
import { ApplyPatchDialog } from './PatchDialogs'
import { Button } from './ui'

export type RunGit = (method: string, params: Record<string, unknown> | undefined, done: string) => void

/** Menú desplegable anclado al botón; se cierra al hacer clic fuera. */
function Menu({ open, onClose, children, width = 'w-64' }: { open: boolean; onClose: () => void; children: ReactNode; width?: string }) {
  if (!open) return null
  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div
        role="menu"
        className={`absolute top-9 right-0 z-20 ${width} rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]`}
      >
        {children}
      </div>
    </>
  )
}

function Item({ children, onClick, disabled, hint }: { children: ReactNode; onClick: () => void; disabled?: boolean; hint?: string }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className="block w-full rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] enabled:hover:bg-hover disabled:opacity-50"
    >
      {children}
      {hint && <span className="mt-0.5 block text-[11.5px] text-muted">{hint}</span>}
    </button>
  )
}

function PushDialog({ p, st, onClose, run }: { p: Project; st: GitStatus | undefined; onClose: () => void; run: RunGit }) {
  const remotes = useQuery({ queryKey: ['git', p.id, 'remotes'], queryFn: () => rpc<GitRemote[]>('git.remotes', { projectId: p.id }) })
  const list = remotes.data ?? []
  // Remoto del upstream: el más largo que encaje como prefijo (los nombres pueden tener '/').
  const upRemote = st?.upstream
    ? list
        .map((r) => r.name)
        .filter((n) => st.upstream!.startsWith(`${n}/`))
        .sort((a, b) => b.length - a.length)[0]
    : undefined
  const [picked, setRemote] = useState<string | null>(null)
  // Valor efectivo: lo elegido, o el del upstream, o origin, o el primero que exista.
  const remote =
    picked ?? upRemote ?? (list.some((r) => r.name === 'origin') ? 'origin' : (list[0]?.name ?? ''))
  const [branch, setBranch] = useState('')
  const noUpstream = !st?.upstream
  const [setUpstream, setSetUpstream] = useState(false)
  const [force, setForce] = useState(false)
  const [tags, setTags] = useState(false)
  // Sin rama escrita y mismo remoto que el upstream: el motor envía a la rama que sigue.
  const upBranch = upRemote && st?.upstream ? st.upstream.slice(upRemote.length + 1) : undefined
  const target = branch.trim() || (remote === upRemote ? upBranch : undefined) || st?.branch || ''

  const submit = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: force ? `¿Forzar el push a ${remote}/${target}?` : `¿Enviar ${st?.branch ?? 'HEAD'} a ${remote}/${target}?`,
      detail: force
        ? 'Con --force-with-lease se reescribe la rama remota si nadie más la cambió desde tu último fetch. Los commits remotos que no tengas se pierden.'
        : undefined,
      confirmLabel: force ? 'Forzar push' : 'Push',
      danger: force
    })
    if (!ok) return
    onClose()
    run(
      'git.push',
      // Se manda siempre la rama que se mostró en la confirmación.
      { remote, branch: target, setUpstream: noUpstream || setUpstream, forceWithLease: force, tags },
      force ? 'Push forzado completado' : 'Push completado'
    )
  }

  const field = 'w-full rounded-[10px] border border-line-strong bg-card px-3 py-2 text-[13px] outline-none focus:border-focus'
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Opciones de push"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-full max-w-[460px] flex-col gap-3.5 rounded-2xl bg-card p-[22px] shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="text-[17px] font-semibold tracking-tight">Opciones de push</div>
        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
          Remoto
          <select value={remote} onChange={(e) => setRemote(e.target.value)} className={field}>
            {list.map((r) => (
              <option key={r.name} value={r.name}>
                {r.name} · {r.pushUrl || r.fetchUrl}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
          Rama destino
          <input
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder={target || 'misma rama'}
            className={`${field} font-mono`}
          />
        </label>
        <div className="flex flex-col gap-2 text-[13px]">
          <label className="flex items-center gap-2" title={noUpstream ? 'La rama no tiene upstream: el primer push lo fija siempre.' : undefined}>
            <input
              type="checkbox"
              disabled={noUpstream}
              checked={noUpstream || setUpstream}
              onChange={(e) => setSetUpstream(e.target.checked)}
              className="accent-ink"
            />
            Usar como upstream de la rama (-u){noUpstream && <span className="text-muted">· obligatorio sin upstream</span>}
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={tags} onChange={(e) => setTags(e.target.checked)} className="accent-ink" />
            Incluir tags anotados (--follow-tags)
          </label>
          <label className="flex items-center gap-2 text-danger">
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} className="accent-ink" />
            Forzar con --force-with-lease (tras amend o rebase)
          </label>
        </div>
        <div className="mt-1 flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button variant={force ? 'danger' : 'primary'} disabled={!remote || !target} onClick={() => void submit()}>
            {force ? 'Forzar push' : 'Push'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Cabecera de la pestaña Git: rama, estado remoto y acciones de red. */
export default function GitToolbar({
  p,
  st,
  dirty,
  busy,
  run,
  onOpenFinding
}: {
  p: Project
  st: GitStatus | undefined
  dirty: number
  busy: boolean
  run: RunGit
  /** Abre un hallazgo de la revisión con IA en la comparación (base → head, archivo y línea). */
  onOpenFinding?: OpenFinding
}) {
  const toast = useStore((s) => s.toast)
  const prefs = useGitPrefs()
  const [menu, setMenu] = useState<'pull' | 'push' | 'branch' | 'web' | null>(null)
  const [patchDialog, setPatchDialog] = useState(false)
  const [pushDialog, setPushDialog] = useState(false)
  const [aiDialog, setAiDialog] = useState<'review' | 'pr' | null>(null)
  const branches = useQuery({
    queryKey: ['git', p.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: p.id }),
    enabled: menu === 'branch'
  })
  const remotes = useQuery({ queryKey: ['git', p.id, 'remotes'], queryFn: () => rpc<GitRemote[]>('git.remotes', { projectId: p.id }) })
  // Última acción deshacible (commit, reset, merge, rebase, cambio de rama, borrado, descarte…).
  const undo = useQuery({ queryKey: ['git', p.id, 'undoInfo'], queryFn: () => rpc<UndoInfo>('git.undoInfo', { projectId: p.id }) })
  const mode: PullMode = prefs.data?.pullMode ?? 'ff-only'
  const autostash = prefs.data?.autostash ?? true
  const hasRemote = (remotes.data?.length ?? 0) > 0
  const hasUpstream = !!st?.upstream
  const close = (): void => setMenu(null)

  const pull = (m: PullMode): void => {
    close()
    run('git.pull', { mode: m, autostash }, m === 'rebase' ? 'Pull con rebase completado' : 'Pull completado')
  }

  const push = async (): Promise<void> => {
    close()
    const ok = await window.kerbero.confirm({
      message: `¿Enviar la rama ${st?.branch ?? ''} al remoto?`,
      detail: st?.upstream
        ? `${st.ahead} commit(s) por enviar a ${st.upstream}.`
        : 'La rama no tiene upstream: se publicará en origin con el mismo nombre.',
      confirmLabel: 'Push'
    })
    if (ok) run('git.push', undefined, 'Push completado')
  }

  const switchTo = async (b: string): Promise<void> => {
    close()
    let stash = false
    if (dirty > 0) {
      stash = await window.kerbero.confirm({
        message: `Tienes ${dirty} archivo(s) con cambios. ¿Llevarlos a ${b}?`,
        detail:
          'Kerbero los guarda en un stash, cambia de rama y los vuelve a aplicar. Si chocan con la otra rama, quedan con conflictos y el stash se conserva.',
        confirmLabel: 'Guardar, cambiar y reaplicar'
      })
      if (!stash) return
    }
    run('git.switch', { branch: b, autostash: stash }, `Rama ${b}`)
  }

  const openWeb = async (kind: 'repo' | 'branch' | 'compare'): Promise<void> => {
    close()
    try {
      // Sin target: el motor usa la rama principal del remoto (main, master, develop…).
      const url = await rpc<string>('git.webUrl', { projectId: p.id, kind })
      window.open(url, '_blank')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const doUndo = (): void => run('git.undo', undefined, `Deshecho: ${undo.data?.undo ?? ''}`)
  const doRedo = (): void => run('git.redo', undefined, `Rehecho: ${undo.data?.redo ?? ''}`)
  const doFetch = (): void => run('git.fetch', undefined, 'Fetch completado')

  // Acciones pedidas desde fuera (paleta de comandos): mismo handler y mismas condiciones que el botón.
  const intent = useStore((s) => s.gitIntent)
  useEffect(() => {
    if (!intent || intent.projectId !== p.id || intent.intent.kind !== 'action') return
    // Releer del store: en StrictMode el efecto puede repetirse con el mismo pedido ya atendido.
    if (useStore.getState().gitIntent?.n !== intent.n) return
    if (Date.now() - intent.at > INTENT_TTL) return void useStore.setState({ gitIntent: null })
    const it = intent.intent
    const known = ['fetch', 'pull', 'push', 'switchBranch', 'review', 'prText', 'undo', 'redo']
    if (!known.includes(it.action)) return // commitFocus y compose son de la caja de commit
    // Se espera a tener el estado, los remotos y lo deshacible para decidir igual que los botones.
    if (!st || !remotes.isFetched || ((it.action === 'undo' || it.action === 'redo') && !undo.isFetched)) return
    useStore.setState({ gitIntent: null })
    const refuse = (why: string): void => toast(why, 'error')
    if (busy && it.action !== 'prText') return refuse('Espera a que termine la operación git en curso.')
    switch (it.action) {
      case 'fetch':
        return hasRemote ? doFetch() : refuse('El proyecto no tiene remotos.')
      case 'pull':
        return hasUpstream ? pull(mode) : refuse('La rama no tiene upstream.')
      case 'push':
        return hasRemote ? void push() : refuse('Agrega un remoto o publica el proyecto primero.')
      case 'review':
        return setAiDialog('review')
      case 'prText':
        return hasRemote ? setAiDialog('pr') : refuse('El proyecto no tiene remotos.')
      case 'undo':
        if (st.opState) return refuse('Termina primero la operación en curso.')
        return undo.data?.undo ? doUndo() : refuse('Nada que deshacer.')
      case 'redo':
        if (st.opState) return refuse('Termina primero la operación en curso.')
        return undo.data?.redo ? doRedo() : refuse('Nada que rehacer.')
      case 'switchBranch': {
        // La paleta puede mandar la rama elegida; sin ella se abre el menú.
        const b = it.kind === "action" ? it.branch : undefined
        if (typeof b !== 'string' || !b) return setMenu('branch')
        if (b === st.branch) return toast(`Ya estás en ${b}`)
        return void switchTo(b)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.n, p.id, !!st, remotes.isFetched, undo.isFetched])

  const split = 'rounded-l-lg rounded-r-none border-r-0'
  const caret = 'rounded-l-none rounded-r-lg px-1.5'

  return (
    <div className="flex flex-col gap-1">
      <div className="relative flex items-center gap-2 font-mono text-[12.5px] font-medium text-ink-2">
        <GitBranch size={14} strokeWidth={2} className="flex-none" />
        <span className="truncate">{st?.branch ?? p.branch ?? 'sin rama'}</span>
        {st?.upstream ? (
          <span className="font-normal text-muted" title={`upstream: ${st.upstream}`}>
            ↑{st.ahead} ↓{st.behind}
          </span>
        ) : (
          st && <span className="font-normal text-muted">sin upstream</span>
        )}
        <span className="flex-1" />

        <Button
          size="sm"
          disabled={busy || !!st?.opState || !undo.data?.undo}
          aria-label="Deshacer"
          title={undo.data?.undo ? `Deshacer: ${undo.data.undo}` : 'Nada que deshacer'}
          onClick={doUndo}
        >
          <Undo2 size={13} />
        </Button>
        <Button
          size="sm"
          disabled={busy || !!st?.opState || !undo.data?.redo}
          aria-label="Rehacer"
          title={undo.data?.redo ? `Rehacer: ${undo.data.redo}` : 'Nada que rehacer'}
          onClick={doRedo}
        >
          <Redo2 size={13} />
        </Button>
        <Button size="sm" disabled={busy || !hasRemote} title="Traer cambios de todos los remotos (sin tocar tu rama)" onClick={doFetch}>
          Fetch
        </Button>

        <div className="relative flex">
          <Button
            size="sm"
            className={split}
            disabled={busy || !hasUpstream}
            title={hasUpstream ? PULL_LABEL[mode] : 'La rama no tiene upstream'}
            onClick={() => pull(mode)}
          >
            Pull
          </Button>
          <Button size="sm" className={caret} disabled={busy || !hasUpstream} aria-label="Opciones de pull" aria-expanded={menu === 'pull'} onClick={() => setMenu(menu === 'pull' ? null : 'pull')}>
            <ChevronDown size={13} />
          </Button>
          <Menu open={menu === 'pull'} onClose={close}>
            {(['ff-only', 'merge', 'rebase'] as PullMode[]).map((m) => (
              <Item key={m} onClick={() => pull(m)}>
                {PULL_LABEL[m]}
                {m === mode && <span className="ml-1.5 text-[11px] text-muted">(por defecto)</span>}
              </Item>
            ))}
            <div className="px-2 pt-1.5 pb-1 text-[11.5px] text-muted">
              {autostash ? 'Tus cambios sin commitear se guardan y reaplican solos.' : 'Sin autostash: el pull falla si hay cambios que chocan.'}{' '}
              Se cambia en Ajustes.
            </div>
          </Menu>
        </div>

        <div className="relative flex">
          <Button
            size="sm"
            className={split}
            disabled={busy || !hasRemote}
            title={hasRemote ? undefined : 'Agrega un remoto o publica el proyecto primero'}
            onClick={() => void push()}
          >
            Push
          </Button>
          {/* El menú se abre también sin remoto: la revisión con IA no lo necesita. */}
          <Button size="sm" className={caret} disabled={busy} aria-label="Opciones de push" aria-expanded={menu === 'push'} onClick={() => setMenu(menu === 'push' ? null : 'push')}>
            <ChevronDown size={13} />
          </Button>
          <Menu open={menu === 'push'} onClose={close}>
            {hasRemote && (
              <>
                <Item onClick={() => void push()}>Push a {st?.upstream ?? 'origin (nuevo upstream)'}</Item>
                <Item
                  onClick={() => {
                    close()
                    setPushDialog(true)
                  }}
                  hint="Otro remoto o rama, -u, tags, force-with-lease"
                >
                  Opciones…
                </Item>
              </>
            )}
            <Item
              onClick={() => {
                close()
                setAiDialog('review')
              }}
              hint="Hallazgos de los commits que aún no están en la base"
            >
              Revisar con IA antes del push…
            </Item>
          </Menu>
        </div>

        <div className="relative">
          <Button size="sm" disabled={busy} aria-expanded={menu === 'branch'} onClick={() => setMenu(menu === 'branch' ? null : 'branch')}>
            Cambiar rama
          </Button>
          <Menu open={menu === 'branch'} onClose={close} width="w-60">
            <div className="max-h-64 overflow-y-auto">
              {(branches.data ?? []).map((b) => (
                <button
                  key={b}
                  type="button"
                  disabled={b === st?.branch}
                  onClick={() => void switchTo(b)}
                  className={`block w-full truncate rounded-md border-0 px-2 py-1.5 text-left font-mono text-[12px] ${
                    b === st?.branch ? 'bg-seg font-semibold opacity-100!' : 'bg-transparent hover:bg-hover'
                  }`}
                >
                  {b}
                </button>
              ))}
              {branches.data?.length === 0 && <div className="px-2 py-1.5 text-[12px] text-muted">Sin ramas</div>}
            </div>
            <div className="my-1 border-t border-line-soft" />
            <Item
              onClick={() => {
                close()
                setPatchDialog(true)
              }}
              hint="Pegar o elegir un .patch y aplicarlo o crear sus commits"
            >
              Aplicar un patch…
            </Item>
          </Menu>
        </div>

        <div className="relative">
          <Button size="sm" disabled={!hasRemote} aria-label="Abrir en el navegador" title="Abrir en GitHub / GitLab" aria-expanded={menu === 'web'} onClick={() => setMenu(menu === 'web' ? null : 'web')}>
            <ExternalLink size={13} />
          </Button>
          <Menu open={menu === 'web'} onClose={close} width="w-56">
            <Item onClick={() => void openWeb('repo')}>Abrir repositorio</Item>
            <Item onClick={() => void openWeb('branch')}>Abrir rama actual</Item>
            <Item onClick={() => void openWeb('compare')}>Comparar con la rama principal</Item>
            <Item
              onClick={() => {
                close()
                setAiDialog('pr')
              }}
            >
              Crear PR con texto de IA…
            </Item>
          </Menu>
        </div>
      </div>
      {p.lastFetchAt && (
        <div className="pl-[22px] text-[11.5px] text-muted">último fetch {fmtAgo(p.lastFetchAt)}</div>
      )}
      {pushDialog && <PushDialog p={p} st={st} onClose={() => setPushDialog(false)} run={run} />}
      {aiDialog === 'review' && <BranchReview p={p} onClose={() => setAiDialog(null)} onOpenFinding={(f) => onOpenFinding?.(f)} />}
      {patchDialog && <ApplyPatchDialog p={p} run={run} onClose={() => setPatchDialog(false)} />}
      {aiDialog === 'pr' && <PrTextDialog p={p} onClose={() => setAiDialog(null)} />}
    </div>
  )
}
