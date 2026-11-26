import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

/**
 * Red de seguridad por si el motor se queda colgado. Las operaciones git y el clon no la
 * llevan: el motor ya corta cada comando git por inactividad y uno largo que avanza
 * (clone de varios GB, hooks con tests) no debe fallar en la UI mientras sigue trabajando.
 */
const CALL_TIMEOUT_MS = 15 * 60 * 1000
const NO_TIMEOUT = (method: string): boolean => method.startsWith('git.') || method === 'projects.clone'

/** Cliente JSON-RPC (una línea por mensaje, stdio) del Core Engine en Rust. */
export class Engine {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private restarts = 0
  private stopped = false

  constructor(
    private bin: string,
    private dbPath: string,
    private onEvent: (method: string, params: unknown) => void
  ) {}

  private ready: Promise<void> = Promise.resolve()

  /** Arranca en segundo plano; las llamadas esperan a que el motor esté listo. */
  start(): void {
    this.ready = loginShellPath().then((PATH) => this.spawn({ ...process.env, PATH }))
  }

  private spawn(env: NodeJS.ProcessEnv): void {
    const child = spawn(this.bin, ['--db', this.dbPath], { env })
    this.child = child
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line))
    child.stderr.on('data', (d) => console.error('[engine]', String(d).trimEnd()))
    child.on('error', (e) => this.failAll(new Error(`No se pudo iniciar el motor: ${e.message}`)))
    child.on('exit', (code) => {
      this.child = null
      this.failAll(new Error(`El motor terminó (código ${code})`))
      if (!this.stopped && this.restarts < 3) {
        this.restarts++
        setTimeout(() => !this.stopped && this.spawn(env), 800)
      }
      this.onEvent('engine.exit', { code })
    })
  }

  private onLine(line: string): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(msg.error.message ?? 'Error del motor'))
      else p.resolve(msg.result)
    } else if (msg.method) {
      this.onEvent(msg.method, msg.params)
    }
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  async call(method: string, params?: unknown): Promise<unknown> {
    await this.ready
    const child = this.child
    if (!child) throw new Error('El motor no está en ejecución')
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (this.pending.delete(id)) reject(new Error(`El motor no respondió a ${method} a tiempo`))
        },
        NO_TIMEOUT(method) ? 2 ** 31 - 1 : CALL_TIMEOUT_MS
      )
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n')
    })
  }

  stop(): void {
    this.stopped = true
    this.child?.stdin.end()
  }
}

/**
 * Una app lanzada desde Finder no hereda el PATH del shell: se lee del login shell.
 * Un zsh interactivo ignora SIGTERM y puede quedarse esperando stdin, así que se
 * lanza sin stdin y se corta con SIGKILL si no responde.
 */
function loginShellPath(): Promise<string> {
  const fallback = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      const m = /__K__(.*?)__K__/s.exec(out)
      resolve(m && m[1] ? m[1] : fallback)
    }
    const child = spawn(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__K__%s__K__" "$PATH"'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true
    })
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      finish()
    }, 4000)
    child.stdout.on('data', (d) => {
      out += String(d)
      if (/__K__.*__K__/s.test(out)) finish()
    })
    child.on('error', finish)
    child.on('exit', finish)
  })
}
