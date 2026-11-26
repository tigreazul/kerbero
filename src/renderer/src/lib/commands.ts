import { useQuery } from '@tanstack/react-query'
import { create } from 'zustand'
import type { CommandList, CustomCommand, Project, ResolvedCommand } from '@shared/types'
import { errText, rpc } from './api'
import { queryClient } from './qc'
import { useStore } from './store'
import { runInTerminal } from './terminals'

/** Comandos que aplican al proyecto (globales, de su grupo, del proyecto y del repo). Sin proyecto: todos. */
export function useCommandList(projectId: number | null) {
  return useQuery({
    queryKey: ['commands', projectId ?? 'all'],
    queryFn: () => rpc<CommandList>('commands.list', projectId != null ? { projectId } : {})
  })
}

// ───────────────────────── diálogos (los dibuja CommandRunnerHost) ─────────────────────────

export type RunnerDialog = (
  | { kind: 'trust'; projectName: string; commands: CustomCommand[]; done: (ok: boolean) => void }
  | { kind: 'inputs'; name: string; labels: string[]; done: (values: Record<string, string> | null) => void }
  | {
      kind: 'confirm'
      name: string
      command: string
      cwd: string | null
      /** false en los comandos del repo: siempre se confirman. */
      allowSkip: boolean
      done: (r: { ok: boolean; skip: boolean }) => void
    }
) & { seq?: number }

interface RunnerState {
  dialog: RunnerDialog | null
  /** Cierra el diálogo abierto con su respuesta de "cancelar". */
  cancel: (() => void) | null
}

export const useCommandRunner = create<RunnerState>(() => ({ dialog: null, cancel: null }))

/** Abre un diálogo y espera la respuesta. Si había otro abierto, se cancela. */
let dialogSeq = 0

function ask<T>(make: (done: (v: T) => void) => RunnerDialog, cancelValue: T): Promise<T> {
  useCommandRunner.getState().cancel?.()
  return new Promise<T>((resolve) => {
    let settled = false
    const finish = (v: T): void => {
      if (settled) return
      settled = true
      if (useCommandRunner.getState().dialog === dialog) useCommandRunner.setState({ dialog: null, cancel: null })
      resolve(v)
    }
    // seq distinto por diálogo: el host lo usa como key y nada se hereda del anterior.
    const dialog: RunnerDialog = { ...make(finish), seq: ++dialogSeq }
    useCommandRunner.setState({ dialog, cancel: () => finish(cancelValue) })
  })
}

// ───────────────────────── confirmaciones recordadas ─────────────────────────

const SKIP_KEY = 'kerbero.commands.skipConfirm'

function readSkips(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SKIP_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** La clave incluye el comando ya armado (con la ruta del proyecto): otro proyecto vuelve a preguntar. */
function skipKey(cmd: CustomCommand, template: string): string {
  return `${cmd.id}\u0000${template}`
}

function shouldSkip(cmd: CustomCommand, template: string): boolean {
  if (cmd.scope === 'repo' || cmd.id == null) return false
  return readSkips().includes(skipKey(cmd, template))
}

function rememberSkip(cmd: CustomCommand, template: string): void {
  if (cmd.scope === 'repo' || cmd.id == null) return
  const k = skipKey(cmd, template)
  const list = readSkips().filter((x) => x !== k)
  list.push(k)
  try {
    localStorage.setItem(SKIP_KEY, JSON.stringify(list.slice(-200)))
  } catch {
    /* sin almacenamiento: se seguirá preguntando */
  }
}

// ───────────────────────── variables ─────────────────────────

/** Etiquetas de ${input:…} de una plantilla, en orden y sin repetir (igual que el motor). */
export function inputLabels(template: string): string[] {
  const out: string[] = []
  const re = /\$\{([^}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(template))) {
    const v = m[1]!.trim()
    if (v.startsWith('input:')) {
      const label = v.slice('input:'.length)
      if (label.trim() && !out.includes(label)) out.push(label)
    }
  }
  return out
}

// ───────────────────────── confianza en los comandos del repo ─────────────────────────

/**
 * Muestra los comandos de .kerbero/commands.json y, si el usuario los acepta, guarda la huella.
 * Devuelve la lista vigente si quedaron aceptados, o null si canceló.
 */
export async function reviewRepoCommands(project: Project): Promise<CommandList | null> {
  const list = await rpc<CommandList>('commands.list', { projectId: project.id })
  if (!list.repoFile) throw new Error('Este proyecto no tiene .kerbero/commands.json')
  if (list.repoError) throw new Error(`El archivo de comandos del repo tiene errores: ${list.repoError}`)
  if (!list.repoHash) throw new Error('No se pudo leer el archivo de comandos del repo')
  const ok = await ask<boolean>(
    (done) => ({ kind: 'trust', projectName: project.name, commands: list.commands.filter((c) => c.scope === 'repo'), done }),
    false
  )
  if (!ok) return null
  await rpc('commands.trustRepo', { projectId: project.id, hash: list.repoHash })
  void queryClient.invalidateQueries({ queryKey: ['commands'] })
  return { ...list, repoTrusted: true }
}

// ───────────────────────── ejecución ─────────────────────────

async function run(cmd: CustomCommand, project: Project): Promise<void> {
  let template = cmd.command
  if (cmd.scope === 'repo') {
    let list = await rpc<CommandList>('commands.list', { projectId: project.id })
    if (!list.repoTrusted) {
      const trusted = await reviewRepoCommands(project)
      if (!trusted) return
      list = trusted
    }
    // El archivo pudo cambiar desde que se abrió la lista: se usa lo que hay ahora.
    const fresh = list.commands.find((c) => c.scope === 'repo' && c.index === cmd.index)
    if (!fresh || fresh.command !== cmd.command) {
      void queryClient.invalidateQueries({ queryKey: ['commands'] })
      throw new Error('Los comandos del repo cambiaron: vuelve a abrir la lista')
    }
    template = fresh.command
  }

  const labels = inputLabels(template)
  let inputs: Record<string, string> = {}
  if (labels.length) {
    const values = await ask<Record<string, string> | null>((done) => ({ kind: 'inputs', name: cmd.name, labels, done }), null)
    if (!values) return
    inputs = Object.fromEntries(labels.map((l) => [`input:${l}`, values[l] ?? '']))
  }

  const resolved = await rpc<ResolvedCommand>('commands.resolve', {
    projectId: project.id,
    source: cmd.scope === 'repo' ? 'repo' : 'db',
    ...(cmd.scope === 'repo' ? { index: cmd.index } : { id: cmd.id }),
    inputs
  })

  if (!shouldSkip(cmd, resolved.command)) {
    const r = await ask<{ ok: boolean; skip: boolean }>(
      (done) => ({
        kind: 'confirm',
        name: cmd.name,
        command: resolved.command,
        cwd: resolved.cwd,
        allowSkip: cmd.scope !== 'repo' && cmd.id != null,
        done
      }),
      { ok: false, skip: false }
    )
    if (!r.ok) return
    if (r.skip) rememberSkip(cmd, resolved.command)
  }

  await runInTerminal(project.id, resolved.command, cmd.name)
}

/**
 * Ejecuta un comando personalizado en la terminal del proyecto: exige aceptar los del repo, pide
 * los ${input:…} y muestra el comando armado antes de ejecutarlo. Los errores se avisan con un
 * toast; la promesa no se rechaza.
 */
export async function runCustomCommand(cmd: CustomCommand, project: Project): Promise<void> {
  try {
    await run(cmd, project)
  } catch (e) {
    useStore.getState().toast(errText(e), 'error')
  }
}
