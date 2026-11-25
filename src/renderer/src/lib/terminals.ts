import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { EngineEvent } from '@shared/types'
import { rpc } from './api'

interface Entry {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  opened: boolean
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
  registry.set(id, { term, fit, host, opened: false })
  if (command) setTimeout(() => void rpc('pty.write', { id, data: command + '\r' }).catch(() => {}), 700)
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
