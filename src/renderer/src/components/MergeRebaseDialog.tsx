import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Check, FastForward, Loader2 } from 'lucide-react'
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { MergePrediction, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

const field =
  'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

// ───────────────────────── piezas comunes ─────────────────────────

/** Modal fijo con overlay: clic fuera o Escape cierran. */
function Shell({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-full w-full max-w-[540px] flex-col gap-3.5 overflow-y-auto rounded-2xl bg-card p-[22px] shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        {children}
      </div>
    </div>
  )
}

const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono">{children}</span>

/** Resultado de git.predict: qué pasaría al fusionar `rev` en la rama actual. */
function Prediction({ p, rev, approx }: { p: Project; rev: string; approx?: boolean }) {
  const q = useQuery({
    queryKey: ['git', p.id, 'predict', rev],
    queryFn: () => rpc<MergePrediction>('git.predict', { projectId: p.id, rev }),
    enabled: !!rev
  })
  const note = approx ? <div className="text-[11.5px] text-muted">Predicción aproximada: se calcula como si fuera un merge.</div> : null
  let body: ReactNode
  if (q.isLoading) {
    body = (
      <div className="flex items-center gap-2 text-sub">
        <Loader2 size={14} className="animate-spin" aria-hidden /> Calculando el resultado…
      </div>
    )
  } else if (q.isError) {
    body = <div className="text-danger">No se pudo predecir el resultado: {errText(q.error)}</div>
  } else if (q.data) {
    const d = q.data
    if (d.upToDate) {
      body = (
        <div className="flex items-center gap-2 text-sub">
          <Check size={14} aria-hidden /> Ya está incluido: no hay nada que fusionar
        </div>
      )
    } else if (d.fastForward) {
      body = (
        <div className="flex items-center gap-2 text-ok">
          <FastForward size={14} aria-hidden /> Avance rápido posible (sin commit de merge)
        </div>
      )
    } else if (d.clean) {
      body = (
        <div className="flex items-center gap-2 text-ok">
          <Check size={14} aria-hidden /> Sin conflictos previstos
        </div>
      )
    } else {
      body = (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-warn-ink">
            <AlertTriangle size={14} aria-hidden /> Habrá conflictos en {d.files.length} archivo(s)
          </div>
          {d.files.length > 0 && (
            <ul className="max-h-32 overflow-y-auto rounded-md bg-code px-2.5 py-1.5 font-mono text-[11.5px] text-ink">
              {d.files.map((f) => (
                <li key={f} className="truncate" title={f}>
                  {f}
                </li>
              ))}
            </ul>
          )}
        </div>
      )
    }
  }
  const tone =
    q.data && !q.data.upToDate && !q.data.fastForward && !q.data.clean
      ? 'border-warn bg-card'
      : q.data && (q.data.fastForward || q.data.clean) && !q.data.upToDate
        ? 'border-ok-line bg-ok-bg'
        : 'border-line bg-surface'
  return (
    <div className={`flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-[12.5px] ${tone}`}>
      {body}
      {note}
    </div>
  )
}

function Check2({ checked, onChange, disabled, children }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className={`flex items-center gap-2 text-[12.5px] text-ink ${disabled ? 'opacity-50' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="accent-ink" />
      {children}
    </label>
  )
}

// ───────────────────────── merge ─────────────────────────

type MergeMode = 'ff' | 'no-ff' | 'ff-only' | 'squash'

const MERGE_MODES: { mode: MergeMode; label: string; hint: string }[] = [
  { mode: 'ff', label: 'Normal', hint: 'Avanza si puede, si no crea merge.' },
  { mode: 'no-ff', label: 'Con commit de merge (--no-ff)', hint: 'Siempre crea commit de merge.' },
  { mode: 'ff-only', label: 'Solo avance rápido (--ff-only)', hint: 'Solo si es avance rápido.' },
  { mode: 'squash', label: 'Aplastar (--squash)', hint: 'Trae los cambios preparados sin commit de merge.' }
]

export function MergeDialog({ p, target, current, run, onClose }: { p: Project; target: string; current: string | null; run: RunGit; onClose: () => void }) {
  const name = useId()
  const [mode, setMode] = useState<MergeMode>('ff')
  const [noCommit, setNoCommit] = useState(false)
  const [message, setMessage] = useState('')
  const pred = useQuery({
    queryKey: ['git', p.id, 'predict', target],
    queryFn: () => rpc<MergePrediction>('git.predict', { projectId: p.id, rev: target }),
    enabled: !!target
  })
  const upToDate = pred.data?.upToDate ?? false
  const squash = mode === 'squash'
  const into = current ?? 'HEAD'
  const submit = (): void => {
    if (upToDate) return
    const msg = message.trim()
    onClose()
    run(
      'git.merge',
      { rev: target, mode, noCommit: squash ? false : noCommit, ...(msg && !squash ? { message: msg } : {}) },
      squash ? `Cambios de ${target} preparados (squash)` : noCommit ? `${target} fusionada sin commit` : `${target} fusionada en ${into}`
    )
  }
  return (
    <Shell label={`Fusionar ${target} en ${into}`} onClose={onClose}>
      <div className="text-[17px] font-semibold tracking-tight">
        Fusionar <Mono>{target}</Mono> en <Mono>{into}</Mono>
      </div>
      <Prediction p={p} rev={target} />
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-[12.5px] font-medium text-muted">Modo</legend>
        {MERGE_MODES.map((m, i) => (
          <label key={m.mode} className="flex items-start gap-2.5 rounded-lg px-1 py-1 hover:bg-hover">
            <input
              type="radio"
              name={name}
              autoFocus={i === 0}
              checked={mode === m.mode}
              onChange={() => setMode(m.mode)}
              className="mt-[3px] accent-ink"
            />
            <span className="flex flex-col">
              <span className="text-[13px] font-medium text-ink">{m.label}</span>
              <span className="text-[12px] text-sub">{m.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <Check2 checked={!squash && noCommit} disabled={squash} onChange={setNoCommit}>
        No crear el commit todavía
      </Check2>
      <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
        Mensaje (opcional)
        <input
          value={message}
          disabled={squash}
          placeholder={`Merge ${target}`}
          spellCheck={false}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
          className={`${field} font-normal ${squash ? 'opacity-50' : ''}`}
        />
      </label>
      <div className="text-[12px] text-sub">Si hay conflictos, quedarán para resolver en Cambios.</div>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" disabled={upToDate} onClick={submit}>
          Fusionar
        </Button>
      </div>
    </Shell>
  )
}

// ───────────────────────── rebase ─────────────────────────

export function RebaseDialog({
  p,
  onto,
  current,
  run,
  onClose,
  mode = 'rebase'
}: {
  p: Project
  onto: string
  current: string | null
  run: RunGit
  onClose: () => void
  mode?: 'rebase' | 'onto'
}) {
  const branch = current ?? 'HEAD'
  const [autostash, setAutostash] = useState(true)
  const [updateRefs, setUpdateRefs] = useState(false)
  const [newBase, setNewBase] = useState(onto)
  const [upstream, setUpstream] = useState('')
  const listId = useId()
  const branches = useQuery({
    queryKey: ['git', p.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: p.id }),
    enabled: mode === 'onto'
  })
  const isOnto = mode === 'onto'
  const nb = newBase.trim()
  const up = upstream.trim()
  const can = isOnto ? !!nb && !!up : !!onto

  const submit = async (): Promise<void> => {
    if (!can) return
    const ok = await window.kerbero.confirm(
      isOnto
        ? {
            message: `¿Mover los commits de ${branch} posteriores a ${up} encima de ${nb}?`,
            detail: 'Se reescriben esos commits. Si ya estaban publicados tendrás que forzar el push. Antes se guarda un respaldo en refs/kerbero/backup.',
            confirmLabel: 'Rebase',
            danger: true
          }
        : {
            message: `¿Rebase de ${branch} sobre ${onto}?`,
            detail: 'Se reescriben tus commits encima de la nueva base. Si ya estaban publicados tendrás que forzar el push. Antes se guarda un respaldo en refs/kerbero/backup.',
            confirmLabel: 'Rebase',
            danger: true
          }
    )
    if (!ok) return
    onClose()
    if (isOnto) run('git.rebaseOnto', { newBase: nb, upstream: up }, `${branch} movida sobre ${nb} (respaldo en refs/kerbero/backup)`)
    else run('git.rebase', { onto, autostash, updateRefs }, `${branch} rebasada sobre ${onto} (respaldo en refs/kerbero/backup)`)
  }
  const onEnter = (e: KeyboardEvent): void => {
    if (e.key === 'Enter') void submit()
  }

  const title = isOnto ? `Rebase --onto de ${branch}` : `Rebase de ${branch} sobre ${onto}`
  return (
    <Shell label={title} onClose={onClose}>
      <div className="text-[17px] font-semibold tracking-tight">
        {isOnto ? (
          <>
            Rebase <Mono>--onto</Mono> de <Mono>{branch}</Mono>
          </>
        ) : (
          <>
            Rebase de <Mono>{branch}</Mono> sobre <Mono>{onto}</Mono>
          </>
        )}
      </div>

      {isOnto ? (
        <>
          <div className="text-[12.5px] text-sub">
            Mueve los commits de tu rama posteriores a <Mono>{up || '<upstream>'}</Mono> encima de <Mono>{nb || '<nueva base>'}</Mono>.
          </div>
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
            Nueva base
            <input
              autoFocus
              list={listId}
              value={newBase}
              spellCheck={false}
              onChange={(e) => setNewBase(e.target.value)}
              onKeyDown={onEnter}
              className={`${field} font-mono font-normal`}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
            Desde (excluido)
            <input
              list={listId}
              value={upstream}
              placeholder="rama, tag o commit"
              spellCheck={false}
              onChange={(e) => setUpstream(e.target.value)}
              onKeyDown={onEnter}
              className={`${field} font-mono font-normal`}
            />
          </label>
          <datalist id={listId}>
            {(branches.data ?? []).map((b) => (
              <option key={b} value={b} />
            ))}
          </datalist>
        </>
      ) : (
        <>
          <div className="text-[12.5px] text-sub">
            Reescribe tus commits encima de <Mono>{onto}</Mono>. Si ya estaban publicados, habrá que forzar el push.
          </div>
          <Prediction p={p} rev={onto} approx />
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[12.5px] text-ink">
              <input autoFocus type="checkbox" checked={autostash} onChange={(e) => setAutostash(e.target.checked)} className="accent-ink" />
              Guardar y reaplicar cambios sin commitear (autostash)
            </label>
            <Check2 checked={updateRefs} onChange={setUpdateRefs}>
              Mover también ramas apiladas (<Mono>--update-refs</Mono>)
            </Check2>
          </div>
        </>
      )}

      <div className="text-[12px] text-sub">Antes de empezar se guarda un respaldo en refs/kerbero/backup. Si hay conflictos, quedarán para resolver en Cambios.</div>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" disabled={!can} onClick={() => void submit()}>
          Rebase
        </Button>
      </div>
    </Shell>
  )
}
