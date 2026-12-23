import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell, type MenuItemConstructorOptions } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Engine } from './engine'
import { listEditors, openIn, type OpenRequest } from './editors'
import type { ConfirmOptions } from '../shared/types'

let win: BrowserWindow | null = null
let engine: Engine

const engineBin = (): string =>
  app.isPackaged
    ? join(process.resourcesPath, 'bin', 'kerbero-engine')
    : join(app.getAppPath(), 'engine', 'target', 'debug', 'kerbero-engine')

/** Fondo de la ventana por tema (igual a --color-surface en index.css). */
const VARIANT_BG: Record<string, string> = { grafito: '#27282c', pizarra: '#232732' }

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
  // Zoom guardado (se aplica al cargar; el menú Ver lo cambia y lo guarda).
  win.webContents.on('did-finish-load', () => {
    void engine
      .call('app.getSetting', { key: 'zoom' })
      .then((z) => {
        if (typeof z === 'number' && Number.isFinite(z)) win?.webContents.setZoomLevel(clampZoom(z))
      })
      .catch(() => {})
  })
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

const clampZoom = (z: number): number => Math.max(-3, Math.min(5, Math.round(z * 2) / 2))

function setZoom(level: number): void {
  if (!win) return
  const z = clampZoom(level)
  win.webContents.setZoomLevel(z)
  win.webContents.send('engine:event', { method: 'host.zoom', params: { level: z } })
  void engine.call('app.setSetting', { key: 'zoom', value: z }).catch(() => {})
}

/** Menú de la app: Edición (copiar/pegar) y Ver con zoom que se recuerda. */
function buildMenu(): void {
  const zoomBy = (d: number) => () => setZoom((win?.webContents.getZoomLevel() ?? 0) + d)
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'Ver',
      submenu: [
        { label: 'Aumentar zoom', accelerator: 'CmdOrCtrl+Plus', click: zoomBy(0.5) },
        { label: 'Aumentar zoom', accelerator: 'CmdOrCtrl+=', click: zoomBy(0.5), visible: false, acceleratorWorksWhenHidden: true },
        { label: 'Reducir zoom', accelerator: 'CmdOrCtrl+-', click: zoomBy(-0.5) },
        { label: 'Tamaño real', accelerator: 'CmdOrCtrl+0', click: () => setZoom(0) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Pantalla completa' },
        ...(app.isPackaged ? [] : ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[]))
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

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

  ipcMain.handle('host:listEditors', () => listEditors())
  ipcMain.handle('host:openIn', (_e, req: unknown) => {
    if (!req || typeof req !== 'object') return 'Pedido inválido'
    const r = req as Partial<OpenRequest>
    return openIn({ editor: String(r.editor ?? ''), root: String(r.root ?? ''), file: typeof r.file === 'string' ? r.file : undefined, line: typeof r.line === 'number' ? r.line : undefined })
  })
  ipcMain.handle('host:setZoom', (_e, z: unknown) => {
    if (typeof z === 'number' && Number.isFinite(z)) setZoom(z)
  })
  ipcMain.handle('host:getZoom', () => win?.webContents.getZoomLevel() ?? 0)
  ipcMain.handle('host:pickFile', async () => {
    const res = await dialog.showOpenDialog(win!, { properties: ['openFile'], filters: [{ name: 'Patches', extensions: ['patch', 'diff', 'mbox', 'txt'] }, { name: 'Todos', extensions: ['*'] }] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('host:setTheme', (_e, t: unknown) => {
    if (t === 'system' || t === 'light' || t === 'dark' || t === 'grafito' || t === 'pizarra') {
      nativeTheme.themeSource = t === 'grafito' || t === 'pizarra' ? 'dark' : t
      win?.setBackgroundColor(VARIANT_BG[t] ?? (nativeTheme.shouldUseDarkColors ? '#0f1318' : '#ffffff'))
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
  buildMenu()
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
