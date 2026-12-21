/** Ed25519 publisher key shared with both extension verification runtimes. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Canonical base64 SPKI from the independently installed build. */
export const publisher = readFileSync(new URL('../../sandbox-runner/hardware/release-spki.txt', import.meta.url), 'ascii').trim()
/** SHA-256 of the DER-encoded SPKI. */
export const fingerprint = createHash('sha256').update(Buffer.from(publisher, 'base64')).digest('hex')
