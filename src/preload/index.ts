import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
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
  setTheme: (theme) => ipcRenderer.invoke('host:setTheme', theme)
}

contextBridge.exposeInMainWorld('kerbero', api)
