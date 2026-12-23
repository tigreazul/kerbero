/** Símbolo de Kerbero. Usa los colores del tema activo; el origen está en docs/logo/kerbero-simbolo.svg. */
export function Logo({ size = 56, className = '' }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" aria-hidden="true" className={className}>
      <path
        fill="var(--color-ink)"
        d="M8 6Q8 3 10.5 5L22 14H42L53.5 5Q56 3 56 6V46Q56 57 45 57H19Q8 57 8 46Z"
      />
      <g stroke="var(--color-surface)" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 27 28 34.5 20 42" />
        <path d="M35 42H45" />
      </g>
    </svg>
  )
}
