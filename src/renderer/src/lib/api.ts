import type { Project } from '@shared/types'

/** Llama un método del Core Engine; lanza Error con el mensaje del motor si falla. */
export async function rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
  const res = await window.kerbero.rpc(method, params)
  if (!res.ok) throw new Error(res.error)
  return res.result as T
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

export function fmtDate(ts: number | null | undefined): string {
  if (!ts) return 'sin registro'
  const d = new Date(ts * 1000)
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export function fmtAgo(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 60) return 'ahora'
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`
  if (s < 86400 * 7) return `hace ${Math.floor(s / 86400)} d`
  return fmtDate(ts)
}

export function branchText(p: Project): string {
  if (!p.hasGit) return 'Sin repositorio git'
  const b = p.branch ?? 'sin rama'
  return p.lastCommitAt ? `${b} · ${fmtDate(p.lastCommitAt)}` : b
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
