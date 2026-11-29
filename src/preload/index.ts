import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { EngineEvent, KerberoApi } from '../shared/types'

const api: KerberoApi = {
  rpc: (method, params) => ipcRenderer.invoke('engine:rpc', method, params),
  onEvent: (cb) => {
    const handler = (_e: IpcRendererEvent, msg: EngineEvent): void => cb(msg)
    ipcRenderer.on('engine:event', handler)
    return () => ipcRenderer.removeListener('engine:event', handler)
  },
  pickFolder: () => ipcRenderer.invoke('host:pickFolder'),
  saveDialog: (name) => ipcRenderer.invoke('host:saveDialog', name),
  reveal: (path) => ipcRenderer.invoke('host:reveal', path),
  openPath: (path) => ipcRenderer.invoke('host:openPath', path),
  openInEditor: (path) => ipcRenderer.invoke('host:openInEditor', path),
  confirm: (opts) => ipcRenderer.invoke('host:confirm', opts),
  setTheme: (theme) => ipcRenderer.invoke('host:setTheme', theme),
  listEditors: () => ipcRenderer.invoke('host:listEditors'),
  openIn: (req) => ipcRenderer.invoke('host:openIn', req),
  setZoom: (level) => ipcRenderer.invoke('host:setZoom', level),
  getZoom: () => ipcRenderer.invoke('host:getZoom'),
  pickFile: () => ipcRenderer.invoke('host:pickFile'),
  // Ruta real de un archivo o carpeta soltado desde Finder ('' si no viene del disco).
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  }
}

contextBridge.exposeInMainWorld('kerbero', api)
