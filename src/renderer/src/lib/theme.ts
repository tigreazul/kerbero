export type Theme = 'system' | 'light' | 'dark'
/** Paleta de colores del diff (ver index.css). */
export type DiffColors = 'suave' | 'intenso' | 'azul' | 'contraste'

export const DIFF_COLORS: { value: DiffColors; label: string; hint: string }[] = [
  { value: 'suave', label: 'Suave', hint: 'Tonos claros, poco ruido' },
  { value: 'intenso', label: 'Intenso', hint: 'Verde y rojo más saturados' },
  { value: 'azul', label: 'Azul / naranja', hint: 'Apto para daltonismo' },
  { value: 'contraste', label: 'Alto contraste', hint: 'Máxima diferencia' }
]

export function applyDiffColors(c: DiffColors): void {
  document.documentElement.dataset.diff = c
}

/** Paleta guardada, leída antes del primer render. */
export function storedDiffColors(): DiffColors {
  try {
    const c = JSON.parse(localStorage.getItem('kerbero-ui') ?? '{}')?.state?.diffColors
    return DIFF_COLORS.some((d) => d.value === c) ? c : 'suave'
  } catch {
    return 'suave'
  }
}

const media = window.matchMedia('(prefers-color-scheme: dark)')

/** Aplica el tema al documento y lo comunica al host (diálogos nativos y fondo de ventana). */
export function applyTheme(theme: Theme): void {
  const dark = theme === 'dark' || (theme === 'system' && media.matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  void window.kerbero.setTheme?.(theme)
}

/** Tema guardado, leído antes del primer render para evitar un destello claro. */
export function storedTheme(): Theme {
  try {
    const t = JSON.parse(localStorage.getItem('kerbero-ui') ?? '{}')?.state?.theme
    return t === 'light' || t === 'dark' ? t : 'system'
  } catch {
    return 'system'
  }
}

export function onSystemThemeChange(cb: () => void): () => void {
  media.addEventListener('change', cb)
  return () => media.removeEventListener('change', cb)
}
