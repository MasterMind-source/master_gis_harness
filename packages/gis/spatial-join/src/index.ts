/** Native QGIS spatial relation owner; all execution uses the existing local provider. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { SpatialJoinEngine, SpatialJoinError, type EngineConfig } from './engine.ts'
import { parameters, outputSchema } from './schema.ts'
/** Required deployment runtime, authorization and finite work budgets. */
export interface Config extends EngineConfig {}
/** No runtime discovery, implicit reprojection or provider fallback. */
export const Config = z.object({
  python:z.string().required(),workspaceRoot:z.string().required(),
  maxFileBytes:z.number().min(1).max(134217728).required(),
  maxOutputBytes:z.number().min(1).max(134217728).required(),
  maxFeatures:z.number().min(1).max(100000).required(),
  maxFields:z.number().min(1).max(128).required(),
  maxPairs:z.number().min(1).max(1000000).required(),
  maxCandidates:z.number().min(1).max(1000000).required(),
  maxOutputRows:z.number().min(1).max(100000).required(),
  timeoutMs:z.number().min(1).max(300000).required(),
})
/** Logical Plugin identity; qgis variant version is recorded in each receipt. */
export const name = 'gis-vector-spatial-join'
/** Existing Host services; no parallel execution service. */
export const inject = ['tools','subprocess']
/**
 * Register the unique Tool and abort/join active work on unload.
 * @param ctx - Native Tools and local managed process services.
 * @param config - Explicit approved deployment configuration.
 */
export function apply(ctx:Context,config:Config):void {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new SpatialJoinError('NOT_READY','Host local subprocess provider required')
  const engine = new SpatialJoinEngine(ctx.subprocess,config)
  ctx.effect(()=>()=>engine.dispose())
  ctx.effect(()=>ctx.tools.register(defineTool({
    name:'spatial.relate',description:'Join attributes, count matching B features per A, or aggregate numeric B values over spatial pairs. Preserves A geometry except grouped tables. Returns a new GeoPackage and bounded QC receipt; no scientific certification.',parameters,
    output:{ schema:outputSchema,render:(_args,value)=>[{ type:'text',text:JSON.stringify({
      success:value.success,tool:value.tool,plugin:value.plugin,schemaVersion:value.schemaVersion,
      pluginVersion:value.pluginVersion,toolVersion:value.toolVersion,sessionId:value.sessionId,callId:value.callId,
      status:value.status,mode:value.mode,predicate:value.predicate,
      output:{ path:value.output.path,layer:value.output.layer,
        sha256:value.output.sha256,featureCount:value.output.featureCount },
      metrics:value.metrics,qc:{ readbackPassed:value.qc.readbackPassed,fieldSchemaMatches:value.qc.fieldSchemaMatches,
        featureCountMatches:value.qc.featureCountMatches,geometryPreserved:value.qc.geometryPreserved,
        rows:value.qc.rows },
    }) }] },
    async execute(args,exec) {
      if (!exec.agent?.session.header.cwd) throw new SpatialJoinError('WORKSPACE','Native Session required')
      if ([exec.callId, exec.agent.session.id].some(id => id.length > 128 || /[\x00-\x1f]/.test(id))) {
        throw new SpatialJoinError('WORKSPACE','Invalid native Session or call identity')
      }
      return engine.relate(args,{
        workspaceRoot:exec.agent.session.header.cwd,sessionId:exec.agent.session.id,callId:exec.callId,signal:exec.signal,
      })
    },
  })))
}
