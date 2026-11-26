import { useEffect } from 'react'
import type { Project } from '@shared/types'
import { queryClient } from './qc'
import type { Catalog } from './queries'
import { type Sort, useStore } from './store'

/**
 * Proyectos fijados en el orden de los atajos ⌘1..⌘9: el mismo orden que usa la barra lateral
 * (según «Ordenar por»), pero sin filtros ni búsqueda, para que ⌘N no cambie al filtrar.
 */
export function pinnedOrder(projects: Project[], sort: Sort): Project[] {
  return projects
    .filter((p) => p.pinned)
    .sort(
      sort === 'nombre'
        ? (a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
        : (a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
    )
}

/** Número de atajo (1..9) de cada proyecto fijado, por id. */
export function pinnedShortcutMap(projects: Project[], sort: Sort): Map<number, number> {
  return new Map(pinnedOrder(projects, sort).slice(0, 9).map((p, i) => [p.id, i + 1]))
}

function editable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false
  if (t.closest('.xterm')) return true
  if (t.isContentEditable) return true
  const tag = t.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const type = (t as HTMLInputElement).type
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(type)
  }
  return false
}

/** ⌘1..⌘9 seleccionan el N-ésimo proyecto fijado. Llamar una vez (en App). */
export function usePinnedShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return
      if (!/^[1-9]$/.test(e.key)) return
      if (editable(e.target)) return
      const catalog = queryClient.getQueryData<Catalog>(['catalog'])
      if (!catalog) return
      const s = useStore.getState()
      const p = pinnedOrder(catalog.projects, s.sort)[Number(e.key) - 1]
      if (!p) return
      e.preventDefault()
      s.select(p.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
