/** Repository-discovered package contract; subprocesses exercise the packed native Host. */
import { expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { name, inject, Config } from '../src/index.ts'

it('exposes the native Plugin contract without a replacement Session owner', () => {
  expect(name).toBe('gis-project-session')
  expect(inject).toContain('sessionPersistence')
  expect(inject).toContain('workspaceRegistry')
  expect(Config).toBeDefined()
})

it('packs and exercises native persistence and restart without history replay', async () => {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()
  const host = process.env.GIS_PROJECT_HOST ?? resolve(common, '..')
  const output = await mkdtemp(join(tmpdir(), 'gis-project-contract-'))
  try {
    const script = fileURLToPath(new URL('../scripts/verify.py', import.meta.url))
    execFileSync(process.env.GIS_PROJECT_PYTHON ?? '/usr/bin/python3', [script, '--host', host, '--output', output], {
      cwd: root, timeout: 240000, env: process.env, stdio: 'pipe',
    })
  } finally { await rm(output, { recursive: true, force: true }) }
}, 250000)
