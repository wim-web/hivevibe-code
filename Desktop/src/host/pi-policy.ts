import type { Permission } from '../settings.ts'

// Loaded explicitly for this process only. Automatic extension loading stays off.
// The host waits for session_start before letting a prompt reach the agent.
export function policy(permission: Permission, fast: boolean) {
  return `export default function(pi) {
 const permission=${JSON.stringify(permission)}
 pi.on('tool_call',async(event,ctx)=>{
   if(permission==='chat')return {block:true,terminate:true,reason:'Tools disabled'}
   if(permission==='full')return
   if(permission==='edit'&&['read','write','edit'].includes(event.toolName))return
   const ok=await ctx.ui.confirm(event.toolName,JSON.stringify(event.input,null,2))
   if(!ok)return {block:true,reason:'User declined this action'}
 })
 ${fast ? `pi.on('before_provider_request',event=>({...event.payload,service_tier:'priority'}))` : ''}
 pi.on('session_start',(_,ctx)=>ctx.ui.notify('hvc-policy-ready','info'))
}`
}
