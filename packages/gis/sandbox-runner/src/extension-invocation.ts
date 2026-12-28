/** Bounded object schemas shared by proposal review and extension invocation. */
import { assertObjectJsonSchema, validateJsonSchemaValue, JsonSchemaError, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { containsPrivateKey } from './extension-files.ts'
import { isPayloadPath, type ExtensionCandidate } from './extension-manifest.ts'
import { canonical, ReleaseError } from './extension-integrity.ts'

type SchemaField = 'schema' | 'contract.output_schema'

const unsupportedKeywordSuffix = ' is not a supported keyword (subset: type/oneOf/properties/required/additionalProperties/items/enum/const + annotations)'
const keywordLocation = /^schema(?:\.properties\.[\p{L}\p{N}_-]+|\.items|\.oneOf\[\d+\])*\.(\$?[A-Za-z][A-Za-z0-9_]{0,31})$/u

function unsupportedKeywordDetails(field: SchemaField, violations: readonly string[]) {
  const keywords = new Set<string>()
  let unsupported = false
  for (const violation of violations) {
    if (!violation.endsWith(unsupportedKeywordSuffix)) continue
    unsupported = true
    // Keep only the keyword token. The validator's property path can contain arbitrary candidate text.
    const keyword = keywordLocation.exec(violation.slice(0, -unsupportedKeywordSuffix.length))?.[1]
    if (keyword) keywords.add(keyword)
    if (keywords.size === 8) break
  }
  return unsupported ? { kind: 'UNSUPPORTED_SCHEMA_KEYWORD', field, keywords: [...keywords] } : undefined
}

/** Parse an object schema within the byte and nesting limits for extensions.
 * @param input - Candidate JSON text.
 * @returns A supported object schema, or undefined on invalid or excessive input.
 */
export function parseContract(input: string): ObjectJsonSchema | undefined {
  return parseSchema(input)
}

function parseSchema(input: string, field?: SchemaField): ObjectJsonSchema | undefined {
  if (Buffer.byteLength(input) > 8192) return undefined
  try {
    const value: unknown = JSON.parse(input)
    const pending: { value: unknown; depth: number }[] = [{ value,depth:0 }]
    for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
      if (entry.depth > 24) return undefined
      if (entry.value !== null && typeof entry.value === 'object') {
        for (const child of Object.values(entry.value)) pending.push({ value:child,depth:entry.depth+1 })
      }
    }
    assertObjectJsonSchema(value)
    return value
  } catch (error) {
    if (error instanceof JsonSchemaError) {
      if (field) throw new ReleaseError('INVALID_MANIFEST', unsupportedKeywordDetails(field, error.violations))
      return undefined
    }
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

/** The callable receives request alone. The Host chooses entrypoint from the pinned manifest. */
export interface ExtensionInvocation {
  entrypoint: ExtensionCandidate['entrypoint']
  request: {
    protocol: 'gis.extension.invoke.v1'
    kind: ExtensionCandidate['kind']
    params: Record<string, z.core.util.JSONType>
    inputs: Record<string, string>
    output_dir: '/output'
  }
}

const leaf = z.string().regex(/^[\w-][\w.-]{0,127}$/u).refine(isPayloadPath)

/** Reject unsupported schemas before invocation. Unsupported keywords carry bounded diagnostic metadata in the refusal's cause.
 * @param descriptor - Validated candidate or pinned snapshot descriptor.
 * @returns The supported object schemas for parameters and optional return value.
 */
export function extensionSchemas(descriptor: ExtensionCandidate): {
  input: ObjectJsonSchema
  value: ObjectJsonSchema | undefined
} {
  const input = parseSchema(canonical(descriptor.schema), 'schema')
  if (!input) throw new ReleaseError('INVALID_MANIFEST')
  const output = descriptor.contract.output_schema
  const value = output === undefined ? undefined : parseSchema(canonical(output), 'contract.output_schema')
  if (output !== undefined && !value) throw new ReleaseError('INVALID_MANIFEST')
  return { input, value }
}

/** Validate sample parameters and staged input names for the selected extension.
 * @param descriptor - Candidate or verified descriptor chosen by the Host.
 * @param params - JSON object checked against descriptor.schema.
 * @param names - Names staged by the Host under /input.
 * @returns Detached stdin for Sandbox.run, or throws INVALID_MANIFEST on invalid arguments.
 */
export function extensionInvocation(descriptor: ExtensionCandidate, params: ExtensionInvocation['request']['params'],
  names: readonly string[]): ExtensionInvocation {
  const { input } = extensionSchemas(descriptor)
  if (validateJsonSchemaValue(input, params).length || names.some(name => !leaf.safeParse(name).success)
    || new Set(names).size !== names.length) throw new ReleaseError('INVALID_MANIFEST')
  const request = {
    protocol: 'gis.extension.invoke.v1', kind: descriptor.kind, params: structuredClone(params),
    inputs: Object.fromEntries(names.map(name => [name, '/input/' + name])), output_dir: '/output',
  } as const
  if (containsPrivateKey(canonical(request))) throw new ReleaseError('INVALID_PAYLOAD')
  return { entrypoint: { ...descriptor.entrypoint }, request }
}
