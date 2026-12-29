import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { LifecycleBridge, ThreadBridge, TurnUpdate } from './thread.ts'

const bridge: ThreadBridge = {
  list: () => ipcRenderer.invoke('thread:list'),
  create: (scope) => ipcRenderer.invoke('thread:create', scope),
  openProject: () => ipcRenderer.invoke('thread:project'),
  attachment: (write) => ipcRenderer.invoke('thread:attachment', write),
  catalog: () => ipcRenderer.invoke('thread:catalog'),
  read: (id) => ipcRenderer.invoke('thread:read', id),
  search: (query) => ipcRenderer.invoke('thread:search', query),
  send: (id, text, after, options) => ipcRenderer.invoke('thread:send', id, text, after, options),
  stop: (id, turnId) => ipcRenderer.invoke('thread:stop', id, turnId),
  onTurn(listener) {
    const receive = (_event: IpcRendererEvent, update: TurnUpdate) => listener(update)
    ipcRenderer.on('thread:turn', receive)
    return () => ipcRenderer.off('thread:turn', receive)
  },
}

contextBridge.exposeInMainWorld('thread', bridge)

const lifecycle: LifecycleBridge = {
  onPhoneMode(listener) {
    const receive = (_event: IpcRendererEvent, phone: boolean) => listener(phone)
    ipcRenderer.on('window:phone', receive)
    return () => ipcRenderer.off('window:phone', receive)
  },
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
