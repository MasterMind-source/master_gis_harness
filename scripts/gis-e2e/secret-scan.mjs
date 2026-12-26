/** Match literal secrets in raw file bytes, including across stream chunks. */
import { createReadStream } from 'node:fs'

/**
 * Prepare byte patterns once for a set of files. I/O errors propagate to the caller.
 * @param {Iterable<string | Buffer>} secrets - UTF-8 strings or raw bytes. Empty patterns are ignored.
 * @returns {(path: string) => Promise<boolean>} Whether a file contains any of the supplied patterns.
 */
export function createSecretScanner(secrets) {
  const patterns = [...secrets].filter(value => value?.length).map(value => Buffer.from(value))
  const overlap = patterns.reduce((length, pattern) => Math.max(length, pattern.length - 1), 0)
  return async function containsSecret(path) {
    if (!patterns.length) return false
    let tail = Buffer.alloc(0)
    for await (const chunk of createReadStream(path)) {
      const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk
      if (patterns.some(pattern => bytes.includes(pattern))) return true
      tail = bytes.subarray(Math.max(0, bytes.length - overlap))
    }
    return false
  }
}
