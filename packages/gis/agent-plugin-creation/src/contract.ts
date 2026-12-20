/** Bounded object schemas shared by proposal review and extension invocation. */
import { assertObjectJsonSchema, JsonSchemaError, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/** @param input - Candidate JSON text.
 * @returns A supported object schema, or undefined on invalid or excessive input.
 */
export function parseContract(input: string): ObjectJsonSchema | undefined {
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
    if (error instanceof SyntaxError || error instanceof JsonSchemaError) return undefined
    throw error
  }
}
