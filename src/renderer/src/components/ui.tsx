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
