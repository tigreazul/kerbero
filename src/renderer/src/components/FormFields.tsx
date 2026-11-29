import { useQuery } from '@tanstack/react-query'
import { Folder, Plus, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { DirListing } from '@shared/types'
import { errText, rpc } from '../lib/api'

/** Etiqueta de campo: «Nombre», «Carpetas (opcional)». */
export function FieldLabel({ htmlFor, children, optional, right }: { htmlFor?: string; children: ReactNode; optional?: boolean; right?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <label htmlFor={htmlFor} className="flex-1 text-[13px] font-medium text-ink">
        {children}
        {optional && <span className="ml-1 text-[12px] font-normal text-muted">(opcional)</span>}
      </label>
      {right}
    </div>
  )
}

/** Campo de nombre con un botón-icono a la izquierda (icono fijo o selector, p. ej. de color). */
export function NameField({
  id,
  value,
  onChange,
  placeholder,
  icon,
  autoFocus
}: {
  id: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  /** Contenido del recuadro izquierdo (un icono o un botón). */
  icon: ReactNode
  autoFocus?: boolean
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-[11px] bg-seg px-2 py-[7px] focus-within:ring-1 focus-within:ring-focus">
      <span className="flex size-[30px] flex-none items-center justify-center rounded-[8px] border border-line bg-card text-sub">{icon}</span>
      <input
        id={id}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        maxLength={60}
        className="min-w-0 flex-1 border-0 bg-transparent text-[14px] outline-none placeholder:text-muted"
      />
    </div>
  )
}

const baseName = (p: string): string => p.replace(/\/+$/, '').split('/').pop() || p

/**
 * Lista de carpetas enlazadas: «+ Agregar» abre el selector; también acepta carpetas soltadas
 * desde Finder. `multiple=false` deja una sola (agregar otra la reemplaza).
 */
export function FolderField({
  label,
  folders,
  onChange,
  multiple = true,
  optional,
  hint
}: {
  label: string
  folders: string[]
  onChange: (folders: string[]) => void
  multiple?: boolean
  optional?: boolean
  /** Texto del recuadro vacío. */
  hint: string
}) {
  const single = !multiple && folders.length > 0
  const [over, setOver] = useState(false)
  const add = (paths: string[]): void => {
    const clean = paths.map((p) => p.replace(/\/+$/, '')).filter(Boolean)
    if (!clean.length) return
    onChange(multiple ? [...folders, ...clean.filter((p) => !folders.includes(p))] : [clean[0]!])
  }
  const pick = async (): Promise<void> => {
    const p = await window.kerbero.pickFolder()
    if (p) add([p])
  }
  return (
    <div>
      <FieldLabel
        optional={optional}
        right={
          <button
            type="button"
            onClick={() => void pick()}
            className="flex items-center gap-1.5 rounded-[9px] border-0 bg-seg px-3 py-[6px] text-[13px] font-medium text-ink hover:bg-sel"
          >
            {!single && <Plus size={14} strokeWidth={2} />}
            {single ? 'Cambiar' : 'Agregar'}
          </button>
        }
      >
        {label}
      </FieldLabel>
      <div
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          e.stopPropagation()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          setOver(false)
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          e.stopPropagation()
          add([...e.dataTransfer.files].map((f) => window.kerbero.pathForFile(f)).filter(Boolean))
        }}
        className={`rounded-[11px] border border-dashed ${over ? 'border-focus bg-sel-soft' : 'border-line-strong'} ${
          folders.length ? 'p-1.5' : 'px-4 py-3.5'
        }`}
      >
        {folders.length === 0 ? (
          <div className="text-[13px] text-muted">{hint}</div>
        ) : (
          folders.map((f) => (
            <div key={f} className="group/f flex items-center gap-2.5 rounded-[8px] px-2.5 py-2 hover:bg-hover">
              <Folder size={15} strokeWidth={1.8} className="flex-none text-sub" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">{baseName(f)}</span>
                <span className="block truncate font-mono text-[11px] text-muted" title={f}>
                  {f}
                </span>
              </span>
              <button
                type="button"
                aria-label={`Quitar ${baseName(f)}`}
                onClick={() => onChange(folders.filter((x) => x !== f))}
                className="flex size-6 flex-none items-center justify-center rounded-md border-0 bg-transparent text-muted opacity-0 group-hover/f:opacity-100 hover:bg-sel hover:text-ink focus-visible:opacity-100"
              >
                <X size={13} strokeWidth={2} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

export { baseName }

/**
 * Subcarpetas de `root` para marcar cuáles se agregan como proyectos. También permite agregar
 * la carpeta entera como un único proyecto. `selected` son rutas.
 */
export function SubfolderPicker({
  root,
  selected,
  onChange,
  group
}: {
  root: string
  selected: string[]
  onChange: (paths: string[]) => void
  /** Entorno destino (para no marcar como «ya está» lo que ya es suyo). */
  group?: string
}) {
  const list = useQuery({
    queryKey: ['fs.listDirs', root],
    queryFn: () => rpc<DirListing>('fs.listDirs', { path: root }),
    staleTime: 0
  })
  const inited = useRef<string | null>(null)
  // Selección inicial al cargar: lo que parece proyecto y no está aún; sin subcarpetas, la carpeta entera.
  // Ya pertenece al entorno destino: se muestra marcado y bloqueado, fuera de la selección.
  const already = (g: string | null | undefined): boolean => group != null && g === group
  useEffect(() => {
    const d = list.data
    // Esperar a los datos frescos: la caché puede venir de antes de agregar.
    if (!d || list.isFetching) return
    if (inited.current === d.path) {
      const inside = new Set([d, ...d.dirs].filter((e) => already(e.inGroup)).map((e) => e.path))
      if (selected.some((p) => inside.has(p))) onChange(selected.filter((p) => !inside.has(p)))
      return
    }
    inited.current = d.path
    const fresh = (e: { inGroup?: string | null }): boolean => e.inGroup == null
    if (!d.dirs.length || d.isProject) onChange(fresh(d) ? [d.path] : [])
    else onChange(d.dirs.filter((e) => e.isProject && fresh(e)).map((e) => e.path))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.data, list.isFetching])

  if (list.isPending) return <div className="px-1 py-2 text-[12.5px] text-muted">Leyendo carpetas…</div>
  if (list.isError) return <div className="px-1 py-2 text-[12.5px] text-danger">{errText(list.error)}</div>
  const d = list.data
  const toggle = (p: string, on: boolean): void => onChange(on ? [...selected, p] : selected.filter((x) => x !== p))
  const where = (g: string | null | undefined): string | null =>
    g == null ? null : g === group ? 'ya está aquí' : g ? `en «${g}»` : 'en la lista'
  const row = (key: string, path: string, name: ReactNode, meta: ReactNode, inGroup?: string | null): ReactNode => (
    <label key={key} className={`flex items-center gap-2.5 rounded-[8px] px-2.5 py-[7px] ${already(inGroup) ? 'opacity-60' : 'cursor-pointer hover:bg-hover'}`}>
      <input
        type="checkbox"
        disabled={already(inGroup)}
        checked={already(inGroup) || selected.includes(path)}
        onChange={(e) => toggle(path, e.target.checked)}
      />
      <Folder size={15} strokeWidth={1.8} className="flex-none text-sub" />
      <span className="min-w-0 flex-1 truncate text-[13px]">{name}</span>
      {where(inGroup) && <span className="flex-none text-[11px] text-muted">{where(inGroup)}</span>}
      <span className="flex-none text-[11px] text-muted">{meta}</span>
    </label>
  )
  const subs = d.dirs.filter((e) => !already(e.inGroup)).map((e) => e.path)
  const allOn = subs.length > 0 && subs.every((p) => selected.includes(p))
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 px-1 text-[12px] text-muted">
        <span className="flex-1">
          {d.dirs.length ? `${d.dirs.length} ${d.dirs.length === 1 ? 'carpeta' : 'carpetas'} en ${d.name} · ${selected.length} ${selected.length === 1 ? 'elegida' : 'elegidas'}` : `${d.name} no tiene subcarpetas`}
        </span>
        {subs.length > 1 && (
          <button
            type="button"
            onClick={() => onChange(allOn ? selected.filter((p) => !subs.includes(p)) : [...new Set([...selected, ...subs])])}
            className="border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
          >
            {allOn ? 'Ninguna' : 'Todas'}
          </button>
        )}
      </div>
      <div className="flex max-h-[260px] flex-col overflow-y-auto rounded-[11px] border border-line p-1">
        {row(
          'root',
          d.path,
          <>
            <span className="font-medium">{d.name}</span> <span className="text-muted">— la carpeta entera como un proyecto</span>
          </>,
          d.isProject ? 'proyecto' : '',
          d.inGroup
        )}
        {d.dirs.length > 0 && <div className="mx-2 my-1 h-px bg-line-soft" />}
        {d.dirs.map((e) =>
          row(e.path, e.path, e.name, [e.hasGit ? 'git' : '', e.tech !== 'Desconocido' ? e.tech : ''].filter(Boolean).join(' · '), e.inGroup)
        )}
      </div>
    </div>
  )
}
