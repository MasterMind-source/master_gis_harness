/** Native bounded GeoPackage structure checks and explicit new-output attribute cleaning. */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SchemaCleanEngine, SchemaCleanError, type EngineConfig, type ExecutionContext } from './engine.ts'
import { validationParameters, cleaningParameters } from './schema.ts'
declare module '@deepseek-ai/cordis' { interface Context { /** Host-owned schema and attribute executor. */ gisSchemaClean: SchemaCleanService } }
/** Deployment-selected runtime, authorization root and positive budgets; no backend discovery. */
export interface Config extends EngineConfig {}
/** Required deployment configuration. */
export const Config = z.object({
  python:z.string().required(),workspaceRoot:z.string().required(),maxFileBytes:z.number().required(),
  maxOutputBytes:z.number().required(),maxFeatures:z.number().required(),maxFields:z.number().required(),timeoutMs:z.number().required(),
})
/** Stable Plugin identity. */
export const name = 'gis-schema-clean'
/** Native services required for registration. */
export const inject = ['tools']
/** Host entry points share the same authorization, budgets and cleanup as the Tools. */
export class SchemaCleanService extends Service {
  /** @param ctx - Host services. @param engine - Plugin-owned executor. */
  constructor(ctx: Context,private readonly engine: SchemaCleanEngine) { super(ctx,'gisSchemaClean') }
  /**
   * Check a dataset against the requested schema without writing it.
   * @param args - Strict validation JSON.
   * @param exec - Host Session identity.
   * @returns Read-only findings or refusal.
   */
  schemaValidate(args: Record<string,unknown>,exec:ExecutionContext): Promise<Record<string,
    JsonValue>> { return this.engine.schemaValidate(args,exec) }
  /**
   * Publish cleaned attributes after verifying the output.
   * @param args - Explicit mapping and ordered rules.
   * @param exec - Host Session identity.
   * @returns Readback-verified output receipt or refusal.
   */
  attributesClean(args: Record<string,unknown>,exec:ExecutionContext): Promise<Record<string,
    JsonValue>> { return this.engine.attributesClean(args,exec) }
}
/** @param ctx - Native DSH services required by the adapter. @param config - Explicit approved runtime and authorization. */
export async function apply(ctx:Context,config:Config):Promise<void> {

  const engine=new SchemaCleanEngine(config)
  ctx.effect(()=>()=>engine.dispose())
  await ctx.plugin(SchemaCleanService,engine)
  ctx.effect(()=>ctx.tools.register(defineTool({
    name:'dataset.schema_validate',description:'Check GeoJSON or GeoPackage fields, CRS, 2D geometry and declared constraints. Add table to inspect CSV headers and blank counts without modifying either file. Returns bounded findings and source hash; does not certify topology or business meaning.',parameters:validationParameters,
    output:{ schema:{ type:'object',additionalProperties:true },render:(_a,v)=>[{ type:'text',text:JSON.stringify(v) }] },
    async execute(args,exec) { if(!exec.agent?.session.header.cwd) throw new SchemaCleanError('WORKSPACE','Native Session required');return engine.schemaValidate(args,{ workspaceRoot:exec.agent.session.header.cwd,sessionId:exec.agent.session.id,callId:exec.callId,signal:exec.signal }) },
  })))
  ctx.effect(()=>ctx.tools.register(defineTool({
    name:'dataset.attributes.clean',description:'Optionally join GeoJSON or GeoPackage to UTF-8 CSV by confirmed keys. Apply explicit field mappings and ordered attribute operations into a new GeoPackage. Preserves geometry, verifies full readback and source hash, and returns an auditable receipt. Invalid values fail the call or remain complete in quarantine.',parameters:cleaningParameters,
    output:{ schema:{ type:'object',additionalProperties:true },render:(_a,v)=>[{ type:'text',text:JSON.stringify(v) }] },
    async execute(args,exec) { if(!exec.agent?.session.header.cwd) throw new SchemaCleanError('WORKSPACE','Native Session required');return engine.attributesClean(args,{ workspaceRoot:exec.agent.session.header.cwd,sessionId:exec.agent.session.id,callId:exec.callId,signal:exec.signal }) },
  })))
}
