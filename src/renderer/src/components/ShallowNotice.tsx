import { History } from 'lucide-react'
import type { GitStatus, Project } from '@shared/types'
import type { RunGit } from './GitToolbar'
import { Button } from './ui'

/** git.status trae estos campos aunque @shared/types aún no los declare. */

/** Aviso de clon superficial (historia incompleta) con la acción para traer la historia completa. */
export default function ShallowNotice({ p, st, run, busy }: { p: Project; st: GitStatus | undefined; run: RunGit; busy: boolean }) {
  if (!st?.shallow) return null
  const unshallow = async (): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: `¿Traer la historia completa de ${p.name}?`,
      detail: 'Descarga del remoto todos los commits que faltan (git fetch --unshallow). En repositorios grandes puede tardar y ocupar bastante espacio.',
      confirmLabel: 'Traer historia'
    })
    if (ok) run('git.unshallow', {}, 'Historia completa descargada')
  }
  return (
    <div role="status" className="flex items-center gap-2.5 rounded-xl border border-line bg-panel px-3.5 py-2.5 text-[12.5px]">
      <History size={14} className="flex-none text-warn-ink" aria-hidden />
      <span className="min-w-0 flex-1 text-ink">
        Este clon tiene la historia incompleta.{' '}
        <span className="text-muted">El historial, blame y las comparaciones solo llegan hasta los commits descargados.</span>
      </span>
      <Button size="sm" disabled={busy} onClick={() => void unshallow()}>
        Traer historia completa
      </Button>
    </div>
  )
}
