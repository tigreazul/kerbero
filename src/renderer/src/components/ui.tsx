import type { ButtonHTMLAttributes, ReactNode } from 'react'

type Variant = 'default' | 'primary' | 'danger'

const variants: Record<Variant, string> = {
  default: 'bg-card border-line-strong text-ink hover:bg-hover',
  primary: 'bg-primary border-primary text-primary-ink hover:bg-primary-hover',
  danger: 'bg-card border-line-strong text-danger hover:bg-danger-bg'
}

export function Button({
  variant = 'default',
  size = 'md',
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' }) {
  const sz = size === 'sm' ? 'text-[12px] px-2.5 py-[5px]' : 'text-[12.5px] px-3 py-[7px]'
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1.5 rounded-lg border font-medium whitespace-nowrap ${sz} ${variants[variant]} ${className}`}
      {...rest}
    />
  )
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className = ''
}: {
  value: T
  options: { value: T; label: ReactNode }[]
  onChange: (v: T) => void
  className?: string
}) {
  return (
    <div className={`flex rounded-[9px] bg-seg p-[3px] ${className}`}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={`flex-1 rounded-[7px] border-0 px-3 py-[5px] text-[12.5px] font-medium whitespace-nowrap ${
            o.value === value ? 'bg-raised text-ink shadow-[0_1px_2px_rgba(20,24,30,.14)]' : 'bg-transparent text-sub'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** Botón cuadrado solo con icono (con etiqueta accesible obligatoria). */
export function IconButton({
  label,
  className = '',
  tone = 'default',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tone?: 'default' | 'danger' | 'ghost' }) {
  const t =
    tone === 'danger'
      ? 'border-line-strong bg-card text-danger enabled:hover:bg-danger-bg'
      : tone === 'ghost'
        ? 'border-transparent bg-transparent text-sub enabled:hover:bg-hover enabled:hover:text-ink'
        : 'border-line-strong bg-card text-ink-2 enabled:hover:bg-hover'
  return (
    <button
      type="button"
      aria-label={label}
      title={rest.title ?? label}
      className={`inline-flex size-[28px] flex-none items-center justify-center rounded-lg border disabled:opacity-45 ${t} ${className}`}
      {...rest}
    />
  )
}

/** Tecla o combinación para mostrar atajos. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-[18px] items-center justify-center rounded-[5px] border border-line-strong bg-seg px-1 font-sans text-[10.5px] leading-[16px] font-medium text-sub">
      {children}
    </kbd>
  )
}

/** Contador pequeño junto a una etiqueta. */
export function Count({ n, tone = 'default' }: { n: number; tone?: 'default' | 'warn' | 'danger' }) {
  const t = tone === 'danger' ? 'bg-danger-bg text-danger' : tone === 'warn' ? 'bg-warn/15 text-warn-ink' : 'bg-seg text-sub'
  return <span className={`rounded-full px-1.5 font-mono text-[10.5px] leading-[16px] font-semibold ${t}`}>{n}</span>
}

/** Interruptor compacto en forma de chip (alternativa a una fila de checkboxes). */
export function Toggle({
  on,
  onChange,
  children,
  title,
  disabled
}: {
  on: boolean
  onChange: (v: boolean) => void
  children: ReactNode
  title?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-[2px] text-[11.5px] font-medium disabled:opacity-45 ${
        on ? 'border-ink bg-ink text-surface' : 'border-line-strong bg-card text-sub enabled:hover:bg-hover'
      }`}
    >
      {children}
    </button>
  )
}

/** Menú desplegable anclado al contenedor `relative` que lo envuelve; se cierra al hacer clic fuera o con Esc. */
export function Menu({
  open,
  onClose,
  children,
  width = 'w-64',
  align = 'right'
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
  width?: string
  align?: 'left' | 'right'
}) {
  if (!open) return null
  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} />
      <div
        role="menu"
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
        className={`absolute top-[calc(100%+6px)] ${align === 'right' ? 'right-0' : 'left-0'} z-40 ${width} rounded-[10px] border border-field bg-card p-1.5 font-sans font-normal text-ink shadow-[0_12px_32px_-12px_rgba(20,24,30,.35)]`}
      >
        {children}
      </div>
    </>
  )
}

export function MenuItem({
  children,
  onClick,
  disabled,
  hint,
  icon,
  shortcut,
  danger
}: {
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  hint?: string
  icon?: ReactNode
  shortcut?: ReactNode
  danger?: boolean
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-start gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[12.5px] enabled:hover:bg-hover disabled:opacity-45 ${danger ? 'text-danger' : ''}`}
    >
      {icon && <span className="mt-[1px] flex w-4 flex-none justify-center text-sub">{icon}</span>}
      <span className="min-w-0 flex-1">
        {children}
        {hint && <span className="mt-0.5 block text-[11.5px] text-muted">{hint}</span>}
      </span>
      {shortcut && <span className="flex-none text-[11px] text-muted">{shortcut}</span>}
    </button>
  )
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-1.5 pb-1 text-[10.5px] font-semibold tracking-wide text-muted uppercase">{children}</div>
}

export function MenuSep() {
  return <div className="my-1 border-t border-line-soft" />
}

export function Dot({ color, className = '' }: { color: string; className?: string }) {
  return <span aria-hidden className={`size-2 flex-none rounded-full ${className}`} style={{ background: color }} />
}

export function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-3">
      <span className="text-[12.5px] font-medium text-muted">{children}</span>
      {right}
    </div>
  )
}

/** Avatar local con iniciales y un color estable por email (sin Gravatar: nada sale del equipo). */
export function Avatar({ name, email, size = 20 }: { name: string; email: string; size?: number }) {
  let h = 0
  for (const c of email.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
  return (
    <span
      aria-hidden
      title={`${name} <${email}>`}
      className="inline-flex flex-none items-center justify-center rounded-full font-sans font-semibold text-white"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${h % 360} 45% 48%)` }}
    >
      {initials || '?'}
    </span>
  )
}
