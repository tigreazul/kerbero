import { useMemo } from 'react'
import { Avatar } from './ui'

/** Respuesta de stats.project / stats.group. */
export interface Activity {
  /** Fecha local AAAA-MM-DD → commits (solo días con actividad). */
  days: Record<string, number>
  total: number
  mine: number
  authors: { name: string; email: string; commits: number }[]
  projects: number
  failed: number
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
const ROWS = ['Lun', '', 'Mié', '', 'Vie', '', '']
/** Fondo por nivel: tokens del tema (bg-seg y el verde «ok» con opacidad) para que sigan al modo oscuro. */
const LEVELS = ['bg-seg', 'bg-ok/25', 'bg-ok/50', 'bg-ok/75', 'bg-ok']
const CELL = 11
const GAP = 3

/** Clave AAAA-MM-DD en hora local (nunca toISOString, que pasa a UTC). */
const keyOf = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const plural = (n: number): string => `${n.toLocaleString('es')} ${n === 1 ? 'commit' : 'commits'}`

interface Cell {
  key: string
  date: Date
  n: number
  /** Fuera del período (antes del inicio o después de hoy). */
  out: boolean
}

function buildWeeks(days: number, counts: Record<string, number>): { weeks: Cell[][]; max: number } {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (Math.max(1, days) - 1))
  // Lunes de la semana del inicio.
  const first = new Date(start.getFullYear(), start.getMonth(), start.getDate() - ((start.getDay() + 6) % 7))
  const weeks: Cell[][] = []
  let max = 0
  for (let w = 0; ; w++) {
    const col: Cell[] = []
    for (let i = 0; i < 7; i++) {
      const date = new Date(first.getFullYear(), first.getMonth(), first.getDate() + w * 7 + i)
      const key = keyOf(date)
      const out = date < start || date > today
      const n = out ? 0 : (counts[key] ?? 0)
      if (n > max) max = n
      col.push({ key, date, n, out })
    }
    weeks.push(col)
    if (col[6]!.date >= today) break
  }
  return { weeks, max }
}

const level = (n: number, max: number): number => (n <= 0 || max <= 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((n / max) * 4))))

/** Calendario de contribuciones: una columna por semana (lunes a domingo), 5 niveles de color. */
export default function Heatmap({ activity, days }: { activity: Activity; days: number }) {
  const { weeks, max } = useMemo(() => buildWeeks(days, activity.days), [days, activity.days])

  // Etiqueta de mes en la columna donde cae el día 1 (o en la primera columna, salvo que el
  // mes siguiente empiece enseguida: las dos etiquetas se pisarían).
  const months = weeks.map((col, i) => {
    const firstIn = col.find((c) => !c.out)
    if (!firstIn) return null
    const one = col.find((c) => !c.out && c.date.getDate() === 1)
    if (i === 0 && !one) {
      const soon = weeks.slice(1, 3).some((w) => w.some((c) => !c.out && c.date.getDate() === 1))
      return soon ? null : MONTHS[firstIn.date.getMonth()]!
    }
    return one ? MONTHS[one.date.getMonth()]! : null
  })

  const activeDays = Object.values(activity.days).filter((n) => n > 0).length
  const width = weeks.length * (CELL + GAP)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[12.5px] text-sub">
        <span>
          <span className="font-semibold text-ink">{plural(activity.total)}</span> en los últimos {days} días
        </span>
        <span>
          <span className="font-semibold text-ink">{activity.mine.toLocaleString('es')}</span> tuyos
        </span>
        <span>
          {activeDays} {activeDays === 1 ? 'día' : 'días'} con actividad
        </span>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="flex gap-1.5" style={{ minWidth: width + 30 }}>
          <div aria-hidden className="flex flex-none flex-col pt-[18px] text-[10px] text-muted" style={{ gap: GAP }}>
            {ROWS.map((r, i) => (
              <span key={i} className="leading-none" style={{ height: CELL, width: 24 }}>
                {r}
              </span>
            ))}
          </div>
          <div className="flex flex-col">
            <div aria-hidden className="relative h-[18px] text-[10px] text-muted" style={{ width }}>
              {months.map(
                (m, i) =>
                  m && (
                    <span key={i} className="absolute top-0 leading-none" style={{ left: i * (CELL + GAP) }}>
                      {m}
                    </span>
                  )
              )}
            </div>
            <div
              role="img"
              aria-label={`Actividad: ${plural(activity.total)} en ${activeDays} días de los últimos ${days}`}
              className="flex"
              style={{ gap: GAP }}
            >
              {weeks.map((col, i) => (
                <div key={i} className="flex flex-col" style={{ gap: GAP }}>
                  {col.map((c) =>
                    c.out ? (
                      <span key={c.key} style={{ width: CELL, height: CELL }} />
                    ) : (
                      <span
                        key={c.key}
                        title={`${c.n ? plural(c.n) : 'Sin commits'} el ${c.date.getDate()} ${MONTHS[c.date.getMonth()]} ${c.date.getFullYear()}`}
                        className={`rounded-[3px] ${LEVELS[level(c.n, max)]}`}
                        style={{ width: CELL, height: CELL }}
                      />
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1.5">
          {activity.authors.slice(0, 5).map((a) => (
            <span key={a.email} className="flex min-w-0 items-center gap-1.5 text-[12px]" title={`${a.name} <${a.email}>`}>
              <Avatar name={a.name} email={a.email} size={18} />
              <span className="max-w-[160px] truncate">{a.name}</span>
              <span className="font-mono text-[11px] text-muted">{a.commits}</span>
            </span>
          ))}
          {activity.authors.length === 0 && <span className="text-[12px] text-muted">Sin commits en el período.</span>}
        </div>
        <div aria-hidden className="flex flex-none items-center gap-1 text-[10.5px] text-muted">
          Menos
          {LEVELS.map((c) => (
            <span key={c} className={`rounded-[3px] ${c}`} style={{ width: CELL, height: CELL }} />
          ))}
          Más
        </div>
      </div>
    </div>
  )
}
