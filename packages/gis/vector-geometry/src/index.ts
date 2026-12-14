/** Native bounded per-feature QGIS geometry processing with independent OGR QC. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { GeometryEngine, GeometryError, type EngineConfig } from './engine.ts'
import { measureParameters, simplifyParameters, repairParameters, bufferParameters, outputSchema } from './schema.ts'
/** Deployment-selected Python, approved workspace and explicit resource budgets. */
export interface Config extends EngineConfig {}
/** No backend discovery or implicit budget defaults. */
export const Config = z.object({
  python:z.string().required(),workspaceRoot:z.string().required(),maxFileBytes:z.number().required(),maxOutputBytes:z.number().required(),
  maxFeatures:z.number().required(),maxFields:z.number().required(),maxVertices:z.number().required(),
  maxTotalVertices:z.number().required(),maxMemoryBytes:z.number().required(),timeoutMs:z.number().required(),
})
/** Frozen logical plugin identity. */
export const name = 'gis-vector-geometry'
/** Existing Host services; provider ownership remains with the Host. */
export const inject = ['tools','subprocess']
/** @param ctx - Native tools and local subprocess provider. @param config - Host-approved authorization and runtime. */
export function apply(ctx:Context,config:Config):void {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new GeometryError('NOT_READY','Host local subprocess provider required')
  const engine = new GeometryEngine(ctx.subprocess,config)
  ctx.effect(()=>()=>engine.dispose())
  function register(operation:'measure'|'simplify'|'repair'|'buffer', description:string, parameters:typeof measureParameters|typeof simplifyParameters|typeof repairParameters|typeof bufferParameters) {
    ctx.effect(()=>ctx.tools.register(defineTool({ name:operation === 'buffer' ? 'vector.buffer' : 'vector.geometry.' + operation,description,parameters,
      output:{ schema:outputSchema,render:(_args,value)=>[{ type:'text',text:JSON.stringify(value) }] },
      async execute(args,exec) {
        if (!exec.agent?.session.header.cwd) throw new GeometryError('WORKSPACE','Native Session workspace required')
        return engine.process(operation,args,{
          workspaceRoot:exec.agent.session.header.cwd,sessionId:exec.agent.session.id,
          callId:exec.callId,signal:exec.signal,
        })
      },
    })))
  }
  register('buffer','Buffer projected-metre features into a new GeoPackage with verified polygon geometry, counts and hashes.',bufferParameters)
  register('measure','Measure per-feature projected-metre polygon area/perimeter or line length into a new GeoPackage. Returns totals, explicit units and source/output hashes after full readback QC.',measureParameters)
  register('simplify','Simplify each line or polygon into a new GeoPackage. Returns vertex/type/validity evidence and verified tolerance containment; does not preserve shared boundaries between features.',simplifyParameters)
  register('repair','Repair per-feature geometry with native linework MakeValid into a new GeoPackage. Returns before/after validity and type evidence; rejects collections, empty results and dimensional collapse.',repairParameters)
}
