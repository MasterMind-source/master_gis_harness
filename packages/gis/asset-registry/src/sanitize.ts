/** File admission for allowlisted assets, including fail-closed XML checking. */
import { execFile } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AssetRegistryError } from './errors.ts'

const xmlExtensions = new Set(['.svg', '.xml', '.qml', '.sld', '.qpt'])
const xmlHelper = fileURLToPath(new URL('../host/sanitize_xml.py', import.meta.url))
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** @returns The configured GIS host Python executable. */
export function hostPython(): string {
  return process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3'
}

function sanitizeXml(path: string, extension: string, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(hostPython(), ['-IB', xmlHelper, extension],
      { timeout: 10_000, maxBuffer: 4096, killSignal: 'SIGKILL' }, (error, stdout) => {
        if (!error) {
          resolve()
        } else if (error.code === 2 || error.code === 3) {
          reject(new AssetRegistryError(error.code === 2 ? 'FORBIDDEN_XML' : 'MALFORMED_XML', stdout.trim(), path))
        } else {
          reject(new AssetRegistryError('SANITIZER_UNAVAILABLE', 'The XML sanitizer could not finish.', path, { cause: error }))
        }
      })
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // Early refusal can close the pipe before Node finishes writing the input.
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin?.end(bytes)
  })
}

/**
 * Admit bytes without rewriting them. Unsafe or malformed XML is rejected.
 * @param path - Validated pack-relative filename.
 * @param bytes - Bounded file content.
 */
export async function sanitizeAsset(path: string, bytes: Buffer): Promise<void> {
  const extension = extname(path).toLowerCase()
  if (extension === '.png' || extension === '.webp') {
    const valid = extension === '.png'
      ? bytes.length >= 33 && bytes.subarray(0, 8).equals(pngSignature) && bytes.toString('ascii', 12, 16) === 'IHDR'
      : bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        && bytes.readUInt32LE(4) === bytes.length - 8
    if (!valid) throw new AssetRegistryError('INVALID_PACK', 'Image bytes do not match the declared format.', path)
    return
  }
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new AssetRegistryError(xmlExtensions.has(extension) ? 'MALFORMED_XML' : 'INVALID_PACK',
      'Asset text must be valid UTF-8.', path, { cause: error })
  }
  if (xmlExtensions.has(extension)) return sanitizeXml(path, extension, bytes)
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content) || content.startsWith('#!')) {
    throw new AssetRegistryError('INVALID_PACK', 'Text assets cannot contain binary control characters or a shebang.', path)
  }
  if (extension === '.json') {
    try {
      JSON.parse(content)
    } catch (error) {
      throw new AssetRegistryError('INVALID_PACK', 'Malformed JSON asset.', path, { cause: error })
    }
  }
  if ((extension === '.yaml' || extension === '.yml') && /(?:^|[\s[\]{},:?-])[!&*]|^\s*%/m.test(content)) {
    throw new AssetRegistryError('INVALID_PACK', 'YAML directives, explicit tags, anchors and aliases are forbidden.', path)
  }
}
