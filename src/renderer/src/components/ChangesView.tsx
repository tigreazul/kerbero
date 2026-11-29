import GroupActivity from './GroupActivity'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { Project } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { notify, remoteText, useGitPrefs } from '../lib/git'
import { useGitActivity } from '../lib/gitActivity'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import { BulkBranchDialog, BulkCommitDialog } from './BulkDialogs'
import { Button, Dot, Segmented } from './ui'
import { groupColor } from '../lib/groups'

type TabId = 'dirty' | 'enviar' | 'traer' | 'operacion' | 'sinremoto'
type Op = 'fetch' | 'pull' | 'push' | 'branch' | 'commit'
type Extra = { name?: string; base?: string; message?: string }

const TABS: { id: TabId; label: string; test: (p: Project) => boolean; empty: string }[] = [
  { id: 'dirty', label: 'Sin commitear', test: (p) => p.dirtyCount > 0, empty: 'Ningún proyecto tiene cambios sin commitear.' },
  { id: 'enviar', label: 'Por enviar', test: (p) => p.ahead > 0, empty: 'No hay commits pendientes de push.' },
  { id: 'traer', label: 'Atrasados', test: (p) => p.behind > 0, empty: 'Ningún proyecto va detrás de su remoto (según el último fetch).' },
  { id: 'operacion', label: 'Conflicto', test: (p) => p.opState != null, empty: 'No hay merges ni rebases a medias.' },
  { id: 'sinremoto', label: 'Sin upstream', test: (p) => p.hasGit && !p.upstream, empty: 'Todas las ramas actuales tienen upstream.' }
]

const OP_DONE: Record<Op, string> = { fetch: 'Fetch', pull: 'Pull', push: 'Push', branch: 'Rama', commit: 'Commit' }

const STATUS_CLS = { running: 'text-link', ok: 'text-ok', error: 'text-danger', skipped: 'text-muted' }
const STATUS_TXT = { running: 'en curso…', ok: 'hecho', error: 'error', skipped: 'omitido' }

let bulkSeq = 0

/** Estado git de todos los proyectos: qué commitear, enviar, traer o resolver, y acciones en lote. */
export default function ChangesView() {
  const { data } = useCatalog()
  const { select, toast } = useStore()
  const prefs = useGitPrefs()
  const bulk = useGitActivity((s) => s.bulk)
  const [tab, setTab] = useState<TabId>('dirty')
  const [picked, setPicked] = useState<Record<number, boolean>>({})
  const [running, setRunning] = useState<Op | null>(null)
  const [dialog, setDialog] = useState<'branch' | 'commit' | null>(null)
  const qc = useQueryClient()

  const projects = (data?.projects ?? []).filter((p) => p.hasGit && !p.missing)
  const def = TABS.find((t) => t.id === tab)!
  const rows = projects.filter(def.test)
  const color = (g: string): string => groupColor(data?.groups ?? [], g)
  const selected = rows.filter((p) => picked[p.id])
  const fetchable = projects.filter((p) => p.upstream && p.status !== 'archivado')
  const lastFetch = Math.max(0, ...projects.map((p) => p.lastFetchAt ?? 0))

  const runBulk = async (op: Op, list: Project[], extra: Extra = {}): Promise<void> => {
    if (!list.length) return
    if (op === 'push') {
      const ok = await window.kerbero.confirm({
        message: `¿Hacer push en ${list.length} proyecto(s)?`,
        detail: list.map((p) => `${p.name}: ${remoteText(p)}`).join('\n'),
        confirmLabel: 'Push'
      })
      if (!ok) return
    }
    setRunning(op)
    // El resultado anterior de estos proyectos ya no aplica.
    useGitActivity.setState((s) => {
      const bulk = { ...s.bulk }
      for (const p of list) delete bulk[p.id]
      return { bulk }
    })
    try {
      const r = await rpc<{ ok: number; failed: number; skipped: number }>('git.bulk', {
        op,
        projectIds: list.map((p) => p.id),
        bulkId: `b${++bulkSeq}`,
        ...extra
      })
      const text = `${OP_DONE[op]} en lote: ${r.ok} bien${r.failed ? `, ${r.failed} con error` : ''}${r.skipped ? `, ${r.skipped} omitidos` : ''}`
      toast(text, r.failed ? 'error' : 'ok')
      if (prefs.data?.notify && !document.hasFocus()) notify('Kerbero', text)
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      setRunning(null)
      if (op === 'branch' || op === 'commit') void qc.invalidateQueries({ queryKey: ['catalog'] })
    }
  }

  const confirmCommit = async (message: string, list: Project[]): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Commitear todo lo pendiente en ${list.length} proyecto(s)?`,
      detail: `Mensaje: ${message.split('\n')[0]}\n\n${list.map((p) => `${p.name} (${p.branch ?? 'sin rama'}): ${p.dirtyCount} archivo(s)`).join('\n')}\n\nIncluye archivos nuevos. No se hace push.`,
      confirmLabel: 'Commitear'
    })
    if (!ok) return
    setDialog(null)
    void runBulk('commit', list, { message })
  }

  const allPicked = rows.length > 0 && rows.every((p) => picked[p.id])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center gap-3 border-b border-line-soft px-[22px] text-[14px] font-semibold">
        <span className="flex-1">Estado git de los proyectos</span>
        {lastFetch > 0 && <span className="text-[12px] font-normal text-muted">último fetch {fmtAgo(lastFetch)}</span>}
        <Button
          size="sm"
          className="no-drag"
          disabled={running != null || !fetchable.length}
          title="git fetch en todos los proyectos con upstream (no archivados)"
          onClick={() => void runBulk('fetch', fetchable)}
        >
          {running === 'fetch' ? 'Haciendo fetch…' : `Fetch de todos (${fetchable.length})`}
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-[22px]">
        <div className="mx-auto flex max-w-[900px] flex-col gap-4">
          <GroupActivity />
          <Segmented
            value={tab}
            onChange={(t) => {
              setTab(t)
              setPicked({})
            }}
            options={TABS.map((t) => {
              const n = projects.filter(t.test).length
              return { value: t.id, label: n ? `${t.label} · ${n}` : t.label }
            })}
          />

          {rows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-[12.5px] text-sub">
                <input
                  type="checkbox"
                  checked={allPicked}
                  onChange={() => setPicked(allPicked ? {} : Object.fromEntries(rows.map((p) => [p.id, true])))}
                  className="accent-ink"
                />
                {selected.length ? `${selected.length} seleccionados` : 'Seleccionar todos'}
              </label>
              <span className="flex-1" />
              {(['fetch', 'pull', 'push'] as Op[]).map((op) => (
                <Button key={op} size="sm" disabled={running != null || !selected.length} onClick={() => void runBulk(op, selected)}>
                  {running === op ? `${OP_DONE[op]}…` : `${OP_DONE[op]} seleccionados`}
                </Button>
              ))}
              <Button
                size="sm"
                disabled={running != null || !selected.length}
                title="Crear o cambiar a la misma rama en los proyectos seleccionados"
                onClick={() => setDialog('branch')}
              >
                {running === 'branch' ? 'Rama…' : 'Rama por tarea…'}
              </Button>
              <Button
                size="sm"
                disabled={running != null || !selected.some((p) => p.dirtyCount > 0 && !p.opState)}
                title="Commitear todo lo pendiente en los proyectos seleccionados (sin push)"
                onClick={() => setDialog('commit')}
              >
                {running === 'commit' ? 'Commit…' : 'Commit en lote…'}
              </Button>
            </div>
          )}

          {rows.length === 0 ? (
            <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] text-sub">{def.empty}</div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-line">
              {rows.map((p) => {
                const b = bulk[p.id]
                return (
                  <div key={p.id} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-[10px] last:border-b-0">
                    <input
                      type="checkbox"
                      aria-label={`Seleccionar ${p.name}`}
                      checked={!!picked[p.id]}
                      onChange={() => setPicked({ ...picked, [p.id]: !picked[p.id] })}
                      className="flex-none accent-ink"
                    />
                    <Dot color={color(p.groupName)} />
                    <span className="w-[200px] flex-none truncate text-[13.5px] font-semibold" title={p.path}>
                      {p.name}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-sub">
                      {p.branch ?? 'sin rama'}
                      {p.opState && <span className="ml-2 text-danger">{p.opState} en curso</span>}
                    </span>
                    {b && (
                      <span className={`max-w-[220px] flex-none truncate text-[12px] ${STATUS_CLS[b.status]}`} title={b.message || undefined}>
                        {STATUS_TXT[b.status]}
                        {b.message && b.status !== 'running' ? `: ${b.message.split('\n')[0]}` : ''}
                      </span>
                    )}
                    {p.dirtyCount > 0 && (
                      <span className="flex-none font-mono text-[12px] font-medium text-warn-ink" title="archivos sin commitear">
                        ✎{p.dirtyCount}
                      </span>
                    )}
                    <span className="w-20 flex-none text-right font-mono text-[12px] text-muted">{remoteText(p)}</span>
                    {tab === 'enviar' && (
                      <Button size="sm" disabled={running != null} onClick={() => void runBulk('push', [p])}>
                        Push
                      </Button>
                    )}
                    {tab === 'traer' && (
                      <Button size="sm" disabled={running != null} onClick={() => void runBulk('pull', [p])}>
                        Pull
                      </Button>
                    )}
                    <Button size="sm" onClick={() => select(p.id, 'git')}>
                      Revisar
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
          <p className="m-0 text-[12px] leading-relaxed text-muted">
            ↑ y ↓ se calculan con el último fetch. En lote, el pull solo avanza (fast-forward) y se omiten los proyectos sin
            upstream o con un merge/rebase a medias.
          </p>
        </div>
      </div>
      {dialog === 'branch' && (
        <BulkBranchDialog
          projects={selected}
          onClose={() => setDialog(null)}
          onConfirm={(name, base) => {
            setDialog(null)
            void runBulk('branch', selected, base ? { name, base } : { name })
          }}
        />
      )}
      {dialog === 'commit' && (
        <BulkCommitDialog projects={selected} onClose={() => setDialog(null)} onConfirm={(m, list) => void confirmCommit(m, list)} />
      )}
    </div>
  )
}
