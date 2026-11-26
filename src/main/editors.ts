// Editores externos conocidos (lista blanca). El renderer solo elige un id: nunca manda rutas
// de binarios ni argumentos.
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, relative } from 'node:path'

type Kind = 'vscode' | 'zed' | 'subl' | 'jetbrains' | 'xcode' | 'plain'

interface Editor {
  id: string
  name: string
  apps: string[]
  kind: Kind
  /** CLI dentro del bundle (para abrir en una línea). */
  cli?: string
}

const EDITORS: Editor[] = [
  { id: 'vscode', name: 'Visual Studio Code', apps: ['Visual Studio Code.app'], kind: 'vscode', cli: 'Contents/Resources/app/bin/code' },
  { id: 'cursor', name: 'Cursor', apps: ['Cursor.app'], kind: 'vscode', cli: 'Contents/Resources/app/bin/cursor' },
  { id: 'windsurf', name: 'Windsurf', apps: ['Windsurf.app'], kind: 'vscode', cli: 'Contents/Resources/app/bin/windsurf' },
  { id: 'vscodium', name: 'VSCodium', apps: ['VSCodium.app'], kind: 'vscode', cli: 'Contents/Resources/app/bin/codium' },
  { id: 'zed', name: 'Zed', apps: ['Zed.app'], kind: 'zed', cli: 'Contents/MacOS/cli' },
  { id: 'sublime', name: 'Sublime Text', apps: ['Sublime Text.app'], kind: 'subl', cli: 'Contents/SharedSupport/bin/subl' },
  { id: 'intellij', name: 'IntelliJ IDEA', apps: ['IntelliJ IDEA.app', 'IntelliJ IDEA CE.app', 'IntelliJ IDEA Ultimate.app'], kind: 'jetbrains' },
  { id: 'webstorm', name: 'WebStorm', apps: ['WebStorm.app'], kind: 'jetbrains' },
  { id: 'pycharm', name: 'PyCharm', apps: ['PyCharm.app', 'PyCharm CE.app', 'PyCharm Professional Edition.app'], kind: 'jetbrains' },
  { id: 'goland', name: 'GoLand', apps: ['GoLand.app'], kind: 'jetbrains' },
  { id: 'phpstorm', name: 'PhpStorm', apps: ['PhpStorm.app'], kind: 'jetbrains' },
  { id: 'rider', name: 'Rider', apps: ['Rider.app'], kind: 'jetbrains' },
  { id: 'android-studio', name: 'Android Studio', apps: ['Android Studio.app'], kind: 'jetbrains' },
  { id: 'xcode', name: 'Xcode', apps: ['Xcode.app'], kind: 'xcode' },
  { id: 'nova', name: 'Nova', apps: ['Nova.app'], kind: 'plain' },
  { id: 'bbedit', name: 'BBEdit', apps: ['BBEdit.app'], kind: 'plain' },
  { id: 'textmate', name: 'TextMate', apps: ['TextMate.app'], kind: 'plain' }
]

const roots = (): string[] => ['/Applications', join(homedir(), 'Applications'), '/Applications/Setapp']

function findApp(e: Editor): string | null {
  for (const r of roots()) for (const a of e.apps) if (existsSync(join(r, a))) return join(r, a)
  return null
}

export function listEditors(): { id: string; name: string }[] {
  return EDITORS.filter((e) => findApp(e) != null).map((e) => ({ id: e.id, name: e.name }))
}

/** Archivo dentro del proyecto (sin salir con ..). */
function safeFile(root: string, file: string): string | null {
  if (typeof file !== 'string' || !file || isAbsolute(file) || file.includes('\0')) return null
  const full = normalize(join(root, file))
  const rel = relative(root, full)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return existsSync(full) ? full : null
}

export interface OpenRequest {
  editor: string
  /** Carpeta del proyecto (absoluta, existente). */
  root: string
  file?: string
  line?: number
}

/** Argumentos de execFile para abrir (exportado para las pruebas). */
export function plan(e: Editor, app: string, root: string, file: string | null, line: number | null): [string, string[]] {
  const target = file ?? root
  const at = file && line ? `${file}:${line}` : target
  const cli = e.cli ? join(app, e.cli) : null
  switch (e.kind) {
    case 'vscode':
      if (cli && existsSync(cli)) return file ? [cli, ['-g', at]] : [cli, [root]]
      return ['open', ['-a', app, target]]
    case 'zed':
    case 'subl':
      if (cli && existsSync(cli)) return [cli, [at]]
      return ['open', ['-a', app, target]]
    case 'jetbrains':
      return file && line ? ['open', ['-na', app, '--args', '--line', String(line), file]] : ['open', ['-na', app, '--args', target]]
    case 'xcode':
      return file && line && existsSync('/usr/bin/xed') ? ['/usr/bin/xed', ['-l', String(line), file]] : ['open', ['-a', app, target]]
    default:
      return ['open', ['-a', app, target]]
  }
}

export function openIn(req: OpenRequest): Promise<string | null> {
  const e = EDITORS.find((x) => x.id === req.editor)
  if (!e) return Promise.resolve('Editor desconocido')
  const app = findApp(e)
  if (!app) return Promise.resolve(`${e.name} no está instalado`)
  if (typeof req.root !== 'string' || !isAbsolute(req.root) || !existsSync(req.root) || !statSync(req.root).isDirectory()) {
    return Promise.resolve('La carpeta del proyecto no existe')
  }
  const file = req.file ? safeFile(req.root, req.file) : null
  if (req.file && !file) return Promise.resolve('El archivo no existe en el proyecto')
  const line = Number.isInteger(req.line) && (req.line as number) > 0 ? (req.line as number) : null
  const [bin, args] = plan(e, app, req.root, file, line)
  return new Promise((resolve) => {
    execFile(bin, args, { cwd: req.root, timeout: 15000 }, (err) => resolve(err ? `No se pudo abrir ${e.name}` : null))
  })
}
