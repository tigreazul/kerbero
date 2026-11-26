import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Loader2, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ComposePlan, ComposeUnit, ComposeUnits, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useAiJob } from '../lib/ai'
import { usePatchProject, useProvider } from '../lib/queries'
import { useStore } from '../lib/store'
import Modal from './Modal'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

interface Draft {
  key: number
  message: string
  units: string[]
}

let keySeq = 0
const newDraft = (message = '', units: string[] = []): Draft => ({ key: ++keySeq, message, units })

/** Vista previa del hunk: + en verde, - en rojo (como el diff de cambios). */
function Preview({ text }: { text: string }) {
  const lines = text.split('\n')
  return (
    <pre className="selectable m-0 max-h-64 overflow-auto rounded-md bg-code px-3 py-2 font-mono text-[11.5px] leading-[1.55]">
      {text.trim()
        ? lines.map((l, i) => (
            <div
              key={i}
              className={
                l.startsWith('+') && !l.startsWith('+++')
                  ? 'text-ok'
                  : l.startsWith('-') && !l.startsWith('---')
                    ? 'text-danger'
                    : l.startsWith('@@')
                      ? 'text-link'
                      : 'text-sub'
              }
            >
              {l || ' '}
            </div>
          ))
        : 'Sin vista previa de texto'}
    </pre>
  )
}

/** Una unidad (hunk o archivo) con su selector de destino y vista previa desplegable. */
function UnitRow({
  u,
  at,
  plan,
  move,
  disabled
}: {
  u: ComposeUnit
  at: number
  plan: Draft[]
  move: (id: string, to: number) => void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <li className="rounded-lg border border-line bg-card">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? `Ocultar vista previa de ${u.file}` : `Ver vista previa de ${u.file}`}
          onClick={() => setOpen(!open)}
          className="flex size-5 flex-none items-center justify-center rounded border-0 bg-transparent text-muted hover:bg-hover"
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[12px] text-ink" title={u.file}>
            {u.file}
          </div>
          <div className="truncate font-mono text-[11px] text-muted" title={u.label}>
            {u.label}
          </div>
        </div>
        <span className="flex-none font-mono text-[11.5px]">
          <span className="text-ok">+{u.added}</span> <span className="text-danger">−{u.removed}</span>
        </span>
        <select
          aria-label={`Mover ${u.file} a`}
          value={at}
          disabled={disabled}
          onChange={(e) => move(u.id, Number(e.target.value))}
          className="max-w-[180px] flex-none rounded-md border border-line-strong bg-card px-1.5 py-[3px] text-[12px] text-ink outline-none focus:border-focus"
        >
          {plan.map((c, i) => (
            <option key={c.key} value={i}>
              {`Commit ${i + 1}${c.message.trim() ? `: ${c.message.split('\n')[0]!.slice(0, 40)}` : ''}`}
            </option>
          ))}
          <option value={-1}>Sin asignar</option>
        </select>
      </div>
      {open && (
        <div className="border-t border-line px-2 py-2">
          <Preview text={u.preview} />
        </div>
      )}
    </li>
  )
}

/** Divide los cambios sin commitear en varios commits (a mano o con un plan de IA). */
export default function CommitComposer({ p, busy, onClose }: { p: Project; run: RunGit; busy: boolean; onClose: () => void }) {
  const { provider, model } = useProvider()
  const qc = useQueryClient()
  const patch = usePatchProject()
  const toast = useStore((s) => s.toast)
  const ai = useAiJob<ComposePlan>()
  const q = useQuery({
    queryKey: ['git', p.id, 'composeUnits'],
    queryFn: () => rpc<ComposeUnits>('git.composeUnits', { projectId: p.id }),
    gcTime: 0
  })
  const [data, setData] = useState<ComposeUnits | null>(null)
  const [plan, setPlan] = useState<Draft[]>(() => [newDraft()])
  const [notice, setNotice] = useState<string | null>(null)
  const [applying, setApplying] = useState<string | null>(null)

  // Las unidades vienen de la consulta; al recargar, se descartan las asignaciones que ya no existen.
  useEffect(() => {
    if (!q.data) return
    if (data && data.fingerprint !== q.data.fingerprint && !applying) {
      setNotice('Los cambios del proyecto cambiaron: se recargaron las unidades.')
    }
    setData(q.data)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data])

  const units = data?.units ?? []
  const ids = new Set(units.map((u) => u.id))
  useEffect(() => {
    setPlan((cur) => {
      const next = cur.map((c) => ({ ...c, units: c.units.filter((id) => ids.has(id)) }))
      return next.some((c, i) => c.units.length !== cur[i]!.units.length) ? next : cur
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.fingerprint])


  const order = new Map(units.map((u, i) => [u.id, i]))
  const where = new Map<string, number>()
  plan.forEach((c, i) => c.units.forEach((id) => where.set(id, i)))
  const unassigned = units.filter((u) => !where.has(u.id))
  const byId = new Map(units.map((u) => [u.id, u]))

  const move = (id: string, to: number): void =>
    setPlan((cur) =>
      cur.map((c, i) => {
        const rest = c.units.filter((x) => x !== id)
        if (i !== to) return rest.length === c.units.length ? c : { ...c, units: rest }
        return { ...c, units: [...rest, id].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)) }
      })
    )
  const shift = (i: number, d: -1 | 1): void =>
    setPlan((cur) => {
      const j = i + d
      if (j < 0 || j >= cur.length) return cur
      const next = [...cur]
      ;[next[i], next[j]] = [next[j]!, next[i]!]
      return next
    })
  const remove = (i: number): void => setPlan((cur) => (cur.length > 1 ? cur.filter((_, k) => k !== i) : [newDraft()]))
  const setMessage = (i: number, message: string): void => setPlan((cur) => cur.map((c, k) => (k === i ? { ...c, message } : c)))

  const propose = async (): Promise<void> => {
    if (!provider) return
    setNotice(null)
    const r = await ai.run('ai.composeCommits', { projectId: p.id, provider: provider.id, model })
    if (!r) return
    const known = new Set(r.units.map((u) => u.id))
    if (data && r.fingerprint !== data.fingerprint) {
      setNotice('Los cambios del proyecto cambiaron desde que se abrió esta ventana: se recargaron las unidades con el plan de la IA.')
    }
    setData({ fingerprint: r.fingerprint, units: r.units, excluded: r.excluded })
    const drafts = r.commits.map((c) => newDraft(c.message, c.units.filter((id) => known.has(id))))
    setPlan(drafts.length ? drafts : [newDraft()])
  }

  const filled = plan.filter((c) => c.units.length)
  const missingMsg = filled.some((c) => !c.message.trim())
  const canApply = !!data && filled.length > 0 && !missingMsg && !busy && !ai.busy && !applying && !q.isFetching

  const apply = async (): Promise<void> => {
    if (!data) return
    const n = filled.length
    const ok = await window.kerbero.confirm({
      message: `¿Crear ${n} commit${n === 1 ? '' : 's'}?`,
      detail: `Se crearán ${n} commit${n === 1 ? '' : 's'} en ${p.branch ?? 'la rama actual'}. Tu árbol de trabajo no cambia; lo no asignado queda sin commitear. No corre hooks de git. Se puede deshacer con Deshacer.`,
      confirmLabel: `Crear ${n} commit${n === 1 ? '' : 's'}`
    })
    if (!ok) return
    setApplying(data.fingerprint)
    try {
      // Llamada directa: el resultado decide si se cierra (con un error el plan se conserva).
      const r = await rpc<{ output: string; project: Project }>('git.composeApply', {
        projectId: p.id,
        fingerprint: data.fingerprint,
        commits: filled.map((c) => ({ message: c.message.trim(), units: c.units }))
      })
      patch(r.project)
      toast(r.output)
      void qc.invalidateQueries({ queryKey: ['git', p.id] })
      onClose()
    } catch (e) {
      toast(errText(e), 'error')
      setApplying(null)
      void q.refetch()
    }
  }

  const excluded = data?.excluded ?? []
  const n = filled.length

  return (
    <Modal label="Dividir en commits" onClose={onClose} width={980}>
      <div className="flex min-h-[min(80vh,820px)] flex-col gap-3">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-[15px] font-semibold text-ink">Dividir en commits</h2>
            <p className="m-0 mt-0.5 text-[12.5px] text-sub">
              Reparte los cambios sin commitear en varios commits. Lo que dejes sin asignar queda sin commitear.
            </p>
          </div>
          <button
            type="button"
            aria-label="Cerrar"
            onClick={onClose}
            className="flex size-7 flex-none items-center justify-center rounded-md border-0 bg-transparent text-muted hover:bg-hover"
          >
            <X size={16} aria-hidden />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {ai.busy ? (
            <>
              <span className="flex items-center gap-2 text-[12.5px] text-sub" role="status">
                <Loader2 size={14} className="animate-spin" aria-hidden /> Proponiendo con {provider?.name}… ({ai.secs} s)
              </span>
              <Button size="sm" onClick={ai.cancel}>
                Cancelar
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={!provider || !units.length || busy || !!applying}
              title={provider ? `Pedir a ${provider.name} un plan de commits` : 'No hay ningún proveedor de IA disponible'}
              onClick={() => void propose()}
            >
              <Sparkles size={13} aria-hidden />
              {provider ? `Proponer con ${provider.name}` : 'Proponer con IA'}
            </Button>
          )}
          <Button size="sm" disabled={ai.busy} onClick={() => setPlan((cur) => [...cur, newDraft()])}>
            <Plus size={13} aria-hidden /> Agregar commit
          </Button>
          {!provider && <span className="text-[12px] text-muted">No hay proveedor de IA disponible: arma el plan a mano.</span>}
        </div>

        {ai.error && (
          <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
            La IA no pudo proponer un plan: {ai.error}
          </div>
        )}
        {notice && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-[12.5px] text-warn-ink">
            <AlertTriangle size={14} className="mt-0.5 flex-none" aria-hidden />
            <span className="flex-1">{notice}</span>
            <button type="button" aria-label="Descartar aviso" onClick={() => setNotice(null)} className="border-0 bg-transparent text-muted">
              <X size={13} aria-hidden />
            </button>
          </div>
        )}
        {excluded.length > 0 && (
          <div className="rounded-lg border border-line bg-panel px-3 py-2 text-[12.5px] text-warn-ink">
            <div className="flex items-center gap-2 font-medium">
              <AlertTriangle size={14} aria-hidden /> No se pueden incluir (submódulos o repos anidados):
            </div>
            <ul className="m-0 mt-1 list-none p-0 font-mono text-[11.5px] text-sub">
              {excluded.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {q.isLoading ? (
            <div className="flex items-center gap-2 text-[12.5px] text-sub">
              <Loader2 size={14} className="animate-spin" aria-hidden /> Cargando los cambios…
            </div>
          ) : q.isError && !data ? (
            <div role="alert" className="text-[12.5px] text-danger">
              No se pudieron leer los cambios: {errText(q.error)}
            </div>
          ) : !units.length ? (
            <div className="text-[12.5px] text-sub">No hay cambios sin commitear para dividir.</div>
          ) : (
            <div className="flex flex-col gap-3">
              <ol className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Commits del plan">
                {plan.map((c, i) => {
                  const noMsg = c.units.length > 0 && !c.message.trim()
                  return (
                    <li key={c.key} className="flex flex-col gap-2 rounded-xl border border-line bg-panel p-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className="flex-1 text-[12px] font-semibold text-muted">
                          Commit {i + 1} · {c.units.length} {c.units.length === 1 ? 'unidad' : 'unidades'}
                        </span>
                        <Button size="sm" aria-label={`Subir commit ${i + 1}`} disabled={i === 0} onClick={() => shift(i, -1)}>
                          <ArrowUp size={13} aria-hidden />
                        </Button>
                        <Button size="sm" aria-label={`Bajar commit ${i + 1}`} disabled={i === plan.length - 1} onClick={() => shift(i, 1)}>
                          <ArrowDown size={13} aria-hidden />
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={`Quitar commit ${i + 1} (sus unidades quedan sin asignar)`}
                          title="Quitar (sus unidades quedan sin asignar)"
                          onClick={() => remove(i)}
                        >
                          <Trash2 size={13} aria-hidden />
                        </Button>
                      </div>
                      <textarea
                        aria-label={`Mensaje del commit ${i + 1}`}
                        aria-invalid={noMsg || undefined}
                        rows={2}
                        value={c.message}
                        onChange={(e) => setMessage(i, e.target.value)}
                        placeholder="feat: describe este commit"
                        className={`w-full resize-y rounded-[10px] border bg-card px-3 py-2 font-mono text-[12.5px] leading-normal text-ink outline-none placeholder:text-muted focus:border-focus ${noMsg ? 'border-danger' : 'border-line-strong'}`}
                      />
                      {noMsg && <div className="text-[11.5px] text-danger">Falta el mensaje.</div>}
                      {c.units.length ? (
                        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                          {c.units.map((id) => {
                            const u = byId.get(id)
                            return u ? <UnitRow key={id} u={u} at={i} plan={plan} move={move} disabled={ai.busy} /> : null
                          })}
                        </ul>
                      ) : (
                        <div className="text-[12px] text-muted">Sin unidades: asígnale cambios desde «Sin asignar».</div>
                      )}
                    </li>
                  )
                })}
              </ol>

              <section aria-label="Sin asignar" className="flex flex-col gap-2 rounded-xl border border-dashed border-line p-2.5">
                <div className="text-[12px] font-semibold text-muted">
                  Sin asignar (quedan sin commitear) · {unassigned.length}
                </div>
                {unassigned.length ? (
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {unassigned.map((u) => (
                      <UnitRow key={u.id} u={u} at={-1} plan={plan} move={move} disabled={ai.busy} />
                    ))}
                  </ul>
                ) : (
                  <div className="text-[12px] text-muted">Todo está asignado.</div>
                )}
              </section>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-line pt-3">
          <span className="flex-1 text-[12px] text-muted">
            {missingMsg
              ? 'Cada commit con cambios necesita un mensaje.'
              : n
                ? `${n} commit${n === 1 ? '' : 's'} · ${units.length - unassigned.length} de ${units.length} unidades asignadas`
                : 'Asigna al menos una unidad a un commit.'}
          </span>
          <Button onClick={onClose}>Cancelar</Button>
          <Button variant="primary" disabled={!canApply} onClick={() => void apply()}>
            {applying ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
            {applying ? 'Creando…' : `Crear ${n} commit${n === 1 ? '' : 's'}`}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
