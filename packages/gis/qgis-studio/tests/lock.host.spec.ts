/** Stop a real lock owner at filesystem operations, without running teardown or changing the recovery record. */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DraftStore } from '../src/draft.ts'
import { ProjectLock } from '../src/lock.ts'

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

async function fixture() {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'studio-lock-'))
  onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }))
  const binding = { workspaceRoot, projectPath: 'map.qgs', python: '/usr/bin/python3', initialRevision: 7, timeoutMs: 15000 }
  const path = join(workspaceRoot, binding.projectPath)
  await writeFile(path, 'original')
  return { binding, path, anchor: path + '.studio.lock', state: path + '.studio.state' }
}

const owner = `
  import fs from 'node:fs'
  import { open, writeFile } from 'node:fs/promises'
  import { syncBuiltinESMExports } from 'node:module'
  import { ProjectLock } from './src/lock.ts'
  import { DraftStore } from './src/draft.ts'
  const [stage, input, base, next] = process.argv.slice(1)
  const binding = JSON.parse(input)
  const lock = await ProjectLock.claim('owner', binding)
  const { projectId, canonicalPath, leaseGeneration } = lock.info
  const drafts = new DraftStore(binding.workspaceRoot, binding.projectPath, projectId, () => lock.check())
  await drafts.write({ archive: 'YWJj', relativePaths: true, styles: [], templates: [] },
    { projectDigest: base, revision: 8, lease: leaseGeneration }, 1)
  const path = await lock.prepareModeBSave(base)
  await writeFile(path, 'published')
  const stop = () => process.kill(process.pid, 'SIGKILL')
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (stage === 'before publication' && to === canonicalPath) stop()
    rename(from, to)
    if (stage === 'after publication' && to === canonicalPath) stop()
  }
  syncBuiltinESMExports()
  await lock.publish(next, true, () => lock.check())
  await drafts.clear()
  const handle = await open(canonicalPath)
  const proto = Object.getPrototypeOf(handle)
  await handle.close()
  const write = proto.writeFile
  proto.writeFile = async function (bytes) {
    await write.call(this, stage === 'partial write' ? bytes.subarray(0, 32) : bytes)
    if (stage === 'partial write') stop()
  }
  fs.renameSync = (from, to) => {
    if (stage === 'before state rename') stop()
    rename(from, to)
    if (stage === 'after state rename') stop()
  }
  syncBuiltinESMExports()
  await lock.finish()
`

it.each(['before publication', 'after publication', 'partial write', 'before state rename', 'after state rename'])(
  'reconciles Mode B after process loss at %s', async (stage) => {
    const { binding, path, anchor, state } = await fixture()
    const child = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', owner,
      stage, JSON.stringify(binding), digest('original'), digest('published')], {
      cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15000,
      env: { PATH: '/usr/bin:/bin', TSX_DISABLE_CACHE: '1' },
    })
    expect(child.signal, child.stderr).toBe('SIGKILL')
    expect(await readFile(anchor, 'utf8')).toBe('')
    const inode = (await stat(anchor)).ino
    const prior = await stat(state)
    expect(prior.mode & 0o777).toBe(0o600)
    const finished = stage === 'after state rename'
    const intent = { state: 'committing', baseSha256: digest('original'), newSha256: digest('published'), modeBSave: true }
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject(finished ? { state: 'mode_b', baseSha256: null } : intent)
    const temps = (await readdir(binding.workspaceRoot)).filter(name => name.endsWith('.tmp'))
    expect(temps).toHaveLength(stage === 'partial write' || stage === 'before state rename' ? 1 : 0)
    if (temps[0]) {
      const pending = await readFile(join(binding.workspaceRoot, temps[0]), 'utf8')
      expect(pending.length).toBeLessThan(prior.size)
      if (stage === 'partial write') expect(pending).toHaveLength(32)
      else expect(JSON.parse(pending)).toMatchObject({ state: 'mode_b' })
    }

    const lock = await ProjectLock.claim('next', binding)
    try {
      expect(lock.info).toMatchObject({ state: 'mode_b', leaseGeneration: 2 })
      expect((await stat(anchor)).ino).toBe(inode)
      expect((await stat(state)).ino).not.toBe(prior.ino)
      expect((await readdir(binding.workspaceRoot)).filter(name => name.startsWith('.studio-'))).toEqual([])
      const drafts = new DraftStore(binding.workspaceRoot, binding.projectPath, lock.info.projectId, () => { lock.check() })
      if (stage === 'before publication') {
        expect(await readFile(path, 'utf8')).toBe('original')
        expect(await drafts.read()).toMatchObject({ projectDigest: digest('original'), revision: 8 })
      } else {
        expect(await readFile(path, 'utf8')).toBe('published')
        expect(await drafts.read()).toBeUndefined()
      }
    } finally { await lock.close() }
  }, 20000)

it('retains drafts when the record is damaged and never follows links during orphan cleanup', async () => {
  const { binding, path, anchor, state } = await fixture()
  const lock = await ProjectLock.claim('owner', binding)
  const { projectId, leaseGeneration } = lock.info
  const drafts = new DraftStore(binding.workspaceRoot, binding.projectPath, projectId, () => { lock.check() })
  await drafts.write({ archive: 'YWJj', relativePaths: true, styles: [], templates: [] },
    { projectDigest: digest('original'), revision: 8, lease: leaseGeneration }, 1)
  await lock.close()
  await writeFile(anchor, 'truncated legacy record')
  await writeFile(state, '{"state":')
  const link = join(binding.workspaceRoot, '.studio-' + projectId + '-' + randomUUID() + '.tmp')
  await symlink(path, link)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const next = await ProjectLock.claim('next', binding)
  try {
    expect(warn).toHaveBeenCalledOnce()
    expect(next.info.leaseGeneration).toBeGreaterThan(leaseGeneration)
    expect(await readFile(link, 'utf8')).toBe('original')
    const retained = new DraftStore(binding.workspaceRoot, binding.projectPath, projectId, () => { next.check() })
    expect(await retained.read()).toMatchObject({ revision: 8, lease: leaseGeneration })
  } finally { await next.close() }
  await rm(state)
  await symlink(path, state)
  await expect(ProjectLock.claim('other', binding)).rejects.toMatchObject({ code: 'LOCK_LOST' })
  expect(await readFile(path, 'utf8')).toBe('original')
})

it.each([false, true])('refuses replacement when revoked inside verifyBase (modeB=%s)', async (modeB) => {
  const { binding, path, state } = await fixture()
  const lock = await ProjectLock.claim('owner', binding)
  try {
    const original = await stat(path)
    if (!modeB) await lock.begin(digest('original'))
    const target = modeB ? await lock.prepareModeBSave(digest('original')) : lock.privateCopyPath
    await writeFile(target, 'candidate')
    if (!modeB) await lock.stage()
    let stopped = false
    const verify = lock.verifyBase.bind(lock)
    vi.spyOn(lock, 'verifyBase').mockImplementationOnce(async () => {
      const base = await verify()
      expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ state: 'committing', newSha256: digest('candidate') })
      stopped = true
      return base
    })
    const guard = vi.fn(() => {
      if (stopped) throw new Error('revoked')
    })
    await expect(lock.publish(digest('candidate'), modeB, guard)).rejects.toThrow('revoked')
    expect(guard).toHaveBeenCalledOnce()
    expect((await stat(path)).ino).toBe(original.ino)
    expect(await readFile(path, 'utf8')).toBe('original')
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ state: modeB ? 'handing_over' : 'mode_a', newSha256: null })
  } finally { await lock.close() }
})
