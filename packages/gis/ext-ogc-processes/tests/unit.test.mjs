import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validBbox } from '../lib/types/contract.js'
import { validatedPort } from '../lib/types/transport.js'

test('only literal loopback TLS origins with a valid port are admitted', () => {
  assert.equal(validatedPort('https://127.0.0.1:443'), 443)
  for (const origin of ['http://127.0.0.1:443', 'https://localhost:443', 'https://127.0.0.1:65536', 'https://127.0.0.1:443/']) {
    assert.throws(() => validatedPort(origin), /ENDPOINT_NOT_APPROVED/)
  }
})

test('extents use ordered finite CRS84 edges', () => {
  assert(validBbox([-180, -90, 180, 90]))
  for (const box of [[0, 0, 0, 1], [1, 0, -1, 1], [0, 0, 1, Infinity], [0, 0, 1, 91], [0, 0, 1, 1, 2]]) {
    assert(!validBbox(box))
  }
})
