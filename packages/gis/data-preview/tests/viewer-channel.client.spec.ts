// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { nextLoad, prepareViewer, verifiedPick, verifiedQgisPick } from '../src/client/viewer-channel.ts'

const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-original'">
<body><script id="viewer-data" type="application/json">{"sessionId":"s","objectId":"tower","frame":{"id":"local-z"}}</script></body>`
const grant = prepareViewer(html, 's', 'runs/a/viewer.html', 'a'.repeat(64))!.grant
const first = nextLoad(grant, 1)
const current = nextLoad(grant, 2)
const data = { ...current, type: 'gis-pick', pickXyz: [1, 2, 3] }
const event = (changes = {}, source: Window | null = window) =>
  new MessageEvent('message', { origin: 'null', source, data: { ...data, ...changes } })

it('pins the offline CSP, rotates the challenge on reload and admits only the authorized pick', () => {
  const viewer = prepareViewer(html, 's', grant.artifactRef, grant.sha256)
  expect(viewer?.html).toContain("'sha256-original'")
  expect(viewer?.frameId).toBe('local-z')
  expect(prepareViewer(html, 'other', grant.artifactRef, grant.sha256)).toBeNull()
  expect(first.challenge).not.toBe(current.challenge)
  expect(verifiedPick(event(), window, current)).toEqual([1, 2, 3])
})

it('refuses a forged or missing source even with matching credentials', () => {
  expect(verifiedPick(event({}, null), null, current)).toBeNull()
  const frame = document.createElement('iframe')
  document.body.append(frame)
  try { expect(verifiedPick(event(), frame.contentWindow, current)).toBeNull() }
  finally { frame.remove() }
})

it.each([
  { loadGeneration: first.loadGeneration }, { challenge: first.challenge }, { objectId: 'other' },
  { artifactRef: 'runs/b/viewer.html' }, { sessionId: 'other' }, { sha256: 'f'.repeat(64) },
  { proof: 'forged' }, { pickXyz: [1, NaN, 3] }, { pickXyz: [1, 2] },
])('rejects a mismatch in %o', (changes) => {
  expect(verifiedPick(event(changes), window, current)).toBeNull()
})

it('binds click-back to a proven viewer, the displayed frame and lossless desktop feature IDs', () => {
  const displayed = { projectRevision: 8, requestSeq: 4 }
  const selection = { revision: 8, layerId: 'roads_1', dataDigest: 'f'.repeat(64), fid: '9223372036854775807' }
  const message = { type: 'gis-qgis-pick', selection, requestSeq: 4 }
  const read = (patch: object) => verifiedQgisPick(event({ ...message, ...patch }), window, current, displayed)
  expect(read({})).toEqual({ kind: 'qgis', ...selection })
  expect(read({ proof: 'wrong' })).toBeNull()
  expect(read({ requestSeq: 3 })).toBeNull()
  expect(read({ type: 'gis-pick' })).toBeNull()
  for (const change of [{ revision: 7 }, { fid: '9223372036854775808' }, { fid: '09' }, { fid: 2 ** 53 },
    { layerId: '../a' }, { dataDigest: '0' }, { fid: 42, fids: [42, '42'] }, { fid: 3, fids: [2] }]) {
    expect(read({ selection: { ...selection, ...change } })).toBeNull()
  }
})

it('rejects a different feature or visible layer even with a valid viewer grant and frame key', () => {
  const selection = { revision: 8, layerId: 'roads', dataDigest: 'f'.repeat(64), fid: 42 }
  const layers = [selection, { layerId: 'lakes', dataDigest: 'b'.repeat(64) }]
  const displayed = { projectRevision: 8, requestSeq: 4, layers, selection }
  const read = (patch: object) => verifiedQgisPick(event({
    type: 'gis-qgis-pick', requestSeq: 4, selection: { ...selection, ...patch },
  }), window, current, displayed)
  expect(read({})).toEqual({ kind: 'qgis', ...selection })
  expect(read({ fid: 43 })).toBeNull()
  expect(read({ ...layers[1] })).toBeNull()
  displayed.layers = []
  expect(read({})).toBeNull()
})
