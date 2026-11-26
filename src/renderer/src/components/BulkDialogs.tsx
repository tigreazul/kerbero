import { AlertTriangle } from 'lucide-react'
import { useId, useState } from 'react'
import type { Project } from '@shared/types'
import Modal from './Modal'
import { Button } from './ui'

const field =
  'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

/** Validación básica de nombre de rama; devuelve el motivo o null si vale. */
function branchError(name: string): string | null {
  if (!name) return null
  if (/\s/.test(name)) return 'Sin espacios.'
  if (name.startsWith('-')) return 'No puede empezar con «-».'
  if (name.includes('..') || /[~^:?*[\\]/.test(name)) return 'Contiene caracteres no permitidos (.. ~ ^ : ? * [ \\).'
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return 'Terminación no válida.'
  return null
}

/** Diálogo «Rama por tarea»: crea o cambia a la misma rama en varios repos. */
export function BulkBranchDialog({
  projects,
  onClose,
  onConfirm
}: {
  projects: Project[]
  onClose: () => void
  onConfirm: (name: string, base: string) => void
}) {
  const [name, setName] = useState('')
  const [base, setBase] = useState('')
  const nameId = useId()
  const baseId = useId()
  const errId = useId()
  const n = name.trim()
  const err = branchError(n)
  const baseErr = base.trim() ? branchError(base.trim()) : null
  const active = projects.filter((p) => !p.opState)
  const ok = !!n && !err && !baseErr && active.length > 0

  const submit = (): void => {
    if (ok) onConfirm(n, base.trim())
  }

  return (
    <Modal label="Rama por tarea" onClose={onClose}>
      <div className="text-[15px] font-semibold text-ink">Rama por tarea</div>
      <p className="m-0 text-[12.5px] text-sub">
        Si la rama ya existe en un repo, se cambia a ella; si no, se crea. Se omiten los repos con una operación en curso.
      </p>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor={nameId} className="text-[12px] font-medium text-sub">
            Nombre de la rama
          </label>
          <input
            id={nameId}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="feature/mi-tarea"
            spellCheck={false}
            aria-invalid={!!err}
            aria-describedby={err ? errId : undefined}
            className={`${field} font-mono`}
          />
          {err && (
            <span id={errId} role="alert" className="text-[12px] text-danger">
              {err}
            </span>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={baseId} className="text-[12px] font-medium text-sub">
            Base (opcional)
          </label>
          <input
            id={baseId}
            value={base}
            onChange={(e) => setBase(e.target.value)}
            placeholder="vacío = rama actual de cada repo"
            spellCheck={false}
            aria-invalid={!!baseErr}
            className={`${field} font-mono`}
          />
          {baseErr && <span className="text-[12px] text-danger">{baseErr}</span>}
          <span className="text-[11.5px] text-muted">Solo se usa al crear la rama; si ya existe, se cambia a ella sin tocarla.</span>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-sub">Proyectos afectados ({active.length})</span>
          <ul className="m-0 max-h-[240px] list-none overflow-y-auto rounded-xl border border-line p-0">
            {projects.map((p) => (
              <li
                key={p.id}
                className={`flex items-center gap-3 border-b border-line-soft px-3 py-[7px] text-[12.5px] last:border-b-0 ${p.opState ? 'text-muted' : ''}`}
              >
                <span className="min-w-0 flex-1 truncate font-semibold" title={p.path}>
                  {p.name}
                </span>
                <span className="flex-none font-mono text-[12px] text-sub">{p.branch ?? 'sin rama'}</span>
                {p.opState && <span className="flex-none text-[12px] text-danger">{p.opState} en curso · se omitirá</span>}
              </li>
            ))}
          </ul>
        </div>

        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" disabled={!ok}>
            {n ? `Cambiar a ${n} en ${active.length}` : 'Crear o cambiar rama'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/** Motivo por el que un proyecto no entra en el commit en lote, o null si puede. */
function commitBlock(p: Project): string | null {
  if (p.opState) return `${p.opState} en curso`
  if (p.dirtyCount === 0) return 'sin cambios'
  return null
}

/** Diálogo «Commit en lote»: mismo mensaje en varios repos, sin push. */
export function BulkCommitDialog({
  projects,
  onClose,
  onConfirm
}: {
  projects: Project[]
  onClose: () => void
  onConfirm: (message: string, list: Project[]) => void
}) {
  const [message, setMessage] = useState('')
  const [include, setInclude] = useState<Record<number, boolean>>(() =>
    Object.fromEntries(projects.filter((p) => !commitBlock(p)).map((p) => [p.id, true]))
  )
  const msgId = useId()
  const chosen = projects.filter((p) => !commitBlock(p) && include[p.id])
  const msg = message.trim()
  const ok = !!msg && chosen.length > 0

  return (
    <Modal label="Commit en lote" onClose={onClose} width={580}>
      <div className="text-[15px] font-semibold text-ink">Commit en lote</div>
      <div role="note" className="flex items-start gap-2 rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-warn-ink">
        <AlertTriangle size={14} className="mt-[2px] flex-none" aria-hidden />
        <span>Se commitea TODO lo pendiente de cada repo (incluye archivos nuevos). No se hace push.</span>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={msgId} className="text-[12px] font-medium text-sub">
          Mensaje del commit
        </label>
        <textarea
          id={msgId}
          autoFocus
          rows={3}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ok) {
              e.preventDefault()
              onConfirm(msg, chosen)
            }
          }}
          placeholder="Mensaje (obligatorio)"
          aria-required="true"
          className={`${field} resize-y`}
        />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-sub">
          Repos incluidos ({chosen.length} de {projects.length})
        </span>
        <ul className="m-0 max-h-[260px] list-none overflow-y-auto rounded-xl border border-line p-0">
          {projects.map((p) => {
            const why = commitBlock(p)
            return (
              <li key={p.id} className="border-b border-line-soft last:border-b-0">
                <label
                  className={`flex items-center gap-3 px-3 py-[7px] text-[12.5px] ${why ? 'cursor-not-allowed text-muted' : 'cursor-pointer'}`}
                >
                  <input
                    type="checkbox"
                    disabled={!!why}
                    checked={!why && !!include[p.id]}
                    onChange={() => setInclude({ ...include, [p.id]: !include[p.id] })}
                    className="flex-none accent-ink"
                  />
                  <span className="min-w-0 flex-1 truncate font-semibold" title={p.path}>
                    {p.name}
                  </span>
                  <span className="flex-none font-mono text-[12px] text-sub">{p.branch ?? 'sin rama'}</span>
                  {why ? (
                    <span className="w-[130px] flex-none text-right text-[12px]">{why}</span>
                  ) : (
                    <span className="w-[130px] flex-none text-right font-mono text-[12px] text-warn-ink">
                      {p.dirtyCount} archivo{p.dirtyCount === 1 ? '' : 's'}
                    </span>
                  )}
                </label>
              </li>
            )
          })}
        </ul>
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" disabled={!ok} onClick={() => onConfirm(msg, chosen)}>
          {`Commitear en ${chosen.length}`}
        </Button>
      </div>
    </Modal>
  )
}
