/** Detached Ed25519 signatures for the canonical archive digest index. */
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [action, directory, key] = process.argv.slice(2)
const index = join(directory, 'sha256.json')
const bytes = readFileSync(index)
const sums = JSON.parse(bytes)
const files = readdirSync(directory).filter(name => name.endsWith('.dspack')).sort()
if (!files.length || files.length !== Object.keys(sums).length || files.some(name =>
  createHash('sha256').update(readFileSync(join(directory, name))).digest('hex') !== sums[name.slice(0, -7)])) {
  throw new Error('Archive digest mismatch')
}
if (action === 'sign' || action === 'test-sign') {
  const privateKey = action === 'test-sign' ? generateKeyPairSync('ed25519').privateKey : readFileSync(key)
  const publicKey = createPublicKey(privateKey)
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key')
  writeFileSync(index + '.sig', sign(null, bytes, privateKey), { flag: 'wx' })
  if (action === 'test-sign') writeFileSync(index + '.test.pub', publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' })
} else if (action === 'verify') {
  const publicKey = createPublicKey(readFileSync(key))
  if (publicKey.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, publicKey, readFileSync(index + '.sig'))) {
    throw new Error('Invalid pack signature')
  }
  console.log('Ed25519 verified', files.length, 'archives', createHash('sha256').update(bytes).digest('hex'))
} else throw new Error('Expected sign, test-sign or verify')
