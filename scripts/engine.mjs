// Compila el Core Engine (Rust). Uso: node scripts/engine.mjs [--release]
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const release = process.argv.includes('--release')

// rustup de Homebrew es keg-only: no siempre está en el PATH.
const extra = ['/opt/homebrew/opt/rustup/bin', '/usr/local/opt/rustup/bin', join(homedir(), '.cargo/bin')]
const PATH = [...extra.filter(existsSync), process.env.PATH].join(':')

const res = spawnSync('cargo', ['build', ...(release ? ['--release'] : [])], {
  cwd: join(root, 'engine'),
  stdio: 'inherit',
  env: { ...process.env, PATH }
})
if (res.error) {
  console.error('No se encontró cargo. Instala Rust: brew install rustup && rustup default stable')
  process.exit(1)
}
process.exit(res.status ?? 1)
