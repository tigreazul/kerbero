import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, Sparkles, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ConflictFile, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { highlightTokens } from '../lib/diff'
import { useStore } from '../lib/store'
import { runInTerminal } from '../lib/terminals'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'

type Props = {
  p: Project
  file: string
  run: RunGit
  busy: boolean
  provider: { id: string; name: string } | null
  model: string | null
}

const KIND_TEXT: Record<string, string> = {
  UU: 'ambos lo modificaron',
  AA: 'ambos lo agregaron',
  UD: 'lo borró quien entra; tú lo modificaste',
  DU: 'lo borraste tú; lo modificó quien entra',
  AU: 'uno lo agregó (de tu lado)',
  UA: 'uno lo agregó (del lado que entra)',
  DD: 'ambos lo borraron'
}
const DELETE_KINDS = new Set(['UD', 'DU', 'DD', 'AU', 'UA'])

// Alto fijo de línea del Resultado: permite calcular el scroll hasta un bloque.
const LINE_PX = 19

// ───────────────────────── bloques de conflicto ─────────────────────────

interface Block {
  /** Offset del primer carácter de la línea <<<<<<<. */
  start: number
  /** Offset justo después de la línea >>>>>>> (incluye su salto de línea). */
  end: number
  /** Línea (0-based) donde empieza el bloque. */
  line: number
  ours: string
  base: string | null
  theirs: string
}

const isOpen = (l: string): boolean => /^<{7}(?: |\r?$)/.test(l)
const isBase = (l: string): boolean => /^\|{7}(?: |\r?$)/.test(l)
const isSep = (l: string): boolean => /^={7}\r?$/.test(l)
const isClose = (l: string): boolean => /^>{7}(?: |\r?$)/.test(l)

/** Busca bloques <<<<<<< … (||||||| …)? ======= … >>>>>>> en el texto. */
function parseBlocks(text: string): Block[] {
  // Líneas con su salto incluido y su offset de inicio.
  const lines: { s: string; at: number }[] = []
  let at = 0
  while (at < text.length) {
    const nl = text.indexOf('\n', at)
    const stop = nl === -1 ? text.length : nl + 1
    lines.push({ s: text.slice(at, stop), at })
    at = stop
  }
  const bare = (i: number): string => lines[i]!.s.replace(/\n$/, '')
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    if (!isOpen(bare(i))) {
      i++
      continue
    }
    const open = i
    let j = i + 1
    let baseAt = -1
    let sepAt = -1
    let closeAt = -1
    for (; j < lines.length; j++) {
      const l = bare(j)
      if (isOpen(l)) break // bloque mal formado: reintenta desde aquí
      if (sepAt === -1 && baseAt === -1 && isBase(l)) baseAt = j
      else if (sepAt === -1 && isSep(l)) sepAt = j
      else if (sepAt !== -1 && isClose(l)) {
        closeAt = j
        break
      }
    }
    if (closeAt === -1) {
      i = j < lines.length && isOpen(bare(j)) ? j : open + 1
      continue
    }
    const join = (a: number, b: number): string => lines.slice(a, b).map((x) => x.s).join('')
    out.push({
      start: lines[open]!.at,
      end: lines[closeAt]!.at + lines[closeAt]!.s.length,
      line: open,
      ours: join(open + 1, baseAt === -1 ? sepAt : baseAt),
      base: baseAt === -1 ? null : join(baseAt + 1, sepAt),
      theirs: join(sepAt + 1, closeAt)
    })
    i = closeAt + 1
  }
  return out
}

/** Mismo criterio que el motor para rechazar un contenido con marcadores. */
const engineRejects = (t: string): boolean => ['<<<<<<< ', '\n=======\n', '>>>>>>> '].every((m) => t.includes(m))

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

// ───────────────────────── columnas de solo lectura ─────────────────────────

const MAX_LINES = 4000

const CodeColumn = memo(function CodeColumn({ title, text, path, missing }: { title: string; text: string | null; path: string; missing: string }) {
  const lines = useMemo(() => {
    if (text == null) return null
    const all = text.split('\n')
    if (all.length > 1 && all[all.length - 1] === '') all.pop()
    return all
  }, [text])
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-line">
      <div className="truncate border-b border-line-soft bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-muted" title={title}>
        {title}
      </div>
      {lines == null ? (
        <div className="px-2.5 py-3 text-[12px] text-muted">{missing}</div>
      ) : (
        <div className="max-h-[260px] overflow-auto bg-code">
          <div className="w-max min-w-full font-mono text-[11.5px] leading-[1.55] text-ink [tab-size:4]">
            {lines.slice(0, MAX_LINES).map((l, i) => (
              <div key={i} className="flex">
                <span className="sticky left-0 w-10 flex-none bg-code pr-2 text-right text-muted select-none">{i + 1}</span>
                <span className="pr-3 whitespace-pre">
                  {highlightTokens(l, path).map((t, k) => (
                    <span key={k} className={t.cls}>
                      {t.text}
                    </span>
                  ))}
                  {l === '' ? ' ' : null}
                </span>
              </div>
            ))}
            {lines.length > MAX_LINES && (
              <div className="px-3 py-1.5 font-sans text-[11.5px] text-muted">… {lines.length - MAX_LINES} líneas más sin mostrar</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})

// ───────────────────────── componente ─────────────────────────

export default function ConflictResolver({ p, file, run, busy, provider, model }: Props) {
  const toast = useStore((s) => s.toast)
  const q = useQuery({
    queryKey: ['git', p.id, 'conflict', file],
    queryFn: () => rpc<ConflictFile>('git.conflictFile', { projectId: p.id, file })
  })
  const c = q.data

  if (q.isLoading) return <div className="flex h-full min-h-0 flex-col p-4 text-[12.5px] text-muted">Cargando conflicto…</div>
  if (q.isError || !c)
    return (
      <div className="flex h-full min-h-0 flex-col p-4">
        <div className="rounded-lg border border-line px-3 py-2.5 text-[12.5px] text-sub">
          <div className="font-medium text-ink">Este archivo ya no está en conflicto</div>
          <div className="mt-1 break-words text-muted">{q.error ? errText(q.error) : 'Sin datos del motor.'}</div>
        </div>
      </div>
    )

  const deletion = DELETE_KINDS.has(c.kind) || c.ours == null || c.theirs == null
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Header c={c} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {deletion ? (
          <DeletionView c={c} run={run} busy={busy} />
        ) : c.binary || c.submodule || c.lossy ? (
          <BinaryView c={c} p={p} run={run} busy={busy} />
        ) : (
          <TextView key={`${p.id}:${file}`} c={c} p={p} run={run} busy={busy} provider={provider} model={model} toast={toast} />
        )}
      </div>
    </div>
  )
}

function Header({ c }: { c: ConflictFile }) {
  return (
    <div className="flex flex-none flex-col gap-1 border-b border-line px-4 py-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-seg px-1.5 py-[1px] font-mono text-[11px] font-semibold text-warn-ink">{c.kind}</span>
        <span className="min-w-0 truncate font-mono text-[13px] font-medium text-ink" title={c.path}>
          {c.path}
        </span>
      </div>
      <div className="text-[12.5px] text-sub">
        Conflicto: {KIND_TEXT[c.kind] ?? 'cambios incompatibles'}
        {c.binary ? ' · archivo binario' : ''}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[12px] text-muted">
        <span>
          Actual (ours): <span className="text-ink-2">{c.oursLabel}</span>
        </span>
        <span>
          Entrante (theirs): <span className="text-ink-2">{c.theirsLabel}</span>
        </span>
      </div>
    </div>
  )
}

function DeletionView({ c, run, busy }: { c: ConflictFile; run: RunGit; busy: boolean }) {
  const side: 'ours' | 'theirs' | null = c.ours != null ? 'ours' : c.theirs != null ? 'theirs' : null
  const label = side === 'ours' ? c.oursLabel : side === 'theirs' ? c.theirsLabel : ''
  const content = side === 'ours' ? c.ours : side === 'theirs' ? c.theirs : null
  const del = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Borrar ${c.path}?`,
      detail: 'El archivo se elimina del repositorio y del disco como resolución del conflicto.',
      confirmLabel: 'Borrarlo',
      danger: true
    })
    if (ok) run('git.resolveConflict', { file: c.path, how: 'delete' }, `${c.path} borrado y marcado como resuelto`)
  }
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="text-[12.5px] text-sub">
        {side ? `Solo existe la versión de ${label}. Decide si conservas el archivo o lo borras.` : 'Ninguno de los dos lados conserva el archivo.'}
      </div>
      <div className="flex flex-wrap gap-2">
        {side && (
          <Button variant="primary" disabled={busy} onClick={() => run('git.resolveConflict', { file: c.path, how: side }, `${c.path} conservado`)}>
            Conservar el archivo (versión {label})
          </Button>
        )}
        <Button variant="danger" disabled={busy} onClick={() => void del()}>
          Borrarlo
        </Button>
      </div>
      {side && !c.binary && <CodeColumn title={`Contenido de ${label}`} text={content} path={c.path} missing="Sin contenido" />}
      {side && c.binary && <div className="text-[12px] text-muted">Archivo binario: no se muestra su contenido.</div>}
    </div>
  )
}

function BinaryView({ c, p, run, busy }: { c: ConflictFile; p: Project; run: RunGit; busy: boolean }) {
  const toast = useStore((s) => s.toast)
  const why = c.submodule
    ? 'Es un submódulo: se resuelve eligiendo el commit de uno de los dos lados.'
    : c.binary
      ? 'Es un archivo binario: no se puede combinar. Elige una de las dos versiones.'
      : 'El archivo no es texto UTF-8 válido: editarlo aquí lo corrompería. Elige un lado, o resuélvelo en una herramienta externa y márcalo como resuelto.'
  const openTool = (): void => {
    runInTerminal(p.id, `git mergetool -- ${shellQuote(c.path)}`, 'mergetool').catch((e: unknown) => toast(errText(e), 'error'))
  }
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="text-[12.5px] text-sub">{why}</div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => run('git.resolveConflict', { file: c.path, how: 'ours' }, `Usada la versión de ${c.oursLabel}`)}>
          Usar la versión de {c.oursLabel}
        </Button>
        <Button disabled={busy} onClick={() => run('git.resolveConflict', { file: c.path, how: 'theirs' }, `Usada la versión de ${c.theirsLabel}`)}>
          Usar la versión de {c.theirsLabel}
        </Button>
        {c.lossy && !c.binary && !c.submodule && (
          <>
            <Button disabled={busy} onClick={openTool}>
              <ExternalLink size={14} aria-hidden />
              Abrir en herramienta externa
            </Button>
            <Button disabled={busy} onClick={() => run('git.resolveConflict', { file: c.path, how: 'mark' }, `${c.path} marcado como resuelto`)}>
              Ya lo resolví: marcar resuelto
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

type Pick = 'ours' | 'theirs' | 'ours-theirs' | 'theirs-ours'

function TextView({
  c,
  p,
  run,
  busy,
  provider,
  model,
  toast
}: Omit<Props, 'file'> & { c: ConflictFile; toast: (text: string, kind?: 'ok' | 'error') => void }) {
  // Se edita con saltos \n; si el archivo usa CRLF, se restaura al guardar.
  const raw = c.worktree ?? c.ours ?? ''
  // Finales de línea al guardar: los del archivo en disco si son uniformes (ya filtrados por
  // eol/autocrlf); si están mezclados (un lado LF y otro CRLF), los de tu versión (ours).
  const nl = (raw.match(/\n/g) ?? []).length
  const crnl = (raw.match(/\r\n/g) ?? []).length
  const crlf = crnl === 0 ? false : crnl === nl ? true : (c.ours ?? '').includes('\r\n')
  const disk = raw.replace(/\r\n/g, '\n')
  const [text, setText] = useState(disk)
  const textRef = useRef(text)
  textRef.current = text
  // Último contenido de disco conocido: si cambia (p. ej. tras mergetool) y no hay ediciones, se sincroniza.
  const lastDisk = useRef(disk)
  const [diskChanged, setDiskChanged] = useState(false)
  useEffect(() => {
    if (disk === lastDisk.current) return
    const prev = lastDisk.current
    lastDisk.current = disk
    if (textRef.current === prev) setText(disk)
    else setDiskChanged(true)
  }, [disk])

  const [showSides, setShowSides] = useState(true)
  const [cur, setCur] = useState(0)
  const [aiNote, setAiNote] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const blocks = useMemo(() => parseBlocks(text), [text])
  const n = blocks.length
  const idx = Math.min(cur, Math.max(0, n - 1))
  const block = n ? blocks[idx]! : null

  // Selecciona el bloque i en el textarea y lo lleva a la vista.
  const goTo = (i: number, source = text): void => {
    const bs = parseBlocks(source)
    if (!bs.length) return
    const k = ((i % bs.length) + bs.length) % bs.length
    setCur(k)
    const b = bs[k]!
    requestAnimationFrame(() => {
      const el = ta.current
      if (!el) return
      el.focus()
      el.setSelectionRange(b.start, b.end)
      el.scrollTop = Math.max(0, b.line * LINE_PX - 48)
    })
  }

  const pick = (how: Pick): void => {
    if (!block) return
    const rep = how === 'ours' ? block.ours : how === 'theirs' ? block.theirs : how === 'ours-theirs' ? block.ours + block.theirs : block.theirs + block.ours
    const next = text.slice(0, block.start) + rep + text.slice(block.end)
    setText(next)
    goTo(idx, next)
  }

  // ── IA: la respuesta se ignora si se canceló (el motor no se puede interrumpir).
  const aiToken = useRef(0)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiSecs, setAiSecs] = useState(0)
  useEffect(() => {
    if (!aiBusy) return
    const t0 = Date.now()
    setAiSecs(0)
    const h = window.setInterval(() => setAiSecs(Math.floor((Date.now() - t0) / 1000)), 1000)
    return () => window.clearInterval(h)
  }, [aiBusy])
  useEffect(
    () => () => {
      aiToken.current++
    },
    []
  )
  const propose = async (): Promise<void> => {
    if (!provider) return
    if (text !== disk) {
      const ok = await window.kerbero.confirm({
        message: '¿Reemplazar el Resultado con la propuesta de la IA?',
        detail: 'Perderás las ediciones que hiciste en el Resultado (el archivo en disco no cambia).',
        confirmLabel: 'Proponer con IA'
      })
      if (!ok) return
    }
    const token = ++aiToken.current
    setAiBusy(true)
    try {
      const out = await rpc<string>('ai.resolveConflict', { projectId: p.id, file: c.path, provider: provider.id, model })
      if (token !== aiToken.current) return
      setText(out)
      setAiNote(true)
      setCur(0)
      toast('Propuesta lista: revísala antes de guardar')
    } catch (e) {
      if (token === aiToken.current) toast(errText(e), 'error')
    } finally {
      if (token === aiToken.current) setAiBusy(false)
    }
  }
  const cancelAi = (): void => {
    aiToken.current++
    setAiBusy(false)
  }

  const takeAll = async (how: 'ours' | 'theirs'): Promise<void> => {
    const label = how === 'ours' ? c.oursLabel : c.theirsLabel
    const ok = await window.kerbero.confirm({
      message: `¿Usar todo de ${label}?`,
      detail: `${c.path} queda igual a la versión de ${label} y se marca como resuelto. Se descartan los cambios del otro lado y las ediciones del Resultado.`,
      confirmLabel: how === 'ours' ? 'Usar todo lo actual' : 'Usar todo lo entrante',
      danger: true
    })
    if (ok) run('git.resolveConflict', { file: c.path, how }, `${c.path} resuelto con ${label}`)
  }

  const openTool = (): void => {
    runInTerminal(p.id, `git mergetool -- ${shellQuote(c.path)}`, 'mergetool').catch((e: unknown) => toast(errText(e), 'error'))
  }

  const blocked = n > 0 || engineRejects(text)
  const save = (): void => {
    if (blocked) return
    // «mark» deja el archivo de disco tal cual: solo si el Resultado es exactamente ese archivo.
    if (c.worktree != null && text === disk) run('git.resolveConflict', { file: c.path, how: 'mark' }, `${c.path} marcado como resuelto`)
    else
      run(
        'git.resolveConflict',
        { file: c.path, how: 'content', content: crlf ? text.replace(/\r?\n/g, '\r\n') : text },
        `${c.path} guardado y marcado como resuelto`
      )
  }

  const lineCount = useMemo(() => text.split('\n').length, [text])

  return (
    <div className="flex flex-col gap-4 p-4">
      {/* Versiones de cada lado */}
      <div>
        <button
          type="button"
          onClick={() => setShowSides((v) => !v)}
          aria-expanded={showSides}
          className="mb-2 flex items-center gap-1 border-0 bg-transparent p-0 text-[12.5px] font-medium text-muted hover:text-ink"
        >
          {showSides ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
          Versiones de cada lado
        </button>
        {showSides && (
          <div className="flex gap-2">
            <CodeColumn title={`Actual · ${c.oursLabel}`} text={c.ours} path={c.path} missing="No existe en este lado" />
            <CodeColumn title="Base común" text={c.base} path={c.path} missing="Sin base común (ambos lo crearon)" />
            <CodeColumn title={`Entrante · ${c.theirsLabel}`} text={c.theirs} path={c.path} missing="No existe en este lado" />
          </div>
        )}
      </div>

      {/* Navegación de bloques */}
      <div className="flex flex-col gap-2 rounded-lg border border-line px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {n > 0 ? (
            <>
              <span className="text-[12.5px] font-medium text-ink">
                Conflicto {idx + 1} de {n}
              </span>
              <span className="rounded bg-seg px-1.5 py-[1px] text-[11px] font-medium text-warn-ink">
                {n} {n === 1 ? 'pendiente' : 'pendientes'}
              </span>
              <span className="ml-auto flex gap-1">
                <Button size="sm" aria-label="Conflicto anterior" onClick={() => goTo(idx - 1)}>
                  <ChevronLeft size={14} aria-hidden />
                </Button>
                <Button size="sm" aria-label="Conflicto siguiente" onClick={() => goTo(idx + 1)}>
                  <ChevronRight size={14} aria-hidden />
                </Button>
              </span>
            </>
          ) : (
            <span className="rounded bg-ok-bg px-2 py-[2px] text-[12px] font-medium text-ok">Sin bloques en conflicto</span>
          )}
        </div>
        {block && (
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" disabled={aiBusy} onClick={() => pick('ours')} title={c.oursLabel}>
              Tomar actual
            </Button>
            <Button size="sm" disabled={aiBusy} onClick={() => pick('theirs')} title={c.theirsLabel}>
              Tomar entrante
            </Button>
            <Button size="sm" disabled={aiBusy} onClick={() => pick('ours-theirs')}>
              Ambos (actual primero)
            </Button>
            <Button size="sm" disabled={aiBusy} onClick={() => pick('theirs-ours')}>
              Ambos (entrante primero)
            </Button>
          </div>
        )}
      </div>

      {/* Resultado */}
      <div className="flex flex-col">
        <SectionLabel
          right={
            text !== disk ? (
              <button
                type="button"
                onClick={() => {
                  setText(disk)
                  setAiNote(false)
                  setDiskChanged(false)
                }}
                className="border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
              >
                Restaurar desde disco
              </button>
            ) : undefined
          }
        >
          Resultado
        </SectionLabel>
        {aiNote && (
          <div className="mb-2 flex items-start gap-2 rounded-lg border border-warn px-3 py-2 text-[12.5px] text-warn-ink">
            <Sparkles size={14} className="mt-[2px] flex-none" aria-hidden />
            <span className="flex-1">Propuesta de {provider?.name ?? 'la IA'}: revísala con cuidado antes de guardar. No se guardó nada todavía.</span>
            <button type="button" aria-label="Cerrar aviso" onClick={() => setAiNote(false)} className="border-0 bg-transparent p-0 text-warn-ink">
              <X size={14} aria-hidden />
            </button>
          </div>
        )}
        {diskChanged && (
          <div className="mb-2 flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-[12.5px] text-sub">
            <span className="flex-1">El archivo cambió en disco mientras editabas.</span>
            <Button
              size="sm"
              onClick={() => {
                setText(disk)
                setDiskChanged(false)
                setAiNote(false)
              }}
            >
              Recargar desde disco
            </Button>
            <button type="button" aria-label="Cerrar aviso" onClick={() => setDiskChanged(false)} className="border-0 bg-transparent p-0 text-muted">
              <X size={14} aria-hidden />
            </button>
          </div>
        )}
        <textarea
          ref={ta}
          value={text}
          onChange={(e) => setText(e.target.value)}
          readOnly={aiBusy}
          spellCheck={false}
          wrap="off"
          aria-label={`Resultado de ${c.path}`}
          rows={Math.min(28, Math.max(12, lineCount + 1))}
          style={{ lineHeight: `${LINE_PX}px` }}
          className="w-full resize-y rounded-[10px] border border-line-strong bg-code px-3 py-2 font-mono text-[12.5px] whitespace-pre text-ink outline-none [tab-size:4] focus:border-muted"
        />
      </div>

      {/* Acciones globales */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || aiBusy} onClick={() => void takeAll('ours')}>
            Usar todo lo actual
          </Button>
          <Button disabled={busy || aiBusy} onClick={() => void takeAll('theirs')}>
            Usar todo lo entrante
          </Button>
          {provider &&
            (aiBusy ? (
              <Button onClick={cancelAi}>
                <X size={14} aria-hidden />
                Cancelar IA ({aiSecs} s)
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => void propose()}>
                <Sparkles size={14} aria-hidden />
                Proponer con IA
              </Button>
            ))}
          <Button onClick={openTool}>
            <ExternalLink size={14} aria-hidden />
            Abrir en herramienta externa
          </Button>
        </div>
        {aiBusy && (
          <div className="text-[12px] text-muted">
            {provider?.name} está resolviendo el archivo; puede tardar alrededor de un minuto. Si cancelas, la respuesta se ignora.
          </div>
        )}
        <div className="flex items-center gap-3">
          <Button variant="primary" disabled={busy || blocked || aiBusy} onClick={save}>
            Guardar y marcar resuelto
          </Button>
          {blocked && (
            <span className="text-[12px] text-muted">
              {n > 0 ? `Quedan ${n} ${n === 1 ? 'bloque' : 'bloques'} con marcadores.` : 'El Resultado todavía tiene marcadores de conflicto.'}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
