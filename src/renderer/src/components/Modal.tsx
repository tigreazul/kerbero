import { useEffect, type ReactNode } from 'react'

/** Modal fijo con overlay: clic fuera o Escape cierran. `wide` para paneles grandes. */
export default function Modal({
  label,
  onClose,
  children,
  width = 540
}: {
  label: string
  onClose: () => void
  children: ReactNode
  width?: number
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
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
        className="flex max-h-full w-full flex-col gap-3.5 overflow-y-auto rounded-2xl bg-card p-[22px] shadow-[0_30px_80px_-20px_rgba(20,24,30,.5)]"
      >
        {children}
      </div>
    </div>
  )
}
