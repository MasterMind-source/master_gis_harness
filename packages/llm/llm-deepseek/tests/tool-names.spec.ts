/** DeepSeek wire compatibility, request preflight and projected tool availability. */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createDeveloperMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { ToolNames } from '../src/tool-names.ts'
import { MODEL } from './helpers.ts'

const tool = (name: string) => ({ name, description: '', parameters: {} })
const change = (type: 'tool-addition' | 'tool-removal', toolName: string) =>
  createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type, toolName }] })
const invalid: unknown = expect.objectContaining({ code: 'INVALID_REQUEST' })
const malformed: unknown = expect.objectContaining({ code: 'UNKNOWN_OR_INACTIVE_TOOL' })

describe('Messages tool names', () => {
  it.each(['a', 'Read_1-foo', 'a'.repeat(63), 'Z'.repeat(64), 'DSHX_read'])('preserves %s', (name) => {
    const names = new ToolNames([tool(name)], [])
    expect(names.encode(name)).toBe(name)
    expect(names.decode(name)).toBe(name)
  })

  it.each(['io.convert', '栅格.剪裁', 'a /b#%📐', 'dshx_read', 'a'.repeat(65)])('hashes the complete name %s', (name) => {
    const names = new ToolNames([tool(name)], [])
    const wire = names.encode(name)
    expect(wire).toMatch(/^dshx_[A-Za-z0-9_-]{0,26}_[a-f0-9]{32}$/u)
    expect(wire.endsWith(createHash('sha256').update(name).digest('hex').slice(0, 32))).toBe(true)
    expect(names.decode(wire)).toBe(name)
    expect(() => names.decode(name)).toThrow(malformed)
  })

  it('distinguishes names with equal hints and identical first 64 characters across requests', () => {
    const prefix = 'x'.repeat(64)
    const tools = [tool(prefix + 'a'), tool(prefix + 'b')]
    const first = new ToolNames(tools, [])
    const second = new ToolNames([...tools].reverse(), [])
    const wires = tools.map(({ name }) => first.encode(name))
    expect(wires[0]).toHaveLength(64)
    expect(wires[0]).not.toBe(wires[1])
    expect(tools.map(({ name }) => second.encode(name))).toEqual(wires)
  })

  it('rejects serialization with an unrelated request mapping', () => {
    expect(() => new ToolNames([], []).encode('other')).toThrow(invalid)
  })

  it('rejects duplicate declarations even if the first is deferred', () => {
    expect(() => new ToolNames([{ ...tool('search'), deferLoading: true }, tool('search')], [])).toThrow(invalid)
  })

  it('rejects a digest collision between a declaration and a historical reference', () => {
    // UTF-8 encodes an unpaired surrogate as U+FFFD, forcing equal hints and digests.
    expect(() => new ToolNames([tool('a.\uD800')], [change('tool-removal', 'a.\uFFFD')])).toThrow(invalid)
  })

  it('rejects impersonation of another tool in either declaration order', () => {
    const name = 'io.convert'
    const wire = new ToolNames([tool(name)], []).encode(name)
    for (const pair of [[name, wire], [wire, name]]) {
      expect(() => new ToolNames(pair.map(tool), [])).toThrow(invalid)
    }
  })

  it('encodes past calls and removals without admitting either in the response', () => {
    const past = createAssistantMessage({ source: { provider: 'deepseek-official', model: MODEL }, content: [
      { type: 'tool-call', id: ToolCallId('old'), name: 'past.call', arguments: '{}' },
    ] })
    const names = new ToolNames(undefined, [past, change('tool-removal', 'past.tool')])
    for (const name of ['past.call', 'past.tool']) {
      const wire = names.encode(name)
      expect(wire).toMatch(/^dshx_/u)
      expect(() => names.decode(wire)).toThrow(malformed)
    }
  })

  it('applies developer changes in order and keeps admission local to each request', () => {
    const name = 'gis.inspect'
    const tools = [tool(name)]
    const remove = change('tool-removal', name)
    const add = change('tool-addition', name)
    const removed = new ToolNames(tools, [add, remove])
    const restored = new ToolNames(tools, [remove, add])
    const wire = removed.encode(name)
    expect(restored.decode(wire)).toBe(name)
    expect(() => removed.decode(wire)).toThrow(malformed)
    expect(() => restored.decode('dshx_gis_inspect')).toThrow(malformed)
  })

  it('suggests an active selector for historical tools and names only public map tools', () => {
    const selector = 'gis_set_active_tools'
    const past = createAssistantMessage({ source: { provider: 'deepseek-official', model: MODEL }, content: [
      { type: 'tool-call', id: ToolCallId('old'), name: 'private.token', arguments: '{}' },
    ] })
    const names = new ToolNames([tool(selector)], [past])
    const wire = names.encode('private.token')
    const inactive = 'DeepSeek Messages returned an unknown or inactive tool (inactive)'
    expect(() => names.decode(wire)).toThrow(expect.objectContaining({
      code: 'UNKNOWN_OR_INACTIVE_TOOL',
      message: inactive + '. After reopening a Session, use gis_set_active_tools to reselect deferred GIS tools before the next step.',
    }))
    const map = 'map.produce_cartography'
    const reopened = new ToolNames([tool(selector)], [change('tool-removal', map)])
    expect(() => reopened.decode(reopened.encode(map))).toThrow(/gis_set_active_tools to reselect map\.produce_cartography/u)
    expect(() => names.decode('forged')).toThrow(/\(unknown-wire-name\)$/u)
    const removed = new ToolNames([tool(selector)], [past, change('tool-removal', selector)])
    expect(() => removed.decode(wire)).toThrow(expect.objectContaining({ message: inactive }))
  })

  it('reports fixed buckets for unencoded, inactive, forged, unknown and invalid wire names', () => {
    const names = new ToolNames([tool('private.canonical'), { ...tool('private.inactive'), deferLoading: true }], [])
    for (const [wire, bucket] of [
      ['private.canonical', 'unencoded-name'],
      [names.encode('private.inactive'), 'inactive'],
      ['dshx_private_' + 'a'.repeat(32), 'unknown-encoded-name'],
      ['private-unknown', 'unknown-wire-name'],
      ['dshx_private\nsecond-line', 'invalid-wire-name'],
    ] as const) {
      expect(() => names.decode(wire)).toThrow(expect.objectContaining({
        code: 'UNKNOWN_OR_INACTIVE_TOOL', message: `DeepSeek Messages returned an unknown or inactive tool (${bucket})`,
      }))
    }
  })
})
