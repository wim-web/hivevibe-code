import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { LifecycleBridge, ThreadBridge, TurnUpdate } from './thread.ts'
import type { DelegationView } from './delegation.ts'

const bridge: ThreadBridge = {
  list: () => ipcRenderer.invoke('thread:list'),
  create: (scope) => ipcRenderer.invoke('thread:create', scope),
  projects: {
    browse: () => ipcRenderer.invoke('projects:browse'),
    catalog: () => ipcRenderer.invoke('projects:catalog'),
    add: (request) => ipcRenderer.invoke('projects:add', request),
    manage: (change) => ipcRenderer.invoke('projects:manage', change),
    cancel: () => ipcRenderer.invoke('projects:cancel'),
    droppedPath: (file) => webUtils.getPathForFile(file),
  },
  attachment: (write) => ipcRenderer.invoke('thread:attachment', write),
  catalog: () => ipcRenderer.invoke('thread:catalog'),
  usage: () => ipcRenderer.invoke('thread:usage'),
  providers: {
    list: (refresh) => ipcRenderer.invoke('providers:list', refresh),
    update: (change) => ipcRenderer.invoke('providers:update', change),
  },
  roleSettings: () => ipcRenderer.invoke('thread:role-settings'),
  updateRoleSettings: (change) => ipcRenderer.invoke('thread:update-role-settings', change),
  setThreadModel: (id, selection) => ipcRenderer.invoke('thread:model', id, selection),
  consult: (id) => ipcRenderer.invoke('thread:consult', id),
  delegations: () => ipcRenderer.invoke('thread:delegations'),
  respond: (action) => ipcRenderer.invoke('thread:respond', action),
  onDelegations(listener) {
    const receive = (_event: IpcRendererEvent, view: DelegationView) => listener(view)
    ipcRenderer.on('thread:delegations', receive)
    return () => ipcRenderer.off('thread:delegations', receive)
  },
  read: (id) => ipcRenderer.invoke('thread:read', id),
  search: (query) => ipcRenderer.invoke('thread:search', query),
  send: (id, text, after, options, permission, messageId, delivery) =>
    ipcRenderer.invoke('thread:send', id, text, after, options, permission, messageId, delivery),
  answer: (id, turnId, requestId, values) =>
    ipcRenderer.invoke('thread:answer', id, turnId, requestId, values),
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
