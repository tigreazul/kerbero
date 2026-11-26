import { useState } from 'react'
import type { GitActivity } from '@shared/types'
import { errText, fmtAgo, rpc } from '../lib/api'
import { clearActivity, useGitActivity } from '../lib/gitActivity'
import { useStore } from '../lib/store'
import { Button, SectionLabel } from './ui'

const STATUS: Record<GitActivity['status'], { label: string; cls: string }> = {
  running: { label: 'en curso', cls: 'text-link' },
  ok: { label: 'ok', cls: 'text-ok' },
  error: { label: 'error', cls: 'text-danger' },
  cancelled: { label: 'cancelado', cls: 'text-muted' },
  timeout: { label: 'tiempo agotado', cls: 'text-danger' }
}

const fmtMs = (ms: number | null): string => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

/** Operaciones git en curso del repo, con progreso y botón para cancelar las de red. */
export function RunningOps({ repo }: { repo: string }) {
  const items = useGitActivity((s) => s.items)
  const progress = useGitActivity((s) => s.progress)
  const toast = useStore((s) => s.toast)
  const running = Object.values(items).filter((a) => a.repo === repo && a.status === 'running')
  if (!running.length) return null
  return (
    <div className="flex flex-col gap-1.5" aria-live="polite">
      {running.map((a) => {
        const pr = progress[a.id]
        return (
          <div key={a.id} className="flex items-center gap-2.5 rounded-xl border border-line px-3.5 py-2 text-[12.5px]">
            <span aria-hidden className="size-[7px] flex-none animate-pulse rounded-full bg-link" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{a.command}</span>
            {pr && (
              <span className="flex flex-none items-center gap-2 text-[12px] text-muted">
                <span className="truncate">{pr.phase}</span>
                <span
                  role="progressbar"
                  aria-valuenow={pr.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-1.5 w-24 overflow-hidden rounded-full bg-seg"
                >
                  <span className="block h-full bg-link" style={{ width: `${pr.percent}%` }} />
                </span>
                <span className="w-9 text-right font-mono">{pr.percent}%</span>
              </span>
            )}
            {a.kind === 'net' && (
              <Button
                size="sm"
                onClick={() =>
                  void rpc<boolean>('git.cancel', { id: a.id }).catch((e) => toast(errText(e), 'error'))
                }
              >
                Cancelar
              </Button>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Registro de comandos git ejecutados por Kerbero, con su salida completa. */
export function ActivityPanel({ repo, projectId, open: startOpen = false }: { repo: string; projectId: number; open?: boolean }) {
  const items = useGitActivity((s) => s.items)
  const [all, setAll] = useState(false)
  const [open, setOpen] = useState<number | null>(null)
  const [shown, setShown] = useState(startOpen)
  const list = Object.values(items)
    .filter((a) => all || a.repo === repo)
    .sort((a, b) => b.id - a.id)
    .slice(0, 100)
  const failed = list.filter((a) => a.status === 'error' || a.status === 'timeout').length

  return (
    <div>
      <SectionLabel
        right={
          shown && (
            <span className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-[12px] text-muted">
                <input type="checkbox" checked={all} onChange={() => setAll(!all)} className="accent-ink" />
                Todos los proyectos
              </label>
              <Button size="sm" disabled={!list.length} onClick={() => void clearActivity(all ? undefined : projectId)}>
                Limpiar
              </Button>
            </span>
          )
        }
      >
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => setShown(!shown)}
          className="border-0 bg-transparent p-0 text-[12.5px] font-medium text-muted hover:text-ink"
        >
          {shown ? '▾' : '▸'} Actividad{list.length ? ` (${list.length}${failed ? ` · ${failed} con error` : ''})` : ''}
        </button>
      </SectionLabel>
      {shown && (
        <div className="overflow-hidden rounded-xl border border-line">
          {list.map((a) => {
            const st = STATUS[a.status]
            const detail = [a.stderr, a.stdout].filter(Boolean).join('\n')
            return (
              <div key={a.id} className="border-b border-line-soft last:border-b-0">
                <button
                  type="button"
                  aria-expanded={open === a.id}
                  disabled={!detail}
                  onClick={() => setOpen(open === a.id ? null : a.id)}
                  className="flex w-full items-center gap-3 border-0 bg-transparent px-[13px] py-2 text-left enabled:hover:bg-hover"
                >
                  <span className={`w-24 flex-none text-[12px] font-medium ${st.cls}`}>{st.label}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={a.command}>
                    {a.command}
                  </span>
                  {all && <span className="max-w-40 flex-none truncate text-[12px] text-muted">{a.repo.split('/').pop()}</span>}
                  {a.auto && <span className="flex-none text-[11.5px] text-muted">auto</span>}
                  <span className="w-14 flex-none text-right font-mono text-[11.5px] text-muted">{fmtMs(a.ms)}</span>
                  <span className="w-20 flex-none text-right text-[12px] text-muted">{fmtAgo(a.startedAt)}</span>
                </button>
                {open === a.id && detail && (
                  <pre className="selectable m-0 max-h-64 overflow-auto border-t border-line-soft bg-code px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.55] whitespace-pre-wrap text-sub">
                    {detail}
                  </pre>
                )}
              </div>
            )
          })}
          {!list.length && <div className="px-[13px] py-2.5 text-[12.5px] text-muted">Sin actividad todavía</div>}
        </div>
      )}
    </div>
  )
}
