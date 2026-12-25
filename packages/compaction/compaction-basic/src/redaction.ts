/** Deterministic redaction for the compaction input and its durable output. */

import assert from 'node:assert/strict'
import type { ContentBlock, ImageBlock, LlmImageRequestPricing, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { fileHandleText } from '@deepseek-ai/dsh-llm'

const REDACTED = '[redacted]'
const PRIVATE_PATH = /\b[A-Z]:[\\/]+Users[\\/]+|\/(?:root|home|Users|var\/run|run\/user\/\d+)\//iu
const QUOTED_PATH = /(["'\x60])((?:[A-Z]:[\\/]+Users[\\/]+|\/(?:root|home|Users|var\/run|run\/user\/\d+)\/)[^\r\n]*?)\1/giu
const BARE_PATH = /(?:\b[A-Z]:[\\/]+Users[\\/]+|\/(?:root|home|Users|var\/run|run\/user\/\d+)\/)[^\s"'\x60<>,;)\]}]*/giu
const PEM = /-----BEGIN [A-Z0-9][A-Z0-9 -]*-----[\s\S]*?(?:-----END [A-Z0-9][A-Z0-9 -]*-----|$)/giu
const AUTH_HEADER = /((?:^|[\s"'])\b(?:proxy[-_])?authorization["']?[ \t]*:[ \t]*)(?:bearer|basic|digest|negotiate)[ \t]+[^\r\n"'<>]+/giu
const HEADER_LINE = /^([ \t]*(?:(?:proxy-)?authorization|(?:set-)?cookie|x-api-key)[ \t]*:[ \t]*)\S[^\r\n]*/gimu
const FIELD = new RegExp(
  String.raw`(?:^|(?<=[^\w-]))(\*{1,2}|__|["'\x60]?)((?:(?:one[- ]time|single[- ]use|[\w-]+)[ \t]+(?:key|token|secret|nonce|credential)s?)|[\w-]+)`
  + String.raw`(?:\1[ \t]*(?:[:=]|\r?\n)|[:=]\1)\s*`,
  'giu',
)
const FIELD_VALUE = new RegExp(
  String.raw`^(?:[|>][+-]?(?:\r?\n[ \t]+[^\r\n]*)+|\x60{3}[\s\S]*?(?:\x60{3}|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`
  + String.raw`|\x60[^\x60]*\x60|\[redacted\]|[^\s,;&}\]]+(?:\r?\n[ \t]+[^\r\n]+)*)`,
  'u',
)
const FLAG = /(--)([\w-]+)(\s+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;&]+)/gu
const CREDENTIAL_VALUE = new RegExp(
  String.raw`\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}`
  + String.raw`|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b`,
  'gu',
)
const SCHEMA_VALUES: ReadonlySet<string> = new Set(['default', 'example', 'examples', 'const', 'enum'])

/** Match credential and live authorization fields across JSON, header and environment naming. */
function sensitiveKey(key: string): boolean {
  const name = key.replace(/[^a-z0-9]/giu, '').toLowerCase()
  return /\s(?:key|token)s?$/iu.test(key)
    || /(?:nonce|password|passwd|secret|credentials?|apikey|privatekey|secretkey|clientkey|accesskey|signingkey)s?$/u.test(name)
    || /^(?:authorization|proxyauthorization|cookie|setcookie|permissions?|permissionsnapshot)$/u.test(name)
    || /^(?:executionauthorized|approved|approvalstatus|approvaldecision)$/u.test(name)
    || /^(?:tokens?|keys?|pem)$/u.test(name)
    || /(?:onetime|singleuse|access|refresh|session|auth|authorization|activation|approval|selection)tokens?$/u.test(name)
    || /(?:bearer|csrf|security|api|github|gitlab|huggingface|hf)tokens?$/u.test(name)
}

// Preserve line boundaries so a match spanning blocks can be split back into its original roles.
function breaks(value: string): string {
  return '\n'.repeat(value.split('\n').length - 1)
}

function mask(value: string): string {
  return REDACTED + breaks(value)
}

// Embedded JSON can span blocks and include quoted brackets or nested arrays.
function fieldValue(tail: string): string | undefined {
  if (!tail.startsWith('[')) return FIELD_VALUE.exec(tail)?.[0]
  let depth = 0
  let quoted = false
  for (let i = 0; i < tail.length; i++) {
    const char = tail[i]
    if (quoted && char === '\\') i++
    else if (char === '"') quoted = !quoted
    else if (!quoted && char === '[') depth++
    else if (!quoted && char === ']' && --depth === 0) return tail.slice(0, i + 1)
  }
  return tail
}

function redactText(text: string): string {
  const withoutHeaders = text
    .replace(PEM, mask)
    .replace(/\b(?:Bearer|Basic)\s+[A-Z0-9+/_.~=-]+/giu, mask)
    .replace(HEADER_LINE, (_match, prefix: string) => prefix + REDACTED)
    .replace(AUTH_HEADER, (_match, prefix: string) => prefix + REDACTED)
  let cursor = 0
  let result = ''
  for (const match of withoutHeaders.matchAll(FIELD)) {
    const key = match[2]
    if (match.index < cursor || key === undefined || !sensitiveKey(key)) continue
    const valueStart = match.index + match[0].length
    const tail = withoutHeaders.slice(valueStart)
    const value = fieldValue(tail)
    if (value === undefined) continue
    result += withoutHeaders.slice(cursor, valueStart) + JSON.stringify(REDACTED) + breaks(value)
    cursor = valueStart + value.length
  }
  return (result + withoutHeaders.slice(cursor))
    .replace(FLAG, (match, prefix: string, key: string, separator: string, value: string) =>
      sensitiveKey(key) ? prefix + key + separator + '"' + mask(value) + '"' : match)
    .replace(CREDENTIAL_VALUE, mask)
    .replace(QUOTED_PATH, (_match, quote: string) => quote + REDACTED + quote)
    .replace(BARE_PATH, REDACTED)
}

/** Redact values in a detached JSON-compatible graph, including embedded JSON strings. */
function redactValue(value: unknown, schema = false): unknown {
  if (typeof value === 'string') {
    const first = value.trimStart()[0]
    if (first === '{' || first === '[') {
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch (error: unknown) {
        if (!(error instanceof SyntaxError)) throw error
        return redactText(value)
      }
      const encoded = JSON.stringify(redactValue(parsed))
      return encoded === JSON.stringify(parsed) ? value : encoded
    }
    return redactText(value)
  }
  if (Array.isArray(value)) return value.map(item => redactValue(item, schema))
  if (value === null || typeof value !== 'object') return value
  return redactRecord(value, schema)
}

function redactRecord(value: object, schema: boolean, sensitiveSchema = false): Record<string, unknown> {
  const fields: [string, unknown][] = Object.entries(value).filter(([key]) => !sensitiveSchema || !SCHEMA_VALUES.has(key))
  return Object.fromEntries(fields.map(([key, field]) => {
    if (schema && (key === 'properties' || key === 'patternProperties') && field !== null && typeof field === 'object') {
      // Schema property names declare fields. Keep definitions and remove credential examples.
      const definitions: [string, unknown][] = Object.entries(field)
      return [key, Object.fromEntries(definitions.map(([property, definition]) => [
        property, definition !== null && typeof definition === 'object'
          ? redactRecord(definition, true, sensitiveKey(property))
          : redactValue(definition, true),
      ]))]
    }
    const privatePathKey = PRIVATE_PATH.test(key)
    const next = privatePathKey || (!schema && sensitiveKey(key) && field !== false)
      ? REDACTED
      : redactValue(field, schema && !SCHEMA_VALUES.has(key))
    return [privatePathKey ? REDACTED : key, next]
  }))
}

/**
 * Remove sensitive values while keeping the same tool call identifiers and names.
 * @param content - summary input or output content.
 * @returns detached redacted blocks.
 */
export function redactCompactionContent(content: readonly ContentBlock[]): ContentBlock[] {
  const blocks = content.filter((block) => {
    const type: string = block.type
    if (type === 'gis-agent-context') return false
    const source = 'source' in block ? block.source : undefined
    return !(source && typeof source === 'object' && 'kind' in source && source.kind === 'gis-agent-context')
  })
  const text = blocks.flatMap((block) => {
    if (block.type !== 'text' && block.type !== 'reasoning') return []
    // Handle structured fields before combining blocks so array and object values are masked as a unit.
    const first = block.text.trimStart()[0]
    return [first === '{' || first === '[' ? String(redactValue(block.text)) : block.text]
  })
  const lines = redactText(text.join('\n')).split('\n')
  let index = 0
  let offset = 0
  return blocks.map((block) => {
    switch (block.type) {
      case 'text':
      case 'reasoning': {
        const start = offset
        const original = text[index++]
        assert(original !== undefined, 'Missing text for a compaction content block')
        offset += original.split('\n').length
        return { ...block, text: lines.slice(start, offset).join('\n') }
      }
      case 'tool-call':
        return { ...block, arguments: String(redactValue(block.arguments)) }
      case 'tool-addition':
      case 'tool-removal':
        return { ...block }
      default:
        // Redaction preserves the discriminator. Plugin-defined blocks may carry sensitive fields.
        return redactValue(block) as ContentBlock
    }
  })
}

/**
 * Redact model-visible content and replay metadata while preserving message identity and tool pairing.
 * @param message - projected input message.
 * @returns detached redacted message.
 */
export function redactCompactionMessage(message: Message): Message {
  const source = redactValue(message.source) as Message['source']
  const blocks = message.content.map((block): ContentBlock => block.type === 'file'
    ? { type: 'text', text: fileHandleText(block.attachment, undefined) }
    : block)
  return { ...message, source, content: redactCompactionContent(blocks) } as Message
}

/**
 * Replace images whose routed handle text would add a sensitive value.
 * @param messages - redacted history before the adapter projects image handles.
 * @param pricing - route declaration describing the exact image handle text.
 * @returns history with path-free text for affected occurrences.
 */
export function redactCompactionImageHandles(
  messages: readonly Message[],
  pricing: LlmImageRequestPricing | undefined,
): readonly Message[] {
  if (pricing === undefined) return messages
  const images = messages.flatMap(message => message.content.filter((block): block is ImageBlock => block.type === 'image'))
  if (images.length === 0) return messages
  const prices = pricing.priceImages(images)
  if (prices.length !== images.length) {
    throw new Error('compaction: route image pricing did not describe every image occurrence')
  }
  let cursor = 0
  return messages.map(message => ({
    ...message,
    content: message.content.map((block): ContentBlock => {
      if (block.type !== 'image') return block
      // oxlint-disable-next-line typescript/no-non-null-assertion -- occurrence counts match
      const { text } = prices[cursor++]!
      return redactText(text) === text
        ? block
        : { type: 'text', text: 'Image omitted from summarization because its handle contains private information.' }
    }),
  }))
}

/**
 * Redact auxiliary tool descriptions and schemas while preserving tool names.
 * @param tool - tool declaration used to reconstruct the summarization request.
 * @returns a detached tool declaration.
 */
export function redactCompactionTool(tool: ToolSchema): ToolSchema {
  return {
    ...tool,
    description: redactText(tool.description),
    parameters: redactRecord(tool.parameters, true),
  }
}
