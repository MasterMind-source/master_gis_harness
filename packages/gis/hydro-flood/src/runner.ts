/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'
const ceilings={ maxFileBytes:536870912,maxCells:65_536,maxOutputBytes:33_554_432,memoryBytes:8_589_934_592,timeoutMs:180000 }

export class FloodRunner{private lifetime=new AbortController();private pending:Promise<Receipt>|undefined;private exitUnknown=false;private readonly options:Config;constructor(_ctx: Context,config:Config,private backend:string){if(!isAbsolute(config.python)||resolve(config.python)!==config.python||!isAbsolute(config.grassBinary)||resolve(config.grassBinary)!==config.grassBinary||config.grassVersion!=='8.4.1'||!/^\d+\.\d+\.\d+$/.test(config.gdalVersion)||!config.trustedRoots.length||config.trustedRoots.some(r=>!isAbsolute(r)||r===sep||resolve(r)!==r))throw failure('CONTRACT','Configure canonical Python, GRASS 8.4.1, GDAL and trusted roots');for(const k of Object.keys(ceilings) as (keyof typeof ceilings)[]){const v=config[k];if(!Number.isSafeInteger(v)||v<=0||v>ceilings[k])throw failure('CONTRACT',`Invalid host budget ${k}`)}if(config.memoryBytes<1_073_741_824)throw failure('CONTRACT','Flood worker requires at least 1 GiB');this.options=Object.assign({}, config, { trustedRoots:[...config.trustedRoots] })}
  async execute(req:Request,root:string,caller:AbortSignal,id:CallIdentity){if(this.lifetime.signal.aborted||this.exitUnknown)throw failure('BACKEND_UNAVAILABLE','Worker unavailable');if(this.pending)throw failure('BUSY','Wait for the active flood call');const p=this.run(req,root,caller,id);this.pending=p;try{return await p} catch (error) {
    if (SandboxError.requiresInspection(error)) this.exitUnknown = true
    throw error
  }finally{this.pending=undefined}}
  private async run(req:Request,root:string,caller:AbortSignal,id:CallIdentity){const { python: _python,trustedRoots,grassBinary,grassVersion,gdalVersion,...limits }=this.options;const signal=AbortSignal.any([caller,this.lifetime.signal,AbortSignal.timeout(limits.timeoutMs)]);if(!isAbsolute(root))throw failure('WORKSPACE','Session cwd must be absolute');const job=JSON.stringify({ ...req,root,trustedRoots,grassBinary,grassVersion,gdalVersion,limits,context:id });if(Buffer.byteLength(job)>65536)throw failure('INPUT','Flood request exceeds job byte limit');return await withWorkspace({ worker: this.backend, fields: ['dem'],
    target: 'output_dir', stdoutBytes: 32768, directory: true }, JSON.parse(job) as object, signal, (text) => {
    let value:unknown
    try{value=JSON.parse(text)}catch(error){throw new Error('CONTRACT: Invalid flood receipt',{ cause:error })}
    if(value&&typeof value==='object'&&'success' in value&&value.success===false){if('code' in value&&typeof value.code==='string'&&'message' in value&&typeof value.message==='string')throw failure(value.code,value.message);throw failure('CONTRACT','Worker returned an invalid refusal')}
    const receipt=parseReceipt(value,req,id,this.options)
    return receipt
  })}
  async dispose(){this.lifetime.abort();await Promise.allSettled([this.pending])}}
