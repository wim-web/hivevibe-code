import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ThreadBridge, Turn } from './thread.ts'

const bridge: ThreadBridge = {
  read: () => ipcRenderer.invoke('thread:read'),
  send: (text, after) => ipcRenderer.invoke('thread:send', text, after),
  stop: (id) => ipcRenderer.invoke('thread:stop', id),
  onTurn(listener) {
    const receive = (_event: IpcRendererEvent, turn: Turn) => listener(turn)
    ipcRenderer.on('thread:turn', receive)
    return () => ipcRenderer.off('thread:turn', receive)
  },
}

contextBridge.exposeInMainWorld('thread', bridge)
