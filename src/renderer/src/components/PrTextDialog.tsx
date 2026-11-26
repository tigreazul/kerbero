import { Copy, ExternalLink, Sparkles } from 'lucide-react'
import { useState } from 'react'
import type { AiPrText, Project } from '@shared/types'
import { useAiJob } from '../lib/ai'
import { useProvider } from '../lib/queries'
import { useStore } from '../lib/store'
import { AiBusy, RangeBar, useBranchRange } from './BranchReview'
import Modal from './Modal'
import { Button } from './ui'

/** Tope práctico de una URL que abre el navegador (las más largas se cortan o fallan). */
const MAX_URL = 7500
const enc = encodeURIComponent

/**
 * URL para abrir el PR prellenado. Si no cabe, se recorta el cuerpo (y `cut` lo indica);
 * en hostings no reconocidos se abre la página tal cual (`prefill` false).
 */
export function prUrl(url: string, title: string, body: string): { href: string; cut: boolean; prefill: boolean } {
  let make: ((b: string) => string) | null = null
  const gl = url.indexOf('/-/compare/')
  if (gl >= 0) {
    const repo = url.slice(0, gl)
    const [into = '', head = ''] = url.slice(gl + '/-/compare/'.length).split('...')
    make = (b) =>
      `${repo}/-/merge_requests/new?${enc('merge_request[source_branch]')}=${enc(head)}&${enc('merge_request[target_branch]')}=${enc(into)}` +
      `&${enc('merge_request[title]')}=${enc(title)}&${enc('merge_request[description]')}=${enc(b)}`
  } else if (url.includes('/compare/') && !url.includes('/branches/compare/')) {
    make = (b) => `${url}?expand=1&title=${enc(title)}&body=${enc(b)}`
  }
  if (!make) return { href: url, cut: false, prefill: false }
  let href = make(body)
  if (href.length <= MAX_URL) return { href, cut: false, prefill: true }
  // Recorta por caracteres hasta que la URL codificada quepa.
  const note = '\n\n…(recortado: el cuerpo completo está en el portapapeles)'
  // Sin partir un par sustituto (emoji): encodeURIComponent fallaría con uno suelto.
  const head = (n: number): string => {
    const c = body.charCodeAt(n - 1)
    return body.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n)
  }
  let lo = 0
  let hi = body.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (make(head(mid) + note).length <= MAX_URL) lo = mid
    else hi = mid - 1
  }
  href = make(head(lo) + note)
  return { href, cut: true, prefill: true }
}

/** Título y cuerpo del PR generados con IA, editables, con atajos para copiarlos o abrir el PR. */
export default function PrTextDialog({ p, onClose }: { p: Project; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const { provider, model } = useProvider()
  const r = useBranchRange(p, 'main')
  const job = useAiJob<AiPrText>()
  const [res, setRes] = useState<AiPrText | null>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const range = r.q.data

  const generate = async (): Promise<void> => {
    if (!provider || !range) return
    const out = await job.run('ai.prText', { projectId: p.id, provider: provider.id, model, base: range.base })
    if (!out) return
    setRes(out)
    setTitle(out.title)
    setBody(out.body)
  }

  const copy = async (text: string, what: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text)
      toast(`${what} copiado`)
      return true
    } catch {
      toast('No se pudo copiar al portapapeles', 'error')
      return false
    }
  }

  const openPr = async (): Promise<void> => {
    if (!res?.url) return
    const { href, cut, prefill } = prUrl(res.url, title, body)
    if (!prefill || cut) {
      try {
        await navigator.clipboard.writeText(body)
        toast(cut ? 'El cuerpo era largo: se recortó en la web y se copió completo al portapapeles' : 'Cuerpo copiado: pégalo en la página del PR')
      } catch {
        toast('No se pudo copiar el cuerpo al portapapeles', 'error')
      }
    }
    // El proceso principal manda los enlaces http(s) al navegador del sistema.
    window.open(href, '_blank')
  }

  const field =
    'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-ink outline-none placeholder:text-muted focus:border-focus'

  return (
    <Modal label="Texto del PR con IA" onClose={onClose} width={720}>
      <div className="text-[17px] font-semibold tracking-tight">Crear PR con texto de IA</div>
      <RangeBar r={r} verb="Describir" disabled={job.busy} />

      {!provider ? (
        <div className="rounded-lg bg-seg px-3 py-2.5 text-[12.5px] text-sub">
          No hay un proveedor de IA disponible. Instala Claude Code, Codex u Ollama para generar el texto.
        </div>
      ) : range?.commits === 0 ? (
        <div className="rounded-lg bg-seg px-3 py-2.5 text-[12.5px] text-sub">No hay commits por publicar respecto a la base.</div>
      ) : job.busy ? (
        <AiBusy label={`Escribiendo con ${provider.name}`} secs={job.secs} onCancel={job.cancel} />
      ) : (
        <div className="flex justify-end">
          <Button variant="primary" disabled={!range} onClick={() => void generate()}>
            <Sparkles size={13} aria-hidden /> {res ? 'Generar de nuevo' : `Generar con ${provider.name}`}
          </Button>
        </div>
      )}

      {job.error && (
        <div role="alert" className="rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">
          <div className="font-medium">No se pudo generar el texto</div>
          <div className="selectable mt-1 font-mono text-[11.5px] whitespace-pre-wrap">{job.error}</div>
        </div>
      )}

      {res && (
        <>
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
            Título
            <input value={title} onChange={(e) => setTitle(e.target.value)} className={`${field} text-[13px]`} />
          </label>
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-muted">
            Cuerpo (markdown)
            <textarea
              value={body}
              rows={14}
              spellCheck={false}
              onChange={(e) => setBody(e.target.value)}
              className={`${field} min-h-[260px] resize-y bg-code font-mono text-[12px] leading-[1.5]`}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!title.trim()} onClick={() => void copy(title, 'Título')}>
              <Copy size={12} aria-hidden /> Copiar título
            </Button>
            <Button size="sm" disabled={!body.trim()} onClick={() => void copy(body, 'Cuerpo')}>
              <Copy size={12} aria-hidden /> Copiar cuerpo
            </Button>
            <span className="flex-1" />
            {res.url && (
              <Button size="sm" variant="primary" disabled={!title.trim()} onClick={() => void openPr()}>
                <ExternalLink size={12} aria-hidden /> Abrir PR en la web
              </Button>
            )}
          </div>
          {!res.url && <div className="text-[11.5px] text-muted">No se reconoce el hosting del remoto: copia el texto y crea el PR a mano.</div>}
        </>
      )}

      <div className="text-[11.5px] text-muted">La creación directa del PR desde Kerbero (gh / glab) llega en la Fase 8.</div>
      <div className="flex justify-end">
        <Button onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  )
}
