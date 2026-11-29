import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { DirListing, Group } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { PALETTE, useGroupOp } from '../lib/groups'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import { FieldLabel, FolderField, NameField, SubfolderPicker, baseName } from './FormFields'
import Modal from './Modal'
import { Button } from './ui'

const listFmt = new Intl.ListFormat('es', { type: 'conjunction' })

/**
 * Crea un entorno: nombre, color y carpeta raíz opcional. De la raíz se listan sus subcarpetas
 * para marcar cuáles entran como proyectos (cada una tal cual). Nada se mueve en disco.
 */
export default function GroupDialog({
  groups,
  onClose,
  onCreated
}: {
  groups: Group[]
  onClose: () => void
  /** Entorno creado (para abrirlo en la barra). */
  onCreated: (name: string) => void
}) {
  const qc = useQueryClient()
  const toast = useStore((s) => s.toast)
  const [name, setName] = useState('')
  const [color, setColor] = useState(PALETTE[groups.length % PALETTE.length]!)
  const [palette, setPalette] = useState(false)
  const [root, setRoot] = useState('')
  const [folders, setFolders] = useState<string[]>([])
  // Nombre propuesto desde la carpeta: si se cambia de carpeta y no se escribió otro, se renueva.
  const [autoName, setAutoName] = useState<string | null>(null)
  // La carpeta ya es raíz de otro entorno y se aceptó pasarla a este.
  const [takeRoot, setTakeRoot] = useState(false)
  const clean = name.trim()
  const taken = groups.some((g) => g.name === clean)
  // Mismo listado que el selector de subcarpetas (comparten caché).
  const listing = useQuery({
    queryKey: ['fs.listDirs', root],
    queryFn: () => rpc<DirListing>('fs.listDirs', { path: root }),
    enabled: !!root,
    staleTime: 0
  })
  const owner = root ? (listing.data?.rootOf ?? null) : null
  // Proyectos marcados que hoy están en otro entorno: al crear pasan a este.
  const leaving = new Map<string, string[]>()
  for (const e of listing.data ? [listing.data, ...listing.data.dirs] : []) {
    if (e.inGroup && e.inGroup !== clean && folders.includes(e.path)) leaving.set(e.inGroup, [...(leaving.get(e.inGroup) ?? []), e.name])
  }

  const create = useMutation({
    mutationFn: () =>
      rpc<{ group: string; ids: number[] }>('groups.create', {
        name: clean,
        color,
        root: root || null,
        folders: root ? folders : [],
        takeRoot: !!owner && takeRoot
      }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      toast(r.ids.length ? `Entorno ${r.group} con ${r.ids.length} ${r.ids.length === 1 ? 'proyecto' : 'proyectos'}` : `Entorno ${r.group} creado`)
      void qc.invalidateQueries({ queryKey: ['fs.listDirs'] })
      onCreated(r.group)
      onClose()
    },
    onError: (e) => toast(errText(e), 'error')
  })
  const ok = !!clean && !taken && !create.isPending && (!owner || takeRoot)

  return (
    <Modal label="Nuevo entorno" onClose={onClose} width={500}>
      <div className="text-[16px] font-semibold">Nuevo entorno</div>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          if (ok) create.mutate()
        }}
      >
        <div>
          <FieldLabel htmlFor="group-name">Nombre</FieldLabel>
          <NameField
            id="group-name"
            autoFocus
            value={name}
            onChange={setName}
            placeholder="Mi app"
            icon={
              <button
                type="button"
                aria-label="Color del entorno"
                aria-expanded={palette}
                title="Color"
                onClick={() => setPalette(!palette)}
                className="flex size-full items-center justify-center rounded-[8px] border-0 bg-transparent"
              >
                <span className="size-3 rounded-full" style={{ background: color }} />
              </button>
            }
          />
          {palette && (
            <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Color del entorno">
              {PALETTE.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={color === c}
                  aria-label={c}
                  onClick={() => {
                    setColor(c)
                    setPalette(false)
                  }}
                  className={`flex size-6 items-center justify-center rounded-full border-2 bg-transparent ${
                    color === c ? 'border-ink' : 'border-transparent'
                  }`}
                >
                  <span className="size-4 rounded-full" style={{ background: c }} />
                </button>
              ))}
            </div>
          )}
          {taken && <div className="mt-1.5 text-[12px] text-danger">Ya hay un entorno con ese nombre.</div>}
        </div>
        <FolderField
          label="Carpeta raíz"
          optional
          multiple={false}
          folders={root ? [root] : []}
          onChange={(f) => {
            // Sin nombre propio todavía: se propone (o renueva) el de la carpeta.
            if (!clean || clean === autoName) {
              const n = f[0] ? baseName(f[0]) : ''
              setName(n)
              setAutoName(n || null)
            }
            setRoot(f[0] ?? '')
            setFolders([])
            setTakeRoot(false)
          }}
          hint="Elige la carpeta del entorno y marca qué subcarpetas son proyectos."
        />
        {owner && (
          <div className="-mt-2 flex flex-col gap-2 rounded-lg border border-warn bg-warn/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <div>
              <span className="font-medium">{listing.data?.name}</span> ya es la carpeta raíz del entorno «{owner}». Una carpeta solo
              puede ser raíz de un entorno.
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-ink">
              <input type="checkbox" className="mt-[2px]" checked={takeRoot} onChange={(e) => setTakeRoot(e.target.checked)} />
              <span>
                Pasar la carpeta a este entorno. «{owner}» se queda con sus proyectos, pero sin carpeta raíz (puedes elegirle
                otra desde su menú).
              </span>
            </label>
          </div>
        )}
        {root && <SubfolderPicker root={root} selected={folders} onChange={setFolders} />}
        {leaving.size > 0 && (
          <div className="-mt-2 px-1 text-[12px] text-muted">
            {[...leaving].map(([g, names]) => `${listFmt.format(names)} ${names.length === 1 ? 'saldrá' : 'saldrán'} de «${g}»`).join(' · ')} y{' '}
            {[...leaving.values()].flat().length === 1 ? 'pasará' : 'pasarán'} a este entorno.
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" disabled={!ok}>
            {create.isPending ? 'Creando…' : 'Crear entorno'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/**
 * Quita un entorno de la lista: sus proyectos se ocultan (como «Quitar de la lista») y el
 * entorno desaparece. No se mueve ni se borra nada en disco.
 */
export function RemoveGroupDialog({ group, count, onClose }: { group: Group; count: number; onClose: () => void }) {
  const { selectedId, envOpen, set } = useStore()
  const { data } = useCatalog()
  const op = useGroupOp()

  const submit = async (): Promise<void> => {
    try {
      await op.mutateAsync({ op: 'remove', names: [group.name] })
      // Si el proyecto abierto se quitó de la lista, se deja de mostrar.
      const open = data?.projects.find((p) => p.id === selectedId)
      set({
        ...(open?.groupName === group.name ? { selectedId: null } : {}),
        ...(envOpen === group.name ? { envOpen: null } : {})
      })
      onClose()
    } catch {
      // useGroupOp ya avisa con un toast.
    }
  }

  return (
    <Modal label="Quitar entorno" onClose={onClose} width={440}>
      <div className="text-[16px] font-semibold">¿Quitar el entorno «{group.name}» de la lista?</div>
      <div className="text-[13px] leading-normal text-ink-2">
        Solo sale de Kerbero: no se borra ni se mueve nada en disco.{' '}
        {count > 0
          ? `Sus ${count === 1 ? 'proyecto se oculta' : `${count} proyectos se ocultan`}, igual que con «Quitar de la lista».`
          : 'No tiene proyectos.'}
      </div>
      {count > 0 && (
        <div className="text-[12.5px] text-muted">Para recuperarlo, vuelve a arrastrar la carpeta a la barra o impórtala de nuevo.</div>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="danger" disabled={op.isPending} onClick={() => void submit()}>
          Quitar de la lista
        </Button>
      </div>
    </Modal>
  )
}

/**
 * Agrega proyectos a un entorno: lista las subcarpetas de su carpeta (o de otra que elijas) para
 * marcar cuáles entran. Cada una queda enlazada tal cual; nada se mueve en disco.
 */
export function AddProjectsDialog({ group, onClose }: { group: Group; onClose: () => void }) {
  const qc = useQueryClient()
  const { toast, set } = useStore()
  const [root, setRoot] = useState(group.path ?? '')
  const [picked, setPicked] = useState<string[]>([])
  const add = useMutation({
    mutationFn: async () => {
      const failed: string[] = []
      let ok = 0
      for (const path of picked) {
        try {
          await rpc('projects.import', { path, group: group.name })
          ok++
        } catch (e) {
          failed.push(`${baseName(path)}: ${errText(e)}`)
        }
      }
      return { ok, failed }
    },
    onSuccess: ({ ok, failed }) => {
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      void qc.invalidateQueries({ queryKey: ['fs.listDirs'] })
      const msg = ok ? `${ok} ${ok === 1 ? 'proyecto agregado' : 'proyectos agregados'} a ${group.name}` : ''
      if (failed.length) toast([msg, `No se pudo agregar ${failed.join(' · ')}`].filter(Boolean).join('. '), 'error')
      else toast(msg)
      set({ envOpen: group.name })
      if (!failed.length) onClose()
    },
    onError: (e) => toast(errText(e), 'error')
  })
  return (
    <Modal label={`Agregar proyectos a ${group.name}`} onClose={onClose} width={520}>
      <div className="text-[16px] font-semibold">Agregar proyectos a «{group.name}»</div>
      <FolderField
        label="Carpeta"
        multiple={false}
        folders={root ? [root] : []}
        onChange={(f) => {
          setRoot(f[0] ?? '')
          setPicked([])
        }}
        hint="Elige una carpeta: verás sus subcarpetas para marcar cuáles agregar."
      />
      {root && <SubfolderPicker root={root} selected={picked} onChange={setPicked} group={group.name} />}
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" disabled={!picked.length || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? 'Agregando…' : picked.length > 1 ? `Agregar ${picked.length} proyectos` : 'Agregar proyecto'}
        </Button>
      </div>
    </Modal>
  )
}
