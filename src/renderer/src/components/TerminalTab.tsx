import { X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { Project } from '@shared/types'
import { errText } from '../lib/api'
import { useAppInfo } from '../lib/queries'
import { useStore } from '../lib/store'
import { attachTerminal, createTerminal, disposeTerminal, fitTerminal } from '../lib/terminals'

export default function TerminalTab({ project: p }: { project: Project }) {
  const { sessions, activeSession, set, toast } = useStore()
  const { data: info } = useAppInfo()
  const box = useRef<HTMLDivElement>(null)
  const mine = sessions.filter((s) => s.projectId === p.id)
  const active = mine.find((s) => s.id === activeSession[p.id]) ?? mine[0] ?? null

  const launch = async (label: string, command?: string): Promise<void> => {
    try {
      const id = await createTerminal(p.id, command)
      const s = useStore.getState()
      s.set({
        sessions: [...s.sessions, { id, projectId: p.id, label, exited: false }],
        activeSession: { ...s.activeSession, [p.id]: id }
      })
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  const close = (id: string): void => {
    disposeTerminal(id)
    const s = useStore.getState()
    s.set({ sessions: s.sessions.filter((x) => x.id !== id) })
  }

  useEffect(() => {
    const el = box.current
    if (!el || !active) return
    attachTerminal(active.id, el)
    const ro = new ResizeObserver(() => fitTerminal(active.id))
    ro.observe(el)
    return () => ro.disconnect()
  }, [active?.id])

  const launchers = [
    { label: 'zsh', command: undefined as string | undefined },
    ...(info?.providers ?? []).filter((x) => x.available && x.id !== 'ollama').map((x) => ({ label: x.command, command: x.command }))
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-[22px] pt-4 pb-5">
      <div className="flex flex-none flex-wrap items-center gap-1.5">
        {mine.map((s) => {
          const on = s.id === active?.id
          return (
            <span
              key={s.id}
              className={`inline-flex items-center rounded-lg border font-mono text-[12px] font-medium ${
                on ? 'border-primary bg-primary text-primary-ink' : 'border-line-strong bg-card text-ink-2'
              } ${s.exited ? 'opacity-60' : ''}`}
            >
              <button
                type="button"
                onClick={() => set({ activeSession: { ...activeSession, [p.id]: s.id } })}
                className="border-0 bg-transparent py-[5px] pr-1 pl-[11px] text-inherit"
              >
                {s.label}
              </button>
              <button
                type="button"
                aria-label={`Cerrar sesión ${s.label}`}
                onClick={() => close(s.id)}
                className="flex border-0 bg-transparent py-[5px] pr-2 pl-1 text-inherit opacity-70 hover:opacity-100"
              >
                <X size={12} />
              </button>
            </span>
          )
        })}
        {launchers.map((l) => (
          <button
            key={l.label}
            type="button"
            onClick={() => void launch(l.label, l.command)}
            className="rounded-lg border border-dashed border-dash bg-transparent px-[11px] py-[5px] font-mono text-[12px] font-medium text-sub hover:bg-hover"
          >
            + {l.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-xl bg-term p-3">
        {active ? (
          <div ref={box} className="h-full" />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center font-mono text-[12.5px] text-[#9aa6b2]">
            <div>Sin sesiones abiertas en {p.name}</div>
            <div className="text-[#6b7480]">Abre una terminal o lanza un agente CLI en la carpeta del proyecto.</div>
          </div>
        )}
      </div>
    </div>
  )
}
