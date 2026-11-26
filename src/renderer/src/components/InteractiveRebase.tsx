import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, GripVertical, X } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as RPointerEvent
} from 'react'
import type { PlanCommit, Project, TodoAction, TodoItem } from '@shared/types'
import { errText, rpc } from '../lib/api'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'

type Props = { p: Project; base: string; run: RunGit; onClose: () => void }

/** Fila editable del plan. `msg` es el mensaje para reword. */
type Row = PlanCommit & { action: TodoAction; msg: string }

/** Grupo de la historia resultante: un pick/reword y los squash/fixup que recibe. */
type Group = { head: Row; melds: Row[]; hasSquash: boolean; sig: string }

const ACTIONS: { value: TodoAction; label: string; key: string }[] = [
  { value: 'pick', label: 'usar', key: 'p' },
  { value: 'reword', label: 'cambiar mensaje', key: 'r' },
  { value: 'squash', label: 'unir con el anterior (combina mensajes)', key: 's' },
  { value: 'fixup', label: 'unir con el anterior (descarta este mensaje)', key: 'f' },
  { value: 'drop', label: 'quitar', key: 'd' }
]
const BY_KEY: Record<string, TodoAction> = Object.fromEntries(ACTIONS.map((a) => [a.key, a.value]))

const isMeld = (a: TodoAction): boolean => a === 'squash' || a === 'fixup'
const firstLine = (s: string): string => s.split('\n')[0]?.trim() ?? ''

/** Agrupa las filas que quedan (sin drop). Un squash/fixup sin cabeza previa queda fuera. */
function buildGroups(rows: Row[]): Group[] {
  const groups: Group[] = []
  for (const r of rows) {
    if (r.action === 'drop') continue
    if (isMeld(r.action)) {
      const g = groups[groups.length - 1]
      if (!g) continue
      g.melds.push(r)
      if (r.action === 'squash') g.hasSquash = true
    } else {
      groups.push({ head: r, melds: [], hasSquash: false, sig: '' })
    }
  }
  for (const g of groups) g.sig = [g.head.hash, ...g.melds.map((m) => `${m.action}:${m.hash}`)].join(',')
  return groups
}

/** Commits fuera de su lugar: total menos la subsecuencia creciente más larga de índices originales. */
function movedCount(order: number[]): number {
  const tails: number[] = []
  for (const x of order) {
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (tails[m]! < x) lo = m + 1
      else hi = m
    }
    tails[lo] = x
  }
  return order.length - tails.length
}

/** Mensaje combinado por defecto: cabeza + squashes (los fixup descartan su mensaje). */
function defaultCombined(g: Group): string {
  const head = g.head.action === 'reword' ? g.head.msg : g.head.message
  return [head, ...g.melds.filter((m) => m.action === 'squash').map((m) => m.message)]
    .map((m) => m.trim())
    .filter(Boolean)
    .join('\n\n')
}

export default function InteractiveRebase({ p, base, run, onClose }: Props) {
  const plan = useQuery({
    queryKey: ['git', p.id, 'rebasePlan', base],
    queryFn: () => rpc<PlanCommit[]>('git.rebasePlan', { projectId: p.id, base }),
    refetchOnWindowFocus: false,
    gcTime: 0
  })

  const [rows, setRows] = useState<Row[] | null>(null)
  // Mensajes combinados editados, por cabeza de grupo; valen solo mientras el grupo no cambie.
  const [combined, setCombined] = useState<Record<string, { sig: string; text: string }>>({})
  const [focused, setFocused] = useState(0)
  const [dragging, setDragging] = useState<string | null>(null)
  const rowEls = useRef(new Map<string, HTMLLIElement>())
  const wantFocus = useRef(false)

  useEffect(() => {
    if (plan.data && rows === null) setRows(plan.data.map((c) => ({ ...c, action: 'pick', msg: c.message })))
  }, [plan.data, rows])

  const hashes = useMemo(() => (plan.data ?? []).map((c) => c.hash), [plan.data])
  const pub = useQuery({
    queryKey: ['git', p.id, 'published', hashes.join(',')],
    queryFn: () => rpc<boolean>('git.published', { projectId: p.id, revs: hashes }),
    enabled: hashes.length > 0
  })
  const published = pub.data ?? false

  const list = rows ?? []
  const groups = useMemo(() => buildGroups(list), [list])
  const groupOf = useMemo(() => {
    const m = new Map<string, Group>()
    for (const g of groups) m.set(g.head.hash, g)
    return m
  }, [groups])
  const combinedText = (g: Group): string => {
    const o = combined[g.head.hash]
    return o && o.sig === g.sig ? o.text : defaultCombined(g)
  }

  // ── validaciones y resumen ──
  const firstKept = list.find((r) => r.action !== 'drop')
  const badFirst = firstKept && isMeld(firstKept.action) ? firstKept.hash : null
  const allDropped = list.length > 0 && !firstKept
  const emptyMsg =
    groups.some((g) => g.hasSquash && !combinedText(g).trim()) ||
    groups.some((g) => !g.hasSquash && g.head.action === 'reword' && !g.head.msg.trim())
  const original = plan.data ?? []
  const stats = {
    moved: movedCount(list.map((r) => original.findIndex((c) => c.hash === r.hash))),
    melded: list.filter((r) => isMeld(r.action)).length,
    dropped: list.filter((r) => r.action === 'drop').length,
    reworded: list.filter((r) => r.action === 'reword').length
  }
  const editedMsg = list.some((r) => r.msg !== r.message) || Object.keys(combined).length > 0
  const changed = stats.moved + stats.melded + stats.dropped + stats.reworded > 0 || editedMsg
  const can = !!rows && changed && !badFirst && !allDropped && !emptyMsg && !pub.isLoading

  // ── edición ──
  const setAction = (hash: string, action: TodoAction): void =>
    setRows((rs) => rs && rs.map((r) => (r.hash === hash ? { ...r, action } : r)))
  const setMsg = (hash: string, msg: string): void =>
    setRows((rs) => rs && rs.map((r) => (r.hash === hash ? { ...r, msg } : r)))
  // Mueve por hash (el índice se resuelve sobre el estado vigente, no sobre el del último render).
  const move = useCallback((hash: string, to: number, focus = false): void => {
    if (to < 0 || to >= (rows?.length ?? 0)) return
    setRows((rs) => {
      if (!rs) return rs
      const from = rs.findIndex((r) => r.hash === hash)
      if (from < 0 || from === to) return rs
      const next = rs.slice()
      const [it] = next.splice(from, 1)
      next.splice(to, 0, it!)
      return next
    })
    setFocused(to)
    if (focus) wantFocus.current = true
  }, [rows?.length])

  // Al cargar, enfoca la primera fila para que los atajos funcionen de entrada.
  const loaded = rows !== null && rows.length > 0
  useEffect(() => {
    if (loaded) {
      wantFocus.current = true
      setFocused(0)
    }
  }, [loaded])

  // Devuelve el foco a la fila movida/enfocada por teclado.
  useEffect(() => {
    if (!wantFocus.current) return
    wantFocus.current = false
    const r = list[focused]
    if (r) rowEls.current.get(r.hash)?.focus()
  }, [focused, list])

  const onRowKey = (e: KeyboardEvent<HTMLLIElement>, i: number): void => {
    if (e.target !== e.currentTarget) return
    const r = list[i]
    if (!r) return
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      move(r.hash, e.key === 'ArrowUp' ? i - 1 : i + 1, true)
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const to = Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowUp' ? -1 : 1)))
      wantFocus.current = true
      setFocused(to)
      return
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const a = BY_KEY[e.key.toLowerCase()]
    if (a) {
      e.preventDefault()
      setAction(r.hash, a)
    }
  }

  // ── arrastre con pointer events (desde el asa) ──
  const onGripDown = (e: RPointerEvent<HTMLButtonElement>, hash: string): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(hash)
  }
  const onGripMove = (e: RPointerEvent<HTMLButtonElement>): void => {
    if (!dragging) return
    const from = list.findIndex((r) => r.hash === dragging)
    if (from < 0) return
    // Busca la fila bajo el puntero y mueve la arrastrada a su lugar al cruzar la mitad.
    for (let i = 0; i < list.length; i++) {
      if (i === from) continue
      const el = rowEls.current.get(list[i]!.hash)
      if (!el) continue
      const b = el.getBoundingClientRect()
      const mid = b.top + b.height / 2
      if ((i < from && e.clientY < mid && e.clientY >= b.top) || (i > from && e.clientY > mid && e.clientY <= b.bottom)) {
        move(dragging, i)
        break
      }
    }
  }
  const onGripUp = (e: RPointerEvent<HTMLButtonElement>): void => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    setDragging(null)
  }

  // ── cierre ──
  const close = useCallback(async (): Promise<void> => {
    if (changed) {
      const ok = await window.kerbero.confirm({
        message: '¿Descartar el plan de rebase?',
        detail: 'Se perderán los cambios hechos en esta lista.',
        confirmLabel: 'Descartar',
        danger: true
      })
      if (!ok) return
    }
    onClose()
  }, [changed, onClose])
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void close()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])

  // ── aplicar ──
  // El motor solo aplica un mensaje en el último commit de cada grupo (si lo sigue un
  // squash/fixup lo ignora). Por eso el mensaje final del grupo va en su último meld, enviado
  // como squash aunque sea fixup en pantalla: el amend reemplaza el mensaje entero.
  const buildTodo = (): TodoItem[] => {
    const final = new Map<string, string>() // hash que lleva el mensaje → mensaje
    for (const g of groups) {
      const msg = g.hasSquash ? combinedText(g).trim() : g.head.action === 'reword' ? g.head.msg.trim() : ''
      if (!msg) continue
      const last = g.melds[g.melds.length - 1]
      final.set(last ? last.hash : g.head.hash, msg)
    }
    return list.map((r) => {
      const message = final.get(r.hash)
      if (message === undefined) return { action: r.action, hash: r.hash }
      return { action: isMeld(r.action) ? 'squash' : r.action, hash: r.hash, message }
    })
  }
  const apply = async (): Promise<void> => {
    if (!can) return
    const parts = [
      `${stats.moved} reordenados`,
      `${stats.melded} unidos`,
      `${stats.dropped} quitados`,
      `${stats.reworded} renombrados`
    ]
    const ok = await window.kerbero.confirm({
      message: `¿Reescribir ${list.length} commits de ${p.branch ?? 'HEAD'}?`,
      detail:
        `${parts.join(', ')}. Quedarán ${groups.length} commits sobre ${base}.` +
        (published ? '\n\nAlgunos ya están publicados: después tendrás que forzar el push.' : '') +
        '\n\nAntes se guarda un respaldo en refs/kerbero/backup.',
      confirmLabel: 'Aplicar rebase',
      danger: published || stats.dropped > 0
    })
    if (!ok) return
    const todo = buildTodo()
    onClose()
    run('git.rebaseInteractive', { base, todo }, 'Rebase interactivo aplicado (respaldo en refs/kerbero/backup)')
  }

  // Historia resultante, el más nuevo arriba.
  const preview = groups
    .map((g) => ({
      hash: g.head.hash,
      short: g.head.short,
      subject: firstLine(g.hasSquash ? combinedText(g) : g.head.action === 'reword' ? g.head.msg : g.head.message) || g.head.subject,
      n: g.melds.length
    }))
    .reverse()

  const field =
    'w-full resize-y rounded-[10px] border border-line-strong bg-card px-3 py-2 font-mono text-[12.5px] font-normal text-ink outline-none focus:border-primary'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={() => void close()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Rebase interactivo"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex h-[min(88vh,820px)] w-full max-w-[1120px] flex-col overflow-hidden rounded-2xl bg-card shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="flex items-start gap-3 border-b border-line px-[22px] pt-[18px] pb-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-[17px] font-semibold tracking-tight">Rebase interactivo</div>
            <div className="mt-0.5 text-[12.5px] text-sub">
              Commits de <span className="font-mono">{p.branch ?? 'HEAD'}</span> desde <span className="font-mono">{base}</span>, del más viejo
              (arriba) al más nuevo (abajo). Atajos en una fila: <kbd className="font-mono">p r s f d</kbd> para la acción,{' '}
              <kbd className="font-mono">Alt+↑/↓</kbd> para moverla.
            </div>
          </div>
          <button
            type="button"
            aria-label="Cerrar"
            onClick={() => void close()}
            className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* Lista editable */}
          <div className="min-h-0 flex-1 overflow-auto px-[22px] py-3.5">
            {plan.isLoading && <div className="py-8 text-center text-[12.5px] text-muted">Cargando commits…</div>}
            {plan.isError && (
              <div className="rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">{errText(plan.error)}</div>
            )}
            {rows && rows.length === 0 && (
              <div className="py-8 text-center text-[12.5px] text-muted">No hay commits entre {base} y HEAD.</div>
            )}
            {rows && rows.length > 0 && (
              <ol aria-label="Commits del rebase" className="flex flex-col gap-1.5">
                {list.map((r, i) => {
                  const g = groupOf.get(r.hash)
                  const bad = r.hash === badFirst
                  const dropped = r.action === 'drop'
                  const meld = isMeld(r.action)
                  return (
                    <li
                      key={r.hash}
                      ref={(el) => {
                        if (el) rowEls.current.set(r.hash, el)
                        else rowEls.current.delete(r.hash)
                      }}
                      tabIndex={i === focused ? 0 : -1}
                      onFocus={(e) => e.target === e.currentTarget && setFocused(i)}
                      onKeyDown={(e) => onRowKey(e, i)}
                      aria-label={`${r.short} ${r.subject}: ${ACTIONS.find((a) => a.value === r.action)?.label}`}
                      className={`rounded-[10px] border px-2 py-1.5 outline-none focus-visible:border-primary ${
                        bad ? 'border-danger-line bg-danger-bg' : dragging === r.hash ? 'border-line-strong bg-sel' : 'border-line bg-card'
                      } ${meld && !bad ? 'ml-6' : ''}`}
                    >
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label="Arrastrar para reordenar"
                          tabIndex={-1}
                          onPointerDown={(e) => onGripDown(e, r.hash)}
                          onPointerMove={onGripMove}
                          onPointerUp={onGripUp}
                          onPointerCancel={onGripUp}
                          className="cursor-grab touch-none rounded p-0.5 text-muted hover:bg-hover active:cursor-grabbing"
                        >
                          <GripVertical size={14} />
                        </button>
                        <div className="flex flex-col">
                          <button
                            type="button"
                            aria-label="Subir"
                            disabled={i === 0}
                            onClick={() => move(r.hash, i - 1, true)}
                            className="rounded p-px text-muted hover:bg-hover hover:text-ink disabled:opacity-30"
                          >
                            <ArrowUp size={11} />
                          </button>
                          <button
                            type="button"
                            aria-label="Bajar"
                            disabled={i === list.length - 1}
                            onClick={() => move(r.hash, i + 1, true)}
                            className="rounded p-px text-muted hover:bg-hover hover:text-ink disabled:opacity-30"
                          >
                            <ArrowDown size={11} />
                          </button>
                        </div>
                        <select
                          aria-label={`Acción para ${r.short}`}
                          value={r.action}
                          onChange={(e) => setAction(r.hash, e.target.value as TodoAction)}
                          className="w-[150px] flex-none truncate rounded-md border border-line-strong bg-field px-1.5 py-1 text-[12px] text-ink outline-none focus:border-primary"
                        >
                          {ACTIONS.map((a) => (
                            <option key={a.value} value={a.value}>
                              {a.label}
                            </option>
                          ))}
                        </select>
                        <span className="flex-none font-mono text-[12px] text-muted">{r.short}</span>
                        <span
                          className={`min-w-0 flex-1 truncate text-[12.5px] ${dropped ? 'text-muted line-through' : r.action === 'fixup' ? 'text-sub' : 'text-ink'}`}
                          title={r.message}
                        >
                          {r.subject}
                        </span>
                      </div>
                      {bad && (
                        <div className="mt-1 pl-[62px] text-[12px] text-danger">
                          El primer commit que queda no puede unirse con el anterior: no hay ninguno antes. Usa «usar» o «cambiar mensaje».
                        </div>
                      )}
                      {r.action === 'reword' && !g?.hasSquash && (
                        <label className="mt-1.5 flex flex-col gap-1 pl-[62px] text-[12px] font-medium text-muted">
                          Nuevo mensaje
                          <textarea
                            value={r.msg}
                            onChange={(e) => setMsg(r.hash, e.target.value)}
                            rows={Math.min(8, Math.max(2, r.msg.split('\n').length))}
                            className={field}
                          />
                        </label>
                      )}
                      {g?.hasSquash && (
                        <label className="mt-1.5 flex flex-col gap-1 pl-[62px] text-[12px] font-medium text-muted">
                          Mensaje del commit unido ({g.melds.length + 1} commits)
                          <textarea
                            value={combinedText(g)}
                            onChange={(e) => setCombined((c) => ({ ...c, [r.hash]: { sig: g.sig, text: e.target.value } }))}
                            rows={Math.min(12, Math.max(3, combinedText(g).split('\n').length))}
                            className={field}
                          />
                        </label>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
          </div>

          {/* Vista previa */}
          <div className="flex max-h-[34%] min-h-0 flex-col border-t border-line bg-surface px-[18px] py-3.5 lg:max-h-none lg:w-[320px] lg:flex-none lg:border-t-0 lg:border-l">
            <SectionLabel right={<span className="text-[12px] text-muted">{preview.length} commits</span>}>Historia resultante</SectionLabel>
            <div className="min-h-0 flex-1 overflow-auto">
              {allDropped ? (
                <div className="rounded-lg border border-warn px-3 py-2.5 text-[12.5px] text-warn-ink">
                  Quitaste todos los commits: la rama quedaría igual que {base}. Deja al menos uno.
                </div>
              ) : (
                <ol className="flex flex-col">
                  {preview.map((c) => (
                    <li key={c.hash} className="flex items-baseline gap-2 border-b border-line-soft py-1.5 text-[12.5px] last:border-b-0">
                      <span className="flex-none font-mono text-[11.5px] text-muted">{c.short}</span>
                      <span className="min-w-0 flex-1 truncate text-ink">{c.subject}</span>
                      {c.n > 0 && <span className="flex-none text-[11.5px] text-muted">+{c.n}</span>}
                    </li>
                  ))}
                  <li className="flex items-baseline gap-2 py-1.5 text-[12px] text-muted">
                    <span className="font-mono">{base}</span>
                    <span>(base)</span>
                  </li>
                </ol>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 border-t border-line px-[22px] py-3.5">
          {published && (
            <div className="rounded-lg border border-warn px-3 py-2 text-[12.5px] text-warn-ink">
              Algunos de estos commits ya están publicados{p.upstream ? ` en ${p.upstream}` : ''}. Después del rebase tendrás que forzar el push, y quien
              ya los tenga deberá reajustar su rama.
            </div>
          )}
          <div className="text-[12px] text-sub">
            Antes de empezar se guarda un respaldo en refs/kerbero/backup. Si hay conflictos, el rebase se detiene y se continúa (o se aborta) desde el
            aviso de operación en curso.
          </div>
          <div className="flex items-center justify-end gap-2">
            {emptyMsg && !badFirst && !allDropped && (
              <span className="mr-auto text-[12px] text-danger">Hay un mensaje de commit vacío.</span>
            )}
            {changed && !emptyMsg && (
              <span className="mr-auto text-[12px] text-muted">
                {stats.moved} reordenados · {stats.melded} unidos · {stats.dropped} quitados · {stats.reworded} renombrados
              </span>
            )}
            <Button onClick={() => void close()}>Cancelar</Button>
            <Button variant={published ? 'danger' : 'primary'} disabled={!can} onClick={() => void apply()}>
              Aplicar rebase
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
