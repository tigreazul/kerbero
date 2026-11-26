import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Engine } from './engine'
import type { ConfirmOptions } from '../shared/types'

let win: BrowserWindow | null = null
let engine: Engine

const engineBin = (): string =>
  app.isPackaged
    ? join(process.resourcesPath, 'bin', 'kerbero-engine')
    : join(app.getAppPath(), 'engine', 'target', 'debug', 'kerbero-engine')

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1020,
    minHeight: 640,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 13 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1318' : '#ffffff',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => (win = null))

  // La ventana solo muestra la app: los enlaces externos van al navegador.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

const validDir = (p: unknown): p is string => typeof p === 'string' && isAbsolute(p) && existsSync(p)

function registerIpc(): void {
  ipcMain.handle('engine:rpc', async (_e, method: unknown, params: unknown) => {
    if (typeof method !== 'string' || !/^[a-z]+\.[a-zA-Z]+$/.test(method)) {
      return { ok: false, error: 'Método inválido' }
    }
    try {
      return { ok: true, result: await engine.call(method, params) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('host:pickFolder', async () => {
    const res = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('host:saveDialog', async (_e, name: unknown) => {
    const base = typeof name === 'string' ? name.replace(/[/\\]/g, '_').slice(0, 200) : 'archivo'
    const res = await dialog.showSaveDialog(win!, { defaultPath: join(app.getPath('downloads'), base) })
    return res.canceled || !res.filePath ? null : res.filePath
  })

  ipcMain.handle('host:reveal', (_e, p: unknown) => {
    if (validDir(p)) shell.showItemInFolder(p)
  })

  ipcMain.handle('host:openPath', async (_e, p: unknown) => {
    if (validDir(p)) await shell.openPath(p)
  })

  ipcMain.handle('host:openInEditor', (_e, p: unknown) => {
    if (!validDir(p)) return 'La carpeta no existe'
    return new Promise<string | null>((resolve) => {
      execFile('open', ['-a', 'Visual Studio Code', p], (err) =>
        resolve(err ? 'No se pudo abrir Visual Studio Code' : null)
      )
    })
  })

  ipcMain.handle('host:setTheme', (_e, t: unknown) => {
    if (t === 'system' || t === 'light' || t === 'dark') {
      nativeTheme.themeSource = t
      win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0f1318' : '#ffffff')
    }
  })

  ipcMain.handle('host:confirm', async (_e, o: ConfirmOptions) => {
    const res = await dialog.showMessageBox(win!, {
      type: o.danger ? 'warning' : 'question',
      message: String(o.message),
      detail: o.detail ? String(o.detail) : undefined,
      buttons: [String(o.confirmLabel), 'Cancelar'],
      defaultId: o.danger ? 1 : 0,
      cancelId: 1
    })
    return res.response === 0
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()

app.on('second-instance', () => {
  if (win?.isMinimized()) win.restore()
  win?.focus()
})

void app.whenReady().then(() => {
  if (!gotLock) return
  engine = new Engine(engineBin(), join(app.getPath('userData'), 'kerbero.db'), (method, params) => {
    win?.webContents.send('engine:event', { method, params })
  })
  registerIpc()
  engine.start()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => engine?.stop())
