import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { LifecycleBridge, ThreadBridge, TurnUpdate } from './thread.ts'

const bridge: ThreadBridge = {
  list: () => ipcRenderer.invoke('thread:list'),
  create: () => ipcRenderer.invoke('thread:create'),
  read: (id) => ipcRenderer.invoke('thread:read', id),
  search: (query) => ipcRenderer.invoke('thread:search', query),
  send: (id, text, after) => ipcRenderer.invoke('thread:send', id, text, after),
  stop: (id, turnId) => ipcRenderer.invoke('thread:stop', id, turnId),
  onTurn(listener) {
    const receive = (_event: IpcRendererEvent, update: TurnUpdate) => listener(update)
    ipcRenderer.on('thread:turn', receive)
    return () => ipcRenderer.off('thread:turn', receive)
  },
}

contextBridge.exposeInMainWorld('thread', bridge)

const lifecycle: LifecycleBridge = {
  onResume(listener) {
    const receive = () => listener()
    ipcRenderer.on('system:resume', receive)
    return () => ipcRenderer.off('system:resume', receive)
  },
  onQuitRequest(listener) {
    const receive = (_event: IpcRendererEvent, request: number) => listener(request)
    ipcRenderer.on('quit:request', receive)
    void ipcRenderer.invoke('quit:ready')
    return () => ipcRenderer.off('quit:request', receive)
  },
  respondToQuit: (request, stop) => ipcRenderer.invoke('quit:respond', request, stop),
}
contextBridge.exposeInMainWorld('lifecycle', lifecycle)
