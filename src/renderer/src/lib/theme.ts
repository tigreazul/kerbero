export type Theme = 'system' | 'light' | 'dark'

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
