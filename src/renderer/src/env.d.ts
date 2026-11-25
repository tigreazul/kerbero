import type { KerberoApi } from '@shared/types'

declare global {
  interface Window {
    kerbero: KerberoApi
  }
}
