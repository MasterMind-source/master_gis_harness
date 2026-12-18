// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { nextLoad, prepareViewer, verifiedPick } from '../src/client/viewer-channel.ts'

const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-original'">
<body><script id="viewer-data" type="application/json">{"sessionId":"s","objectId":"tower"}</script></body>`
const grant = prepareViewer(html, 's', 'runs/a/viewer.html', 'a'.repeat(64))!.grant
const first = nextLoad(grant, 1)
const current = nextLoad(grant, 2)
const data = { ...current, type: 'gis-pick', pickXyz: [1, 2, 3] }
const event = (changes = {}, source: Window | null = window) =>
  new MessageEvent('message', { origin: 'null', source, data: { ...data, ...changes } })

it('pins the offline CSP, rotates the challenge on reload and admits only the authorized pick', () => {
  expect(prepareViewer(html, 's', grant.artifactRef, grant.sha256)?.html).toContain("'sha256-original'")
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
