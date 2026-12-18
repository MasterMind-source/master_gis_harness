import { expect, it } from 'vitest'
import { recordedArtifacts, recordedSource } from '../src/preview-source.ts'

const hash = 'a'.repeat(64)
function events(tool: string, path = '/map.gpkg') {
  const value = { success: true, tool, plugin: 'gis-vector-geometry', schemaVersion: 1, pluginVersion: '0.2.2-rc.1',
    toolVersion: '0.2.2-rc.1', sessionId: 's', callId: 'c', output: { path, sha256: hash } }
  return [{ type: 'tool/call', seq: 1, data: { callId: 'c', name: tool } },
    { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c', isError: false,
      content: [{ type: 'text', text: JSON.stringify(value) }] } } }]
}

it('rejects unknown tools, wrong owners and duplicates even with matching output bytes', () => {
  const pair = events('vector.buffer')
  expect(recordedSource(pair, 's', '/map.gpkg', hash).verified).toBe(true)
  for (const forged of [events('unknown'), events('vector.reproject'), [...pair, pair[1]]]) {
    expect(recordedArtifacts(forged, 's')).toEqual([])
    expect(recordedSource(forged, 's', '/map.gpkg', hash).verified).toBe(false)
  }
})

it('matches a relative artifact only within its recorded workspace', () => {
  const pair = events('vector.buffer', 'map.gpkg')
  expect(recordedSource(pair, 's', '/work/map.gpkg', hash, '/work').verified).toBe(true)
  expect(recordedSource(pair, 's', '/outside/map.gpkg', hash, '/work').verified).toBe(false)
  expect(recordedSource(events('vector.buffer', '../map.gpkg'), 's', '/map.gpkg', hash, '/work').verified).toBe(false)
})
