import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { errText, rpc } from '../lib/api'
import { useCatalog } from '../lib/queries'
import Heatmap, { type Activity } from './Heatmap'
import { SectionLabel } from './ui'
import { groupOptions } from '../lib/groups'

const DAYS = 365

/** Actividad de todos los proyectos o de un grupo (stats.group). */
export default function GroupActivity({ days = DAYS }: { days?: number }) {
  const { data: catalog } = useCatalog()
  const [group, setGroup] = useState('')
  const stats = useQuery({
    queryKey: ['stats', 'group', group, days],
    queryFn: () => rpc<Activity>('stats.group', { ...(group ? { group } : {}), days }),
    staleTime: 5 * 60_000
  })

  return (
    <div>
      <SectionLabel
        right={
          <select
            aria-label="Grupo"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            className="rounded-lg border border-line-strong bg-card px-2 py-1 text-[12px] outline-none focus:border-focus"
          >
            <option value="">Todos</option>
            {groupOptions((catalog?.groups ?? [])).map((g) => (
              <option key={g.name} value={g.name}>
                {g.label}
              </option>
            ))}
          </select>
        }
      >
        Actividad{stats.data ? ` · ${stats.data.projects} ${stats.data.projects === 1 ? 'proyecto' : 'proyectos'}` : ''}
      </SectionLabel>
      <div className="rounded-xl border border-line p-3.5">
        {stats.isPending ? (
          <div className="py-2 text-[12.5px] text-muted">Leyendo el historial…</div>
        ) : stats.isError ? (
          <div className="py-2 text-[12.5px] text-danger">No se pudo leer la actividad: {errText(stats.error)}</div>
        ) : (
          <>
            <Heatmap activity={stats.data} days={days} />
            {stats.data.failed > 0 && (
              <div className="mt-2 text-[12px] text-warn-ink">
                {stats.data.failed} {stats.data.failed === 1 ? 'proyecto no se pudo leer' : 'proyectos no se pudieron leer'}.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
