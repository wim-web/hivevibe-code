import type { Permission } from '../settings.ts'
import type { RunPolicy } from './harness.ts'
import { memoryReadTool } from './memory.ts'

// Loaded explicitly for this process only. Automatic extension loading stays off.
// The host waits for session_start before letting a prompt reach the agent.
export function policy(
  permission: Permission,
  fast: boolean,
  run?: Pick<RunPolicy, 'system' | 'readOnly' | 'readMemory'>,
  inspect = false,
) {
  return `export default function(pi) {
 const permission=${JSON.stringify(permission)}
 const managed=${!!run}
 ${
   inspect
     ? `pi.registerTool({
    name:'inspect', label:'読み取り専用でコマンドを実行',
    description:'Run a read-only shell command or test in the project. No network. Only $TMPDIR is writable.',
    parameters:{type:'object', additionalProperties:false, required:['command'], properties:{command:{type:'string'}}},
    async execute(_id,params,_signal,_onUpdate,ctx) {
      const result=await ctx.ui.input('inspect',JSON.stringify(params))
      return {content:[{type:'text',text:result ?? 'Command not executed'}],details:{}}
    }
 })`
     : ''
 }
 ${
   run?.readMemory
     ? `const memoryTool=${JSON.stringify(memoryReadTool)}
 pi.registerTool({
   name:memoryTool,
   label:'Read scoped memory',
   description:'Read one relevant Markdown note using its exact key and version from the scoped MEMORY.md index.',
   parameters:{
     type:'object',
     additionalProperties:false,
     required:['key','version'],
     properties:{
       key:{type:'string',maxLength:64,pattern:'^[a-z0-9]+(?:-[a-z0-9]+)*$'},
       version:{type:'integer',minimum:1,maximum:4294967295}
     }
   },
   async execute(_id,params,_signal,_onUpdate,ctx){
     const response=await ctx.ui.input(memoryTool,JSON.stringify(params))
     return {content:[{type:'text',text:response ?? 'Memory detail unavailable'}],details:{}}
   }
 })`
     : ''
 }
 ${run ? `pi.on('before_agent_start',event=>({systemPrompt:event.systemPrompt+'\\n\\n'+${JSON.stringify(run.system)}}))` : ''}
 pi.on('tool_call',async(event,ctx)=>{
   ${inspect ? "if(event.toolName==='inspect')return" : ''}
   ${run?.readMemory ? 'if(event.toolName===memoryTool)return' : ''}
   if(permission==='chat'||(${!!run?.readOnly} && event.toolName!=='read'))return {block:true,terminate:true,reason:'Tools disabled'}
   if(!managed && permission==='full')return
   if(!managed && permission==='edit'&&['read','write','edit'].includes(event.toolName))return
   const ok=await ctx.ui.confirm(event.toolName,JSON.stringify(event.input,null,2))
   if(!ok)return {block:true,reason:'User declined this action'}
 })
 ${fast ? `pi.on('before_provider_request',event=>({...event.payload,service_tier:'priority'}))` : ''}
 pi.on('session_start',(_,ctx)=>ctx.ui.notify('hvc-policy-ready','info'))
}`
}
