import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Group } from '@shared/types'
import { errText, rpc } from './api'
import type { Catalog } from './queries'
import { useStore } from './store'

/** Colores para entornos nuevos (los mismos que asigna el motor). */
export const PALETTE = [
  '#2563eb', '#16a34a', '#db2777', '#e08a1e', '#0d9488', '#e11d48',
  '#7c3aed', '#0891b2', '#ca8a04', '#4f46e5', '#be185d', '#65a30d'
]

const byName = (a: Group, b: Group): number => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })

export interface EnvNode {
  group: Group
  children: Group[]
}

/**
 * Entornos de primer nivel con sus subentornos, por nombre. Un subentorno cuyo entorno ya no
 * existe se muestra en el primer nivel (el motor lo corrige en la próxima limpieza).
 */
export function groupTree(groups: Group[]): EnvNode[] {
  const names = new Set(groups.map((g) => g.name))
  const top = groups.filter((g) => !g.parent || !names.has(g.parent)).sort(byName)
  return top.map((group) => ({
    group,
    children: groups.filter((g) => g.parent === group.name).sort(byName)
  }))
}

/** Color con que se pinta un grupo: el de su entorno si es subentorno. */
export function groupColor(groups: Group[], name: string): string {
  const g = groups.find((x) => x.name === name)
  if (!g) return '#636b78'
  const parent = g.parent ? groups.find((x) => x.name === g.parent) : undefined
  return (parent ?? g).color
}

/** «Entorno › subentorno» o solo el nombre si es de primer nivel. */
export function groupLabel(groups: Group[], name: string): string {
  const g = groups.find((x) => x.name === name)
  return g?.parent ? `${g.parent} › ${g.name}` : name
}

/** Grupos en el orden del árbol (entorno, sus subentornos, siguiente entorno…) con su etiqueta. */
export function groupOptions(groups: Group[]): { name: string; label: string; depth: 0 | 1 }[] {
  return groupTree(groups).flatMap((n) => [
    { name: n.group.name, label: n.group.name, depth: 0 as const },
    ...n.children.map((c) => ({ name: c.name, label: `${n.group.name} › ${c.name}`, depth: 1 as const }))
  ])
}

/**
 * Valor configurado para un grupo, o el de su entorno si el subentorno no tiene uno propio
 * (p. ej. la identidad git esperada). `owner` es el grupo del que salió.
 */
export function inherited<T>(groups: Group[], map: Record<string, T> | undefined, name: string): { value?: T; owner?: string } {
  if (!map) return {}
  if (map[name]) return { value: map[name], owner: name }
  const parent = groups.find((g) => g.name === name)?.parent
  return parent && map[parent] ? { value: map[parent], owner: parent } : {}
}

type GroupOp =
  | { op: 'create'; name: string; color?: string }
  /** `path`: carpeta raíz nueva; null = quitarle la carpeta. Ausente = no se toca. */
  | { op: 'update'; name: string; color?: string; path?: string | null }
  /** Quita de la lista (oculta sus proyectos); cada nombre arrastra a sus subentornos. */
  | { op: 'remove'; names: string[] }

/** Crear, mover, recolorear o quitar entornos; deja los grupos nuevos en la caché del catálogo. */
export function useGroupOp() {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  return useMutation({
    mutationFn: async ({ op, ...params }: GroupOp): Promise<Group[]> => {
      const r = await rpc<Group[] | { groups: Group[] }>(`groups.${op}`, params)
      return Array.isArray(r) ? r : r.groups
    },
    onSuccess: (groups, vars) => {
      // Al quitar un entorno sus proyectos se ocultan: fuera de la caché ya, no tras el refetch.
      qc.setQueryData<Catalog>(['catalog'], (old) => {
        if (!old) return old
        if (vars.op !== 'remove') return { ...old, groups }
        return { ...old, groups, projects: old.projects.filter((p) => !vars.names.includes(p.groupName)) }
      })
      void qc.invalidateQueries({ queryKey: ['catalog'] })
    },
    onError: (e) => toast(errText(e), 'error')
  })
}
