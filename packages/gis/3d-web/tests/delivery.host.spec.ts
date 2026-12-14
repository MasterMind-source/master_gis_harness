import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { ViewerDelivery } from '../src/delivery.ts'

it('returns the receipt-bound bytes with exact CSP and rejects other Sessions, path escapes and replacements', async () => {
  const root = await mkdtemp(join(tmpdir(), 'viewer-delivery-'))
  try {
    const artifactRef = 'runs/prepared/viewer.html'
    const path = join(root, artifactRef)
    await mkdir(dirname(path), { recursive: true })
    const script = 'document.title = "Viewer"'
    const style = 'body{color:#333}'
    const hash = (body: string, format: 'hex' | 'base64') => createHash('sha256').update(body).digest(format)
    const csp = `default-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-${hash(script, 'base64')}'; style-src 'sha256-${hash(style, 'base64')}'`
    const html = `<meta http-equiv="Content-Security-Policy" content="${csp}"><script>${script}</script><style>${style}</style>`
    await writeFile(path, html)
    const sha256 = hash(html, 'hex')
    const service = new ViewerDelivery(root)
    service.record(artifactRef, 'issuer', sha256, await lstat(path, { bigint: true }))
    const signal = new AbortController().signal
    expect(await service.deliver('issuer', root, artifactRef, sha256, signal)).toEqual({ ok: true, html, sha256 })
    expect(await service.deliver('foreign', root, artifactRef, sha256, signal)).toEqual({ ok: false, code: 'SESSION_DENIED' })
    expect(await service.deliver('issuer', root, '../viewer.html', sha256, signal)).toEqual({ ok: false, code: 'PATH_DENIED' })
    expect(await service.deliver('issuer', root, artifactRef, '0'.repeat(64), signal)).toEqual({ ok: false, code: 'REVISION_MISMATCH' })
    await writeFile(path, html + 'tamper')
    expect(await service.deliver('issuer', root, artifactRef, sha256, signal)).toEqual({ ok: false, code: 'INPUT_CHANGED' })
    await writeFile(path + '.new', html)
    await rename(path + '.new', path)
    expect(await service.deliver('issuer', root, artifactRef, sha256, signal)).toEqual({ ok: false, code: 'INPUT_CHANGED' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
