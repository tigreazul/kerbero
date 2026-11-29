import { useEffect, useRef, type ReactNode } from 'react'

const stack: symbol[] = []

/** Modal fijo con overlay: clic fuera o Escape cierran. `wide` para paneles grandes. */
export default function Modal({
  label,
  onClose,
  children,
  width = 540,
  bare = false
}: {
  label: string
  onClose: () => void
  children: ReactNode
  width?: number
  /** Sin padding ni scroll propio: el contenido arma su layout (p. ej. Ajustes). */
  bare?: boolean
}) {
  // Pila de modales: Escape cierra solo el de arriba.
  const id = useRef(Symbol('modal'))
  useEffect(() => {
    const me = id.current
    stack.push(me)
    return () => {
      const i = stack.lastIndexOf(me)
      if (i >= 0) stack.splice(i, 1)
    }
  }, [])
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape' && stack[stack.length - 1] === id.current) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,24,30,.32)] p-5" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(e) => e.stopPropagation()}
        style={{ maxWidth: width }}
        className={`flex max-h-full w-full flex-col rounded-2xl bg-card shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)] ${
          bare ? 'overflow-hidden' : 'gap-3.5 overflow-y-auto p-[22px]'
        }`}
      >
        {children}
      </div>
    </div>
  )
}
