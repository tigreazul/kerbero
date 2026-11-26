import { useEffect, useRef, useState } from 'react'
import { errText, rpc } from './api'

let seq = 0
const newJob = (): string => `job-${Date.now().toString(36)}-${(seq++).toString(36)}`

/**
 * Llamada de IA cancelable. `run` envía `jobId` al motor; `cancel` mata el proceso del
 * proveedor (ai.cancel) y descarta la respuesta. Al desmontar se cancela sola.
 */
export function useAiJob<T>() {
  const [busy, setBusy] = useState(false)
  const [secs, setSecs] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const job = useRef<string | null>(null)

  useEffect(() => {
    if (!busy) return
    const t0 = Date.now()
    setSecs(0)
    const h = window.setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 1000)
    return () => window.clearInterval(h)
  }, [busy])

  const cancel = (): void => {
    const j = job.current
    job.current = null
    setBusy(false)
    if (j) void rpc('ai.cancel', { jobId: j }).catch(() => {})
  }

  useEffect(
    () => () => {
      const j = job.current
      job.current = null
      if (j) void rpc('ai.cancel', { jobId: j }).catch(() => {})
    },
    []
  )

  /** Devuelve el resultado, o null si se canceló o falló (el error queda en `error`). */
  const run = async (method: string, params: Record<string, unknown>): Promise<T | null> => {
    const j = newJob()
    job.current = j
    setBusy(true)
    setError(null)
    try {
      const out = await rpc<T>(method, { ...params, jobId: j })
      return job.current === j ? out : null
    } catch (e) {
      if (job.current === j) setError(errText(e))
      return null
    } finally {
      if (job.current === j) {
        job.current = null
        setBusy(false)
      }
    }
  }

  return { run, cancel, busy, secs, error, setError }
}
