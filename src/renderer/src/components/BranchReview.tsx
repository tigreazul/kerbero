import { useQuery } from '@tanstack/react-query'
import { CheckCircle2, Loader2, Sparkles } from 'lucide-react'
import { useState } from 'react'
import type { AiRange, AiReview, Project, ReviewFinding } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useAiJob } from '../lib/ai'
import { useProvider } from '../lib/queries'
import Modal from './Modal'
import { Button } from './ui'

export type OpenFinding = (f: { base: string; head: string; file: string; line: number | null }) => void

const field =
  'min-w-0 flex-1 rounded-lg border border-line-strong bg-card px-2.5 py-[6px] font-mono text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

/** Rango de la rama (git.aiRange) con base editable. Compartido con el diálogo de PR. */
/**
 * Rango de la rama actual. `prefer: 'main'` compara con la rama principal (explicar o describir
 * un PR); sin él, con lo que falta publicar (su rama remota).
 */
export function useBranchRange(p: Project, prefer?: 'main') {
  const [base, setBase] = useState('')
  const [baseIn, setBaseIn] = useState('')
  const q = useQuery({
    queryKey: ['git', p.id, 'aiRange', base, prefer ?? ''],
    queryFn: () => rpc<AiRange>('git.aiRange', { projectId: p.id, ...(base ? { base } : {}), ...(prefer ? { prefer } : {}) }),
    retry: false
  })
  const apply = (): void => setBase(baseIn.trim())
  return { q, base, baseIn, setBaseIn, apply }
}

/** Línea "N commits de HEAD respecto a BASE" con el campo para cambiar la base. */
export function RangeBar({ r, verb, disabled }: { r: ReturnType<typeof useBranchRange>; verb: string; disabled?: boolean }) {
  const d = r.q.data
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel px-3 py-2.5 text-[12.5px]">
      {r.q.isLoading ? (
        <div className="flex items-center gap-2 text-sub">
          <Loader2 size={13} className="animate-spin" aria-hidden /> Calculando el rango…
        </div>
      ) : r.q.isError ? (
        <div role="alert" className="text-danger">
          No se pudo calcular el rango: {errText(r.q.error)}
        </div>
      ) : d ? (
        <div className="text-ink">
          {verb} {d.commits} {d.commits === 1 ? 'commit' : 'commits'} de <span className="font-mono">{d.head}</span> respecto a{' '}
          <span className="font-mono">{d.base}</span>
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <label htmlFor={`ai-base-${verb}`} className="flex-none text-[12px] font-medium text-muted">
          Base
        </label>
        <input
          id={`ai-base-${verb}`}
          value={r.baseIn}
          spellCheck={false}
          disabled={disabled}
          placeholder={d?.base ?? 'rama remota o principal'}
          onChange={(e) => r.setBaseIn(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && r.apply()}
          className={field}
        />
        <Button size="sm" disabled={disabled || r.baseIn.trim() === r.base} onClick={r.apply}>
          Cambiar
        </Button>
      </div>
    </div>
  )
}

/** Indicador de trabajo de IA en curso: segundos y Cancelar. */
export function AiBusy({ label, secs, onCancel }: { label: string; secs: number; onCancel: () => void }) {
  return (
    <div role="status" className="flex items-center gap-2 text-[12.5px] text-sub">
      <Loader2 size={14} className="animate-spin" aria-hidden />
      <span>
        {label}… ({secs} s)
      </span>
      <span className="flex-1" />
      <Button size="sm" onClick={onCancel}>
        Cancelar
      </Button>
    </div>
  )
}

const SEV: { key: ReviewFinding['severity']; label: string; cls: string; dot: string }[] = [
  { key: 'alta', label: 'Alta', cls: 'text-danger', dot: 'bg-danger' },
  { key: 'media', label: 'Media', cls: 'text-warn-ink', dot: 'bg-warn' },
  { key: 'baja', label: 'Baja', cls: 'text-muted', dot: 'bg-muted' }
]

/** Revisión de código con IA de los commits de la rama que aún no están en la base. */
export default function BranchReview({ p, onClose, onOpenFinding }: { p: Project; onClose: () => void; onOpenFinding: OpenFinding }) {
  const { provider, model } = useProvider()
  const r = useBranchRange(p)
  const job = useAiJob<AiReview>()
  const [res, setRes] = useState<AiReview | null>(null)
  const range = r.q.data
  const none = range?.commits === 0

  const review = async (): Promise<void> => {
    if (!provider || !range) return
    setRes(null)
    const out = await job.run('ai.review', { projectId: p.id, provider: provider.id, model, base: range.base })
    if (out) setRes(out)
  }

  const open = (f: ReviewFinding): void => {
    if (!res) return
    onOpenFinding({ base: res.range.mergeBase, head: res.range.head, file: f.file, line: f.line })
    onClose()
  }

  return (
    <Modal label="Revisar la rama con IA" onClose={onClose} width={760}>
      <div className="text-[17px] font-semibold tracking-tight">Revisar con IA antes del push</div>
      <RangeBar r={r} verb="Revisar" disabled={job.busy} />

      {!provider ? (
        <div className="rounded-lg bg-seg px-3 py-2.5 text-[12.5px] text-sub">
          No hay un proveedor de IA disponible. Instala Claude Code, Codex u Ollama para revisar la rama.
        </div>
      ) : none ? (
        <div className="rounded-lg bg-seg px-3 py-2.5 text-[12.5px] text-sub">No hay commits por publicar.</div>
      ) : job.busy ? (
        <AiBusy label={`Revisando con ${provider.name}`} secs={job.secs} onCancel={job.cancel} />
      ) : (
        <div className="flex justify-end">
          <Button variant="primary" disabled={!range} onClick={() => void review()}>
            <Sparkles size={13} aria-hidden /> {res ? 'Revisar de nuevo' : `Revisar con ${provider.name}`}
          </Button>
        </div>
      )}

      {job.error && (
        <div role="alert" className="rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">
          <div className="font-medium">La revisión falló</div>
          <div className="selectable mt-1 font-mono text-[11.5px] whitespace-pre-wrap">{job.error}</div>
        </div>
      )}

      {res && (
        <div className="flex flex-col gap-3">
          {res.summary && <p className="selectable m-0 text-[13px] whitespace-pre-wrap text-ink">{res.summary}</p>}
          {res.dropped.length > 0 && (
            <div className="rounded-lg border border-line bg-panel px-3 py-2 text-[12px] text-warn-ink">
              No se revisaron {res.dropped.length} {res.dropped.length === 1 ? 'archivo' : 'archivos'} por tamaño:{' '}
              <span className="font-mono">{res.dropped.join(', ')}</span>
            </div>
          )}
          {res.findings.length === 0 ? (
            <div className="flex items-center gap-2 rounded-lg bg-ok-bg px-3 py-2.5 text-[12.5px] text-ok">
              <CheckCircle2 size={15} aria-hidden /> Sin hallazgos: la revisión no encontró problemas.
            </div>
          ) : (
            SEV.map((s) => {
              const list = res.findings.filter((f) => f.severity === s.key)
              if (!list.length) return null
              return (
                <section key={s.key} aria-label={`Severidad ${s.label.toLowerCase()}`} className="flex flex-col gap-1">
                  <div className={`flex items-center gap-1.5 text-[12px] font-semibold ${s.cls}`}>
                    <span className={`size-2 rounded-full ${s.dot}`} aria-hidden />
                    {s.label} · {list.length}
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {list.map((f, i) => (
                      <li key={`${f.file}:${f.line ?? ''}:${i}`}>
                        <button
                          type="button"
                          onClick={() => open(f)}
                          title="Abrir el diff en esta línea"
                          className="block w-full rounded-lg border border-line bg-card px-3 py-2 text-left hover:bg-hover"
                        >
                          <div className={`font-mono text-[12px] ${s.cls}`}>
                            {f.file}
                            {f.line != null && `:${f.line}`}
                          </div>
                          <div className="mt-0.5 text-[12.5px] whitespace-pre-wrap text-ink">{f.note}</div>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })
          )}
        </div>
      )}

      <div className="flex justify-end">
        <Button onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  )
}
