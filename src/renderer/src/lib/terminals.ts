import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { EngineEvent } from '@shared/types'
import { rpc } from './api'
import { useStore } from './store'

interface Entry {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  opened: boolean
  /** Momento del último dato recibido del pty (para saber cuándo el shell quedó en reposo). */
  lastData: number
}

// Las terminales viven fuera de React para sobrevivir a cambios de pestaña y de proyecto.
const registry = new Map<string, Entry>()

export async function createTerminal(projectId: number, command?: string): Promise<string> {
  const id = await rpc<string>('pty.spawn', { projectId, cols: 100, rows: 30 })
  const term = new Terminal({
    fontFamily: "'JetBrains Mono Variable', Menlo, monospace",
    fontSize: 12.5,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 8000,
    macOptionIsMeta: true,
    theme: {
      background: '#15181d',
      foreground: '#d5dbe2',
      cursor: '#7ee0a1',
      selectionBackground: '#3a4658',
      black: '#15181d',
      brightBlack: '#5c6672',
      green: '#7ee0a1',
      yellow: '#f0b83e',
      red: '#f07178',
      blue: '#7aa8f0',
      magenta: '#c792ea',
      cyan: '#6fd3d0'
    }
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const host = document.createElement('div')
  host.style.height = '100%'
  term.onData((data) => void rpc('pty.write', { id, data }).catch(() => {}))
  term.onResize(({ cols, rows }) => void rpc('pty.resize', { id, cols, rows }).catch(() => {}))
  registry.set(id, { term, fit, host, opened: false, lastData: 0 })
  if (command) void whenShellReady(id).then(() => rpc('pty.write', { id, data: command + '\r' }).catch(() => {}))
  return id
}

/**
 * Espera a que el shell haya pintado su prompt: primer dato del pty y luego 150 ms sin salida
 * (zsh con plugins tarda distinto en cada equipo). Como mucho 4 s.
 */
function whenShellReady(id: string): Promise<void> {
  const start = Date.now()
  return new Promise((resolve) => {
    const tick = (): void => {
      const e = registry.get(id)
      const now = Date.now()
      if (!e || now - start > 4000 || (e.lastData > 0 && now - e.lastData >= 150)) return resolve()
      setTimeout(tick, 50)
    }
    tick()
  })
}

/**
 * Abre una terminal nueva del proyecto, cambia a la pestaña Terminal y ejecuta el comando.
 * Para lo que git no puede hacer sin TTY: credenciales, passphrase SSH, host-keys, mergetool.
 */
export async function runInTerminal(projectId: number, command?: string, label?: string): Promise<string> {
  const id = await createTerminal(projectId, command)
  const s = useStore.getState()
  s.set({
    sessions: [...s.sessions, { id, projectId, label: label ?? command?.split(' ').slice(0, 2).join(' ') ?? 'zsh', exited: false }],
    activeSession: { ...s.activeSession, [projectId]: id },
    selectedId: projectId,
    rail: 'proyectos',
    tab: 'terminal'
  })
  return id
}

export function attachTerminal(id: string, container: HTMLElement): void {
  const e = registry.get(id)
  if (!e) return
  container.replaceChildren(e.host)
  if (!e.opened) {
    e.term.open(e.host)
    e.opened = true
  }
  fitTerminal(id)
  e.term.focus()
}

export function fitTerminal(id: string): void {
  const e = registry.get(id)
  if (!e?.opened || !e.host.isConnected) return
  try {
    e.fit.fit()
  } catch {
    /* contenedor sin tamaño todavía */
  }
}

export function disposeTerminal(id: string): void {
  void rpc('pty.kill', { id }).catch(() => {})
  const e = registry.get(id)
  e?.term.dispose()
  e?.host.remove()
  registry.delete(id)
}

/** Enruta eventos pty.* del motor. Devuelve el id de la sesión que terminó, si aplica. */
export function handleTerminalEvent(ev: EngineEvent): string | null {
  const e = registry.get(ev.params?.id)
  if (ev.method === 'pty.data' && e) {
    e.lastData = Date.now()
    const bin = atob(ev.params.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    e.term.write(bytes)
  } else if (ev.method === 'pty.exit') {
    e?.term.write('\r\n\x1b[2m[sesión terminada]\x1b[0m\r\n')
    return ev.params.id
  }
  return null
}
