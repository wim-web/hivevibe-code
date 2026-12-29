import type { Permission } from '../settings.ts'
import type { RunPolicy } from './harness.ts'
import { memoryReadTool } from './memory.ts'

// The host waits for session_start before letting a prompt reach the agent.
export function policy(
  permission: Permission,
  fast: boolean,
  run?: Pick<RunPolicy, 'system' | 'turnContext' | 'readOnly' | 'readMemory'>,
  inspect = false,
  credentialProvider?: string,
  extensionId?: string,
  extensionPath?: string,
) {
  return `${credentialProvider ? "import { createReadStream } from 'node:fs'" : ''}
export default function(pi) {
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
 ${
   run?.system || run?.turnContext
     ? `pi.on('before_agent_start',({messageType, systemPromptOptions: options})=>{
     const instructions=${JSON.stringify(run.system)}
     const result={}
     if(instructions) {
       options.appendSystemPrompt=[options.appendSystemPrompt,instructions].filter(Boolean).join('\\n\\n')
       if(options.forceSystemPrompt!==undefined)result.systemPrompt=options.forceSystemPrompt+'\\n\\n'+instructions
     }
     ${run.turnContext ? `if(messageType==='user')result.message={customType:'hvc-turn-context',display:false,content:${JSON.stringify(run.turnContext)}}` : ''}
     if(Object.keys(result).length)return result
   })`
     : ''
 }
 pi.on('tool_call',async(event,ctx)=>{
   const name=event.toolName
   const readOnly=${!!run?.readOnly}
   const native=${!!extensionId}
   const tool=native ? pi.getAllTools().find(tool=>tool.name===name) : undefined
   const bridge=!native || tool?.sourceInfo?.path===${JSON.stringify(extensionPath || '')}
   ${inspect ? "if(name==='inspect' && bridge)return" : ''}
   ${run?.readMemory ? 'if(name===memoryTool && bridge)return' : ''}
   const writes=['bash','powershell','edit','write']
   const reads=['read','grep','find','ls']
   if(permission==='chat'||(readOnly && (writes.includes(name)||tool?.annotations?.destructiveHint===true||tool?.annotations?.readOnlyHint===false)))
     return {block:true,terminate:true,reason:'Tools disabled'}
   const builtin=!native || tool?.sourceInfo?.source==='builtin'
   const explicit=native && (readOnly ? !(builtin && reads.includes(name)) :
     !builtin && permission!=='full' && [...reads,...writes].includes(name))
   if(!managed && permission==='full' && !explicit)return
   if(!managed && permission==='edit' && builtin && [...reads,'write','edit'].includes(name))return
   const prefix=${JSON.stringify(extensionId || '')}
   const title=prefix && !explicit ? prefix+':'+name : name
   const ok=await ctx.ui.confirm(title,JSON.stringify(event.input,null,2))
   if(!ok)return {block:true,reason:'User declined this action'}
 })
 ${fast ? `pi.on('before_provider_request',event=>({...event.payload,service_tier:'priority'}))` : ''}
 pi.on('session_start',async(_,ctx)=>{
   ${
     credentialProvider
       ? `try {
       const parts=[]
       for await(const part of createReadStream('',{fd:3}))parts.push(part)
       await ctx.modelRegistry.runtime.setRuntimeApiKey(${JSON.stringify(credentialProvider)}, Buffer.concat(parts).toString('utf8'))
     } catch {
       ctx.ui.notify('hvc-credential-failed','error')
       return
     }`
       : ''
   }
   ctx.ui.notify(${JSON.stringify(extensionId ?? 'hvc-policy-ready')},'info')
 })
}`
}
