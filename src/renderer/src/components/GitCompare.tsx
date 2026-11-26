import { useQuery } from '@tanstack/react-query'
import { ArrowLeftRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { ChangedFile, LogEntry, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useDiffPrefs } from '../lib/diff'
import DiffViewer from './DiffViewer'
import { Button } from './ui'

const STATUS_LABEL: Record<string, string> = {
  A: 'agregado', M: 'modificado', D: 'eliminado', R: 'renombrado', C: 'copiado', T: 'cambio de tipo'
}

const statusColor = (s: string): string =>
  s === 'A' || s === 'C' ? 'text-ok' : s === 'D' ? 'text-danger' : s === 'R' ? 'text-link' : 'text-warn-ink'

/** Tope de commits leídos por lado para contar la diferencia (más allá es aproximado). */
const COUNT_LIMIT = 500

/** Nombre limpio de una ref de `git log --decorate`: sin 'HEAD -> ' ni 'tag: '. */
const refName = (r: string): string => r.replace(/^HEAD -> /, '').replace(/^tag: /, '').trim()

interface Range {
  a: string
  b: string
}

/** Cuenta commits que están en B y no en A (y al revés) con dos historiales y diferencia por hash.
 *  Un conteo solo es fiable si el historial del otro lado está completo; si no, se omite (null). */
function useAheadBehind(projectId: number, range: Range | null) {
  const a = range?.a ?? ''
  const b = range?.b ?? ''
  const histA = useQuery({
    queryKey: ['git', projectId, 'compareLog', a],
    queryFn: () => rpc<LogEntry[]>('git.history', { projectId, rev: a, limit: COUNT_LIMIT }),
    enabled: !!range
  })
  const histB = useQuery({
    queryKey: ['git', projectId, 'compareLog', b],
    queryFn: () => rpc<LogEntry[]>('git.history', { projectId, rev: b, limit: COUNT_LIMIT }),
    // B vacío es el árbol de trabajo: no tiene commits propios que contar.
    enabled: !!range && !!b
  })
  return useMemo(() => {
    if (!histA.data || !histB.data) return null
    const inA = new Set(histA.data.map((c) => c.hash))
    const inB = new Set(histB.data.map((c) => c.hash))
    const fullA = histA.data.length < COUNT_LIMIT
    const fullB = histB.data.length < COUNT_LIMIT
    // «+» cuando el lado contado está truncado (el número es un mínimo).
    const ahead = fullA ? { n: histB.data.filter((c) => !inA.has(c.hash)).length, more: !fullB } : null
    const behind = fullB ? { n: histA.data.filter((c) => !inB.has(c.hash)).length, more: !fullA } : null
    return ahead || behind ? { ahead, behind } : null
  }, [histA.data, histB.data])
}

function FileRow({
  f,
  active,
  onPick,
  onKey
}: {
  f: ChangedFile
  active: boolean
  onPick: () => void
  onKey: (e: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : ''
  return (
    <div className={`flex items-center gap-2 px-2.5 py-[5px] ${active ? 'bg-sel' : 'hover:bg-hover'}`}>
      <span title={STATUS_LABEL[f.status] ?? f.status} className={`w-3.5 flex-none text-center font-mono text-[12px] font-semibold ${statusColor(f.status)}`}>
        {f.status}
      </span>
      <button
        type="button"
        data-compare-row
        aria-current={active || undefined}
        onClick={onPick}
        onKeyDown={onKey}
        title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
        className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-mono text-[12.5px] text-ink outline-none focus-visible:underline"
      >
        {dir && <span className="text-muted">{dir}</span>}
        {f.path.split('/').pop()}
        {f.origPath && <span className="ml-1.5 text-[11px] text-muted">← {f.origPath}</span>}
      </button>
      {f.binary ? (
        <span className="flex-none rounded bg-seg px-1 text-[10.5px] text-muted">bin</span>
      ) : (
        f.add != null && (
          <span className="flex-none font-mono text-[11px] text-muted">
            <span className="text-ok">+{f.add}</span> <span className="text-danger">−{f.del ?? 0}</span>
          </span>
        )
      )}
    </div>
  )
}

/** Campo de revisión con sugerencias compartidas (datalist). */
function RevField({
  label,
  value,
  onChange,
  onEnter,
  placeholder,
  listId
}: {
  label: string
  value: string
  onChange: (v: string) => void
  onEnter: () => void
  placeholder: string
  listId: string
}) {
  return (
    <label className="flex min-w-0 flex-1 items-center gap-2">
      <span className="flex-none text-[12px] font-medium text-muted">{label}</span>
      <input
        value={value}
        list={listId}
        spellCheck={false}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && onEnter()}
        className="min-w-0 flex-1 rounded-lg border border-field bg-card px-2.5 py-[6px] font-mono text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus"
      />
    </label>
  )
}

export default function GitCompare({
  p,
  a: initA,
  b: initB,
  file,
  line
}: {
  p: Project
  a?: string
  b?: string
  /** Archivo a seleccionar al abrir (p. ej. un hallazgo de la revisión con IA). */
  file?: string
  /** Línea del lado nuevo de `file` a la que saltar en el diff. */
  line?: number | null
}) {
  const prefs = useDiffPrefs()
  const listId = `git-compare-revs-${p.id}`
  const [aIn, setAIn] = useState(initA ?? '')
  const [bIn, setBIn] = useState(initB ?? '')
  const [range, setRange] = useState<Range | null>(initA ? { a: initA, b: initB ?? '' } : null)
  const [picked, setPicked] = useState<string | null>(file ?? null)
  const [focus, setFocus] = useState<{ file: string; line: number | null } | null>(file ? { file, line: line ?? null } : null)

  // Al cambiar de proyecto, la comparación anterior deja de tener sentido.
  useEffect(() => {
    setRange((r) => (r && initA?.trim() ? { a: initA.trim(), b: (initB ?? '').trim() } : null))
    setPicked(null)
    setAIn(initA ?? '')
    setBIn(initB ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id])

  // «Comparar con…» del historial (o un hallazgo de revisión): actualiza los campos y compara solo.
  useEffect(() => {
    if (initA === undefined && initB === undefined) return
    setAIn(initA ?? '')
    setBIn(initB ?? '')
    if (initA?.trim()) {
      setRange({ a: initA.trim(), b: (initB ?? '').trim() })
      setPicked(file ?? null)
      setFocus(file ? { file, line: line ?? null } : null)
    }
  }, [initA, initB, file, line])

  // Sugerencias: ramas locales, HEAD y refs del historial reciente.
  const branches = useQuery({
    queryKey: ['git', p.id, 'branches'],
    queryFn: () => rpc<string[]>('git.branches', { projectId: p.id })
  })
  const recent = useQuery({
    queryKey: ['git', p.id, 'compareRefs'],
    queryFn: () => rpc<LogEntry[]>('git.history', { projectId: p.id, limit: 100, all: true })
  })
  const suggestions = useMemo(() => {
    const set = new Set<string>(['HEAD', 'HEAD~1'])
    for (const b of branches.data ?? []) set.add(b)
    for (const c of recent.data ?? []) for (const r of c.refs) set.add(refName(r))
    set.delete('')
    return [...set]
  }, [branches.data, recent.data])

  const local = branches.data ?? []
  const mainName = local.includes('main') ? 'main' : local.includes('master') ? 'master' : null
  const presets: { label: string; a: string; b: string }[] = [
    ...(mainName && p.branch && p.branch !== mainName ? [{ label: `Mi rama vs ${mainName}`, a: mainName, b: p.branch }] : []),
    ...(p.upstream ? [{ label: 'HEAD vs su upstream', a: '@{u}', b: 'HEAD' }] : []),
    { label: 'Último commit', a: 'HEAD~1', b: 'HEAD' },
    { label: 'Cambios locales vs HEAD', a: 'HEAD', b: '' }
  ]

  const compareWith = (a: string, b: string): void => {
    setAIn(a)
    setBIn(b)
    if (!a.trim()) return
    setRange({ a: a.trim(), b: b.trim() })
    setPicked(null)
    setFocus(null)
  }

  const files = useQuery({
    queryKey: ['git', p.id, 'compare', range?.a, range?.b],
    queryFn: () => rpc<ChangedFile[]>('git.compare', { projectId: p.id, a: range!.a, ...(range!.b ? { b: range!.b } : {}) }),
    enabled: !!range,
    retry: false
  })
  const counts = useAheadBehind(p.id, files.isSuccess ? range : null)

  const list = files.data ?? []
  const pickedFile = list.find((f) => f.path === picked) ?? null
  const totals = useMemo(() => {
    let add = 0
    let del = 0
    let known = false
    for (const f of list) {
      if (f.add != null) {
        known = true
        add += f.add
        del += f.del ?? 0
      }
    }
    return { add, del, known }
  }, [list])

  const diff = useQuery({
    queryKey: ['git', p.id, 'compareDiff', range?.a, range?.b, pickedFile?.path, pickedFile?.origPath, prefs.ignoreWs, prefs.context],
    queryFn: () =>
      rpc<string>('git.diffText', {
        projectId: p.id,
        a: range!.a,
        // Sin b el motor compara a contra el árbol de trabajo.
        ...(range!.b ? { b: range!.b } : {}),
        // Con ambas rutas git detecta el renombre.
        files: pickedFile!.origPath ? [pickedFile!.origPath, pickedFile!.path] : [pickedFile!.path],
        ignoreWs: prefs.ignoreWs,
        context: prefs.context
      }),
    enabled: !!range && !!pickedFile
  })

  // Flechas arriba/abajo para moverse entre archivos.
  const onKey = (i: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const next = list[i + (e.key === 'ArrowDown' ? 1 : -1)]
    if (!next) return
    setPicked(next.path)
    const rows = e.currentTarget.closest('[data-compare-list]')?.querySelectorAll<HTMLButtonElement>('[data-compare-row]')
    rows?.[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
  }

  // El archivo enfocado se lleva a la vista en la lista cuando esta carga.
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!focus || picked !== focus.file || !files.data) return
    listRef.current?.querySelector<HTMLElement>('[data-compare-row][aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [focus, picked, files.data])

  const bLabel = range ? range.b || 'Cambios locales' : ''

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>

      {/* Barra de revisiones y presets */}
      <div className="flex flex-none flex-col gap-2 border-b border-line-soft px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <RevField label="Base A" value={aIn} onChange={setAIn} onEnter={() => compareWith(aIn, bIn)} placeholder="main, HEAD~3, v1.0…" listId={listId} />
          <button
            type="button"
            aria-label="Intercambiar A y B"
            title="Intercambiar A y B"
            disabled={!bIn.trim()}
            onClick={() => compareWith(bIn, aIn)}
            className="flex size-7 flex-none items-center justify-center rounded-md border border-line-strong bg-card text-sub hover:bg-hover disabled:opacity-50"
          >
            <ArrowLeftRight size={14} />
          </button>
          <RevField label="Destino B" value={bIn} onChange={setBIn} onEnter={() => compareWith(aIn, bIn)} placeholder="vacío = cambios locales" listId={listId} />
          <Button variant="primary" size="sm" disabled={!aIn.trim()} onClick={() => compareWith(aIn, bIn)}>
            Comparar
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {presets.map((pr) => (
            <button
              key={pr.label}
              type="button"
              onClick={() => compareWith(pr.a, pr.b)}
              className="rounded-full border border-line bg-card px-2.5 py-[3px] text-[11.5px] text-sub hover:bg-hover hover:text-ink"
            >
              {pr.label}
            </button>
          ))}
        </div>
      </div>

      {!range ? (
        <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted">
          Elige dos revisiones (ramas, etiquetas o commits) para ver en qué se diferencian
        </div>
      ) : files.isError ? (
        <div className="p-3.5">
          <div role="alert" className="rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">
            <div className="font-medium">No se pudo comparar {range.a} con {bLabel}</div>
            <div className="selectable mt-1 font-mono text-[11.5px] whitespace-pre-wrap">{errText(files.error)}</div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* Lista de archivos */}
          <div className="flex w-[min(360px,40%)] min-w-[220px] flex-none flex-col border-r border-line-soft">
            <div className="flex-none border-b border-line-soft px-3 py-2 text-[12px]">
              <div className="truncate font-mono text-ink" title={`${range.a} → ${bLabel}`}>
                {range.a} <span className="text-muted">→</span> {bLabel}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-2 text-muted">
                {files.isLoading ? (
                  <span>Comparando…</span>
                ) : (
                  <>
                    <span>
                      {list.length} {list.length === 1 ? 'archivo' : 'archivos'}
                    </span>
                    {totals.known && (
                      <span className="font-mono">
                        <span className="text-ok">+{totals.add}</span> <span className="text-danger">−{totals.del}</span>
                      </span>
                    )}
                    {counts && (
                      <span title={`Commits que solo están en un lado (se revisan como máximo ${COUNT_LIMIT} por lado)`}>
                        {[
                          counts.ahead && `${counts.ahead.n}${counts.ahead.more ? '+' : ''} solo en B`,
                          counts.behind && `${counts.behind.n}${counts.behind.more ? '+' : ''} solo en A`
                        ]
                          .filter(Boolean)
                          .join(' · ')}{' '}
                        commits
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
            <div ref={listRef} data-compare-list className="min-h-0 flex-1 overflow-auto py-1">
              {!files.isLoading && list.length === 0 && (
                <div className="px-3 py-4 text-[12.5px] text-muted">Sin diferencias entre las dos revisiones</div>
              )}
              {list.map((f, i) => (
                <FileRow key={`${f.origPath ?? ''}>${f.path}`} f={f} active={f.path === picked} onPick={() => setPicked(f.path)} onKey={onKey(i)} />
              ))}
            </div>
          </div>

          {/* Diff del archivo elegido */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {pickedFile ? (
              <DiffViewer
                text={diff.data ?? ''}
                loading={diff.isLoading}
                error={diff.isError ? errText(diff.error) : undefined}
                title={`${range.a} → ${bLabel}`}
                path={pickedFile.path}
                emptyText={pickedFile.binary ? 'Archivo binario: sin diff de texto' : 'Sin diferencias de texto'}
                focusLine={focus && focus.file === pickedFile.path ? focus.line : null}
                imageCtx={{ projectId: p.id, a: range.a, b: range.b || undefined }}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-[13px] text-muted">Elige un archivo para ver sus cambios</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
