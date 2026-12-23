import { useQueryClient } from '@tanstack/react-query'
import { PanelLeft } from 'lucide-react'
import { useEffect } from 'react'
import type { Project } from '@shared/types'
import { Logo } from './components/Logo'
import AddDialog from './components/AddDialog'
import GroupDialog from './components/GroupDialog'
import ChangesView from './components/ChangesView'
import CommandPalette from './components/CommandPalette'
import CommandRunnerHost from './components/CommandRunnerHost'
import SearchView from './components/SearchView'
import ProjectView from './components/ProjectView'
import SettingsDialog from './components/SettingsView'
import Sidebar from './components/Sidebar'
import { Button } from './components/ui'
import { rpc } from './lib/api'
import { useCatalog, usePatchProject, useRoots } from './lib/queries'
import { useStore } from './lib/store'
import { handleAgentEvent } from './lib/agent'
import type { BulkItem, GitPrefs } from '@shared/types'
import { notify } from './lib/git'
import { handleGitEvent, loadActivity, resetActivity } from './lib/gitActivity'
import { handleTerminalEvent } from './lib/terminals'
import { applyDiffColors, applyTheme, onSystemThemeChange } from './lib/theme'
import { usePinnedShortcuts } from './lib/shortcuts'

export default function App() {
  const qc = useQueryClient()
  const { data } = useCatalog()
  const roots = useRoots()
  const patch = usePatchProject()
  const { rail, settings, selectedId, adding, toasts, theme, diffColors, sidebarCollapsed, set } = useStore()
  // ⌘1..⌘9: proyectos fijados.
  usePinnedShortcuts()

  // ⌘B contrae o expande la barra lateral; ⌘, abre o cierra Ajustes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.metaKey || e.shiftKey || e.altKey) return
      const s = useStore.getState()
      if (e.key.toLowerCase() === 'b') {
        e.preventDefault()
        s.set({ sidebarCollapsed: !s.sidebarCollapsed })
      } else if (e.key === ',') {
        e.preventDefault()
        s.set({ settings: s.settings ? null : 'general' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    applyTheme(theme)
    return onSystemThemeChange(() => applyTheme(theme))
  }, [theme])
  useEffect(() => applyDiffColors(diffColors), [diffColors])
  const projects = data?.projects ?? []
  const selected = projects.find((p) => p.id === selectedId) ?? null

  // Eventos del motor: salida de terminales y fin de sesión.
  useEffect(
    () =>
      window.kerbero.onEvent((ev) => {
        if (ev.method.startsWith('agent.')) return handleAgentEvent(ev)
        // Lo que cambió por fuera de la pestaña (auto-fetch, lote) también refresca su vista Git.
        const touched = (p: Project): void => {
          patch(p)
          void qc.invalidateQueries({ queryKey: ['git', p.id] })
        }
        if (ev.method === 'projects.changed') return (ev.params.projects as Project[]).forEach(touched)
        if (ev.method === 'git.bulkItem') {
          const b = ev.params as BulkItem
          if (b.project && (b.status === 'ok' || b.status === 'error')) touched(b.project)
        }
        if (ev.method === 'git.autoFetch') {
          const behind = ev.params.newlyBehind as { name: string; behind: number }[]
          if (behind.length) {
            void rpc<GitPrefs>('git.prefs')
              .then((pr) => {
                if (!pr.notify) return
                const names = behind.map((b) => `${b.name} (↓${b.behind})`).join(', ')
                notify(
                  behind.length === 1 ? '1 proyecto tiene commits nuevos' : `${behind.length} proyectos tienen commits nuevos`,
                  names
                )
              })
              .catch(() => {})
          }
          return
        }
        if (ev.method.startsWith('git.')) return handleGitEvent(ev)
        if (ev.method === 'engine.exit') return resetActivity()
        if (ev.method === 'app.warning') return useStore.getState().toast(String(ev.params?.message ?? ''), 'error')
        if (ev.method === 'engine.ready') return void loadActivity().catch(() => {})
        if (!ev.method.startsWith('pty.')) return
        const ended = handleTerminalEvent(ev)
        if (ended) {
          const s = useStore.getState()
          s.set({ sessions: s.sessions.map((x) => (x.id === ended ? { ...x, exited: true } : x)) })
        }
      }),
    []
  )

  useEffect(() => {
    void loadActivity().catch(() => {})
  }, [])

  // Al iniciar: reescanea las carpetas raíz para reflejar el estado real del disco.
  useEffect(() => {
    void rpc('projects.scan')
      .then(() => qc.invalidateQueries({ queryKey: ['catalog'] }))
      .catch(() => {})
  }, [qc])

  // Al volver a la ventana: refresca Git del proyecto abierto (pudo cambiar desde fuera).
  useEffect(() => {
    const onFocus = (): void => {
      const id = useStore.getState().selectedId
      if (id == null) return
      void rpc<Project>('projects.refresh', { projectId: id })
        .then((p) => {
          patch(p)
          void qc.invalidateQueries({ queryKey: ['git', id] })
        })
        .catch(() => {})
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qc])

  const noRoots = roots.data?.length === 0 && projects.length === 0

  return (
    // Rejilla de tres columnas fija; contraer solo anima anchos y márgenes (nada se desmonta):
    //  · la franja de título ocupa toda la fila superior;
    //  · la vista principal se monta encima: extendida llega hasta arriba, contraída baja bajo la franja.
    <div
      className="relative grid h-full bg-panel transition-[grid-template-columns] duration-200 ease-out motion-reduce:transition-none"
      style={{
        gridTemplateColumns: `52px ${sidebarCollapsed ? 0 : 286}px minmax(0, 1fr)`,
        gridTemplateRows: '40px minmax(0, 1fr)'
      }}
    >
      {/* Franja de título: semáforos de macOS y botón de la barra lateral. */}
      <div className="drag flex items-center pl-[96px]" style={{ gridColumn: '1 / -1', gridRow: 1 }}>
        <button
          type="button"
          aria-label={sidebarCollapsed ? 'Mostrar barra lateral' : 'Ocultar barra lateral'}
          title={`${sidebarCollapsed ? 'Mostrar' : 'Ocultar'} barra lateral (⌘B)`}
          aria-pressed={!sidebarCollapsed}
          onClick={() => set({ sidebarCollapsed: !sidebarCollapsed })}
          className="flex size-7 items-center justify-center rounded-[7px] border-0 bg-transparent text-muted hover:bg-hover hover:text-ink"
        >
          <PanelLeft size={16} strokeWidth={1.7} />
        </button>
      </div>
      <div className="flex min-h-0" style={{ gridColumn: 1, gridRow: 2 }}>
        <Sidebar slot="rail" />
      </div>
      {/* El panel conserva su ancho mientras la columna se cierra: se recorta, no se reacomoda. */}
      <div className="flex min-h-0 overflow-hidden" style={{ gridColumn: 2, gridRow: 2 }} inert={sidebarCollapsed}>
        <Sidebar slot="list" />
      </div>
      <div
        className={`z-[1] flex min-h-0 min-w-0 overflow-hidden rounded-tl-[12px] border-t border-l bg-surface transition-[margin-top,border-color] duration-200 ease-out motion-reduce:transition-none ${
          sidebarCollapsed ? 'mt-10 border-line' : 'mt-0 border-t-transparent border-l-line'
        }`}
        style={{ gridColumn: 3, gridRow: '1 / 3' }}
      >
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {rail === 'cambios' ? (
          <ChangesView />
        ) : rail === 'buscar' ? (
          <SearchView />
        ) : selected ? (
          <ProjectView key={selected.id} project={selected} />
        ) : (
          <>
            <div className="drag h-12 flex-none border-b border-line-soft" />
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <Logo className="mb-2" />
              <div className="text-[24px] font-medium tracking-tight">
                {noRoots ? 'Centraliza tus proyectos' : 'Elige un proyecto'}
              </div>
              <div className="max-w-md text-[13.5px] leading-relaxed text-sub">
                {noRoots
                  ? 'Crea un entorno: elige una carpeta y marca qué subcarpetas son proyectos. Kerbero lee su estado de Git sin modificar nada.'
                  : 'Selecciona un proyecto en la barra lateral para trabajar con el agente, la terminal y Git.'}
              </div>
              {noRoots && (
                <Button variant="primary" className="mt-2" onClick={() => set({ adding: 'entorno' })}>
                  Crear entorno
                </Button>
              )}
            </div>
          </>
        )}
      </main>
      </div>

      {settings && <SettingsDialog section={settings} onSection={(x) => set({ settings: x })} onClose={() => set({ settings: null })} />}

      {adding === 'entorno' ? (
        <GroupDialog
          groups={data?.groups ?? []}
          onClose={() => set({ adding: false })}
          onCreated={(name) => set({ envOpen: name, rail: 'proyectos' })}
        />
      ) : (
        adding && <AddDialog />
      )}
      <CommandPalette />
      <CommandRunnerHost />

      <div className="pointer-events-none absolute right-4 bottom-4 z-50 flex flex-col items-end gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            role="status"
            className={`selectable pointer-events-auto max-w-md rounded-xl border px-3.5 py-2.5 text-[12.5px] leading-snug whitespace-pre-wrap shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)] ${
              t.kind === 'error' ? 'border-danger-line bg-danger-bg text-danger' : 'border-line bg-card text-ink'
            }`}
          >
            {t.text}
            {t.action && (
              <div className="mt-2 flex justify-end">
                <Button
                  size="sm"
                  onClick={() => {
                    t.action!.run()
                    useStore.getState().dismissToast(t.id)
                  }}
                >
                  {t.action.label}
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
