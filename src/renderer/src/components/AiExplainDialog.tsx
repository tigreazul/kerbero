import { useQuery } from '@tanstack/react-query'
import { Copy, Loader2, RotateCw, Sparkles, X } from 'lucide-react'
import { useEffect, useState, type KeyboardEvent } from 'react'
import type { AiExplain, AiRange, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useAiJob } from '../lib/ai'
import { useProvider } from '../lib/queries'
import { useStore } from '../lib/store'
import Modal from './Modal'
import { Button } from './ui'

export type AiExplainTarget = { kind: 'commit'; rev: string; title?: string } | { kind: 'branch'; head: string; base?: string }

const field =
  'min-w-0 flex-1 rounded-lg border border-line-strong bg-card px-2.5 py-[6px] font-mono text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

const isSha = (s: string): boolean => /^[0-9a-f]{7,64}$/i.test(s)

/** Explica con IA qué hace un commit o una rama (respecto a su base). */
export default function AiExplainDialog({ p, target, onClose }: { p: Project; target: AiExplainTarget; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const { provider, model } = useProvider()
  const job = useAiJob<AiExplain>()
  const [text, setText] = useState<string | null>(null)

  const branch = target.kind === 'branch' ? target : null
  const [base, setBase] = useState<string | undefined>(branch?.base || undefined)
  const [baseDraft, setBaseDraft] = useState(branch?.base ?? '')

  const range = useQuery({
    queryKey: ['git', p.id, 'aiRange', branch?.head ?? '', base ?? ''],
    queryFn: () => rpc<AiRange>('git.aiRange', { projectId: p.id, head: branch!.head, prefer: 'main', ...(base ? { base } : {}) }),
    enabled: !!branch,
    retry: false
  })

  // Al conocer la base por defecto, se muestra en el campo para poder editarla.
  useEffect(() => {
    if (range.data && !base) setBaseDraft(range.data.base)
  }, [range.data, base])

  const noCommits = !!branch && range.data?.commits === 0
  const canRun = !!provider && !job.busy && (!branch || (!!range.data && !noCommits))

  const explain = async (): Promise<void> => {
    if (!provider) return
    const params: Record<string, unknown> = { projectId: p.id, provider: provider.id, model }
    if (target.kind === 'commit') params.rev = target.rev
    else {
      params.head = target.head
      const b = range.data?.base ?? base
      if (b) params.base = b
    }
    const out = await job.run('ai.explain', params)
    if (out) setText(out.text.trim())
  }

  // Un commit se explica solo al abrir. El timeout evita lanzarlo dos veces con StrictMode.
  useEffect(() => {
    if (target.kind !== 'commit' || !provider) return
    const h = window.setTimeout(() => void explain(), 0)
    return () => window.clearTimeout(h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyBase = (): void => {
    const v = baseDraft.trim()
    if (v === (base ?? range.data?.base ?? '')) return
    setBase(v || undefined)
    setText(null)
    job.setError(null)
  }

  const onBaseKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      applyBase()
    }
  }

  const copy = async (): Promise<void> => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      toast('Explicación copiada')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const label = target.kind === 'commit' ? `Explicar commit ${isSha(target.rev) ? target.rev.slice(0, 7) : target.rev}` : `Explicar rama ${target.head}`

  return (
    <Modal label={label} onClose={onClose} width={620}>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-2 text-[17px] font-semibold tracking-tight">
            <Sparkles size={16} aria-hidden className="flex-none text-sub" />
            {target.kind === 'commit' ? (
              <span className="truncate">
                Explicar commit <span className="font-mono">{isSha(target.rev) ? target.rev.slice(0, 7) : target.rev}</span>
              </span>
            ) : (
              <span className="truncate">
                Explicar rama <span className="font-mono">{target.head}</span>
              </span>
            )}
          </div>
          {target.kind === 'commit' && target.title && (
            <div className="truncate text-[12.5px] text-sub" title={target.title}>
              {target.title}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label="Cerrar"
          onClick={onClose}
          className="flex-none rounded-md border-0 bg-transparent p-1 text-muted hover:bg-hover hover:text-ink"
        >
          <X size={16} />
        </button>
      </div>

      {branch && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel px-3 py-2.5 text-[12.5px]">
          {range.isLoading ? (
            <div className="flex items-center gap-2 text-sub">
              <Loader2 size={14} className="animate-spin" aria-hidden /> Calculando el rango…
            </div>
          ) : range.isError ? (
            <div className="text-danger">No se pudo calcular el rango: {errText(range.error)}</div>
          ) : range.data ? (
            <div className="text-ink">
              {range.data.commits === 0 ? (
                <>
                  <span className="font-mono">{range.data.head}</span> no tiene commits propios respecto a <span className="font-mono">{range.data.base}</span>.
                </>
              ) : (
                <>
                  {range.data.commits} {range.data.commits === 1 ? 'commit' : 'commits'} de <span className="font-mono">{range.data.head}</span> respecto a{' '}
                  <span className="font-mono">{range.data.base}</span>
                </>
              )}
            </div>
          ) : null}
          <div className="flex items-center gap-1.5">
            <label htmlFor="ai-explain-base" className="flex-none text-[12px] text-muted">
              Base
            </label>
            <input
              id="ai-explain-base"
              className={field}
              value={baseDraft}
              placeholder="Rama remota o principal"
              spellCheck={false}
              disabled={job.busy}
              onChange={(e) => setBaseDraft(e.target.value)}
              onKeyDown={onBaseKey}
            />
            <Button size="sm" disabled={job.busy || baseDraft.trim() === (base ?? range.data?.base ?? '')} onClick={applyBase}>
              Aplicar
            </Button>
          </div>
        </div>
      )}

      {!provider && (
        <div className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
          No hay ningún proveedor de IA disponible. Instala o configura Claude, Codex u Ollama para usar esta función.
        </div>
      )}

      {job.busy && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2.5 text-[12.5px] text-sub">
          <Loader2 size={14} className="animate-spin" aria-hidden />
          <span className="flex-1">
            Generando la explicación… ({job.secs} s)
          </span>
          <Button size="sm" onClick={job.cancel}>
            Cancelar
          </Button>
        </div>
      )}

      {job.error && !job.busy && (
        <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap text-danger">
          {job.error}
        </div>
      )}

      {text !== null && !job.busy && (
        <div
          aria-label="Explicación"
          className="max-h-[50vh] overflow-y-auto rounded-lg border border-line bg-code px-3.5 py-3 text-[13px] leading-relaxed whitespace-pre-wrap text-ink select-text"
        >
          {text || 'La IA no devolvió ninguna explicación.'}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        {provider && <span className="mr-auto text-[11.5px] text-muted">Con {provider.name}{model ? ` · ${model}` : ''}</span>}
        {text && !job.busy && (
          <Button onClick={() => void copy()}>
            <Copy size={13} /> Copiar
          </Button>
        )}
        <Button onClick={onClose}>Cerrar</Button>
        {text !== null || job.error ? (
          <Button variant="primary" disabled={!canRun} onClick={() => void explain()}>
            <RotateCw size={13} /> Regenerar
          </Button>
        ) : (
          <Button variant="primary" disabled={!canRun} onClick={() => void explain()}>
            <Sparkles size={13} /> Explicar con {provider?.name ?? 'IA'}
          </Button>
        )}
      </div>
    </Modal>
  )
}
