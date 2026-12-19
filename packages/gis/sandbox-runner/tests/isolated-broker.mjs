/** Give each Node test and its child processes a private ledger, including tests that kill the owner. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach } from 'node:test'

beforeEach(t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-broker-'))
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(() => {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
    rmSync(root, { recursive: true, force: true })
  })
})
