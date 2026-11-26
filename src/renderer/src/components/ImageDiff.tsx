import { useQuery } from '@tanstack/react-query'
import { ImageOff, Info, Loader2 } from 'lucide-react'
import { useState, type CSSProperties, type ReactNode, type SyntheticEvent } from 'react'
import { errText, rpc } from '../lib/api'
import { Segmented } from './ui'

/** Un lado de git.imagePair (lo define el motor; no está en shared/types). */
interface ImageSide {
  dataUrl: string
  bytes: number
}
interface ImagePair {
  old: ImageSide | null
  new: ImageSide | null
  tooBig: boolean
  /** Algún lado es un puntero de Git LFS sin descargar. */
  lfs?: boolean
}

export interface ImageDiffProps {
  projectId: number
  file: string
  /** Ruta anterior en un renombre. */
  oldFile?: string
  a?: string
  b?: string
  staged?: boolean
  /**
   * Revisión alternativa para `b` si con la principal no aparece ninguna versión (p. ej. el
   * commit de archivos sin seguimiento de un stash, `<stash>^3`).
   */
  altB?: string
}

type Mode = 'side' | 'swipe' | 'onion'

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i

/** ¿La ruta es una imagen que el visor sabe mostrar? */
export function isImagePath(path: string | null | undefined): boolean {
  return !!path && IMAGE_RE.test(path)
}

/** Fondo de tablero de ajedrez para ver las transparencias. */
const CHECKER: CSSProperties = {
  backgroundColor: '#fff',
  backgroundImage: 'repeating-conic-gradient(#d9dce1 0 25%, #fff 0 50%)',
  backgroundSize: '16px 16px'
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} KB`
  return `${(n / 1024 / 1024).toLocaleString('es', { maximumFractionDigits: 2 })} MB`
}

type Dims = { w: number; h: number } | null

/** Recuerda el último modo elegido mientras dure la sesión. */
let lastMode: Mode = 'side'

/** Diff visual de una imagen: lado a lado, deslizar o superponer (onion skin). */
export default function ImageDiff({ projectId, file, oldFile, a, b, staged, altB }: ImageDiffProps) {
  const [mode, setModeState] = useState<Mode>(lastMode)
  const setMode = (m: Mode): void => {
    lastMode = m
    setModeState(m)
  }
  const [pos, setPos] = useState(50)
  const [opacity, setOpacity] = useState(50)
  const [dOld, setDOld] = useState<Dims>(null)
  const [dNew, setDNew] = useState<Dims>(null)

  const q = useQuery({
    queryKey: ['git', projectId, 'imagePair', file, oldFile ?? '', a ?? '', b ?? '', !!staged, altB ?? ''],
    queryFn: async () => {
      const call = (rev: string | undefined): Promise<ImagePair> =>
        rpc<ImagePair>('git.imagePair', {
          projectId,
          file,
          ...(oldFile && oldFile !== file ? { oldFile } : {}),
          ...(a ? { a } : {}),
          ...(rev ? { b: rev } : {}),
          ...(staged ? { staged: true } : {})
        })
      const r = await call(b)
      if (!r.old && !r.new && !r.tooBig && altB) return call(altB)
      return r
    },
    retry: false
  })

  const box = (children: ReactNode): ReactNode => (
    <div className="flex flex-col gap-2 px-4 py-3 font-sans text-[12.5px] text-ink" role="region" aria-label={`Diff de imagen de ${file}`}>
      {children}
    </div>
  )

  if (q.isLoading)
    return box(
      <div className="flex items-center gap-2 text-muted">
        <Loader2 size={13} className="animate-spin" aria-hidden /> Cargando la imagen…
      </div>
    )
  if (q.isError)
    return box(
      <div role="alert" className="selectable rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-danger">
        No se pudo cargar la imagen: {errText(q.error)}
      </div>
    )

  const d = q.data!
  const old = d.old
  const neu = d.new
  const both = !!old && !!neu

  const note = (icon: ReactNode, text: string): ReactNode => (
    <div className="flex items-center gap-2 text-[12px] text-sub">
      {icon}
      {text}
    </div>
  )

  if (!old && !neu)
    return box(
      d.lfs
        ? note(<Info size={13} aria-hidden />, 'Es un archivo de Git LFS sin descargar: trae su contenido con git lfs pull.')
        : d.tooBig
        ? note(<Info size={13} aria-hidden />, 'La imagen es demasiado grande para mostrarla.')
        : note(<ImageOff size={13} aria-hidden />, 'No hay ninguna versión de la imagen para mostrar.')
    )

  const meta = (s: ImageSide, dims: Dims): string => `${dims ? `${dims.w} × ${dims.h} px · ` : ''}${fmtBytes(s.bytes)}`

  const onDims = (set: (d: Dims) => void) => (e: SyntheticEvent<HTMLImageElement>) => {
    const el = e.currentTarget
    set({ w: el.naturalWidth, h: el.naturalHeight })
  }

  const figure = (label: string, s: ImageSide, dims: Dims, setDims: (d: Dims) => void, tone: 'del' | 'add'): ReactNode => (
    <figure className="m-0 flex min-w-0 flex-col gap-1.5">
      <figcaption className="flex items-baseline gap-2 text-[12px]">
        <span className={`font-medium ${tone === 'del' ? 'text-danger' : 'text-ok'}`}>{label}</span>
        <span className="text-muted tabular-nums">{meta(s, dims)}</span>
      </figcaption>
      <div className="inline-flex w-fit rounded-md border border-line p-px" style={CHECKER}>
        <img
          src={s.dataUrl}
          alt={`${label}: ${file}`}
          onLoad={onDims(setDims)}
          draggable={false}
          className="block max-h-[55vh] max-w-[32vw] object-contain"
        />
      </div>
    </figure>
  )

  // Solo un lado: imagen nueva o borrada.
  if (!both) {
    const s = (old ?? neu)!
    return box(
      <>
        {d.tooBig && note(<Info size={13} aria-hidden />, `La versión ${old ? 'nueva' : 'anterior'} es demasiado grande para mostrarla.`)}
        {!d.tooBig && note(<Info size={13} aria-hidden />, old ? 'Imagen borrada.' : 'Imagen nueva.')}
        {old ? figure('Antes', s, dOld, setDOld, 'del') : figure('Después', s, dNew, setDNew, 'add')}
      </>
    )
  }

  // Ambas imágenes apiladas en la misma celda (deslizar y superponer).
  const layer = 'col-start-1 row-start-1 grid place-items-center'
  const imgCls = 'block max-h-[55vh] max-w-[60vw] object-contain'
  const stack = (top: CSSProperties): ReactNode => (
    <div className="relative grid w-fit overflow-hidden rounded-md border border-line" style={CHECKER}>
      <div className={layer}>
        <img src={old.dataUrl} alt={`Antes: ${file}`} onLoad={onDims(setDOld)} draggable={false} className={imgCls} />
      </div>
      <div className={layer} style={top}>
        <img src={neu.dataUrl} alt={`Después: ${file}`} onLoad={onDims(setDNew)} draggable={false} className={imgCls} />
      </div>
      {mode === 'swipe' && (
        <div aria-hidden className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-focus" style={{ left: `${pos}%` }} />
      )}
    </div>
  )

  const legend = (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
      <span>
        <span className="font-medium text-danger">Antes</span> <span className="text-muted tabular-nums">{meta(old, dOld)}</span>
      </span>
      <span>
        <span className="font-medium text-ok">Después</span> <span className="text-muted tabular-nums">{meta(neu, dNew)}</span>
      </span>
    </div>
  )

  return box(
    <>
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<Mode>
          value={mode}
          options={[
            { value: 'side', label: 'Lado a lado' },
            { value: 'swipe', label: 'Deslizar' },
            { value: 'onion', label: 'Superponer' }
          ]}
          onChange={setMode}
        />
        {mode === 'swipe' && (
          <label className="flex items-center gap-2 text-[12px] text-sub">
            Antes
            <input
              type="range"
              min={0}
              max={100}
              value={pos}
              onChange={(e) => setPos(+e.target.value)}
              aria-label="Posición del corte entre antes y después"
              aria-valuetext={`${pos}% antes`}
              className="w-40"
            />
            Después
          </label>
        )}
        {mode === 'onion' && (
          <label className="flex items-center gap-2 text-[12px] text-sub">
            Opacidad de la nueva
            <input
              type="range"
              min={0}
              max={100}
              value={opacity}
              onChange={(e) => setOpacity(+e.target.value)}
              aria-label="Opacidad de la imagen nueva"
              aria-valuetext={`${opacity}%`}
              className="w-40"
            />
            <span className="w-9 text-right tabular-nums">{opacity}%</span>
          </label>
        )}
      </div>
      {d.tooBig && note(<Info size={13} aria-hidden />, 'Una de las versiones es demasiado grande para mostrarla.')}
      {mode === 'side' ? (
        <div className="flex flex-wrap items-start gap-4">
          {figure('Antes', old, dOld, setDOld, 'del')}
          {figure('Después', neu, dNew, setDNew, 'add')}
        </div>
      ) : (
        <>
          {legend}
          {stack(mode === 'swipe' ? { clipPath: `inset(0 0 0 ${pos}%)` } : { opacity: opacity / 100 })}
        </>
      )}
    </>
  )
}
