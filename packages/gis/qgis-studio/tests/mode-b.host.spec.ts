/** Real offscreen QGIS project, including recovery from an OS-level process loss. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { handoverTool } from '../src/tool.ts'
import { QgisStudio } from '../src/index.ts'

const view = { width: 256, height: 256, extent: [9, 19, 11, 21] as [number, number, number, number] }
const pixel = { x: 128, y: 128 }
const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'

async function fixture() {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'studio-test-'))
  const studio = new QgisStudio()
  onTestFinished(async () => {
    await studio.dispose()
    await rm(workspaceRoot, { recursive: true, force: true })
  })
  execFileSync(python, ['-I', '-B', join(import.meta.dirname, 'project.py')], {
    cwd: workspaceRoot, env: { PATH: '/usr/bin:/bin', HOME: workspaceRoot, TMPDIR: workspaceRoot,
      QT_QPA_PLATFORM: 'offscreen', XDG_CONFIG_HOME: workspaceRoot, XDG_CACHE_HOME: workspaceRoot,
      XDG_DATA_HOME: workspaceRoot, XDG_RUNTIME_DIR: workspaceRoot, QGIS_CUSTOM_CONFIG_PATH: join(workspaceRoot, 'profile') },
  })
  const binding = { python, workspaceRoot, projectPath: 'map.qgz', timeoutMs: 15000, initialRevision: 7 }
  const worker = await studio.open('owner', binding)
  return { studio, worker, binding }
}

it('isolates one persistent Qt process, drops obsolete renders and checks features against live data', async () => {
  const { studio, worker, binding } = await fixture()
  const pid = worker.pid
  if (!pid) throw new Error('Worker has no PID')
  const cwd = await readlink('/proc/' + String(pid) + '/cwd')
  const env = (await readFile('/proc/' + String(pid) + '/environ', 'utf8')).split('\0')
  expect(env).toContain('QT_QPA_PLATFORM=offscreen')
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'QGIS_CUSTOM_CONFIG_PATH']) {
    expect(env.some(value => value.startsWith(key + '=' + cwd))).toBe(true)
  }
  const layer = (await worker.inspect()).layers[0]
  expect(layer?.dataDigest).toMatch(/^[0-9a-f]{64}$/u)
  const first = await worker.render(view)
  expect(first.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  const inflight = worker.render({ ...view, extent: [0, 0, 2, 2] })
  await Promise.resolve()
  const queued = worker.render(view)
  const latest = worker.render(view)
  await Promise.all([inflight, queued].map(render => expect(render).rejects.toMatchObject({ code: 'STALE' })))
  const frame = await latest
  expect(frame.requestSeq).toBeGreaterThan(first.requestSeq)
  expect(worker.pid).toBe(pid)
  await expect(worker.pick(first, pixel)).rejects.toMatchObject({ code: 'STALE' })
  expect(await worker.pick(frame, { x: 0, y: 0 })).toBeNull()
  const selection = await worker.pick(frame, pixel)
  expect(selection).toEqual({ revision: 7, layerId: layer?.layerId, dataDigest: layer?.dataDigest, fid: 42 })
  expect(await worker.verifySelection(selection)).toMatchObject({ path: 'map.qgz' })
  await expect(worker.verifySelection({ ...selection, fid: 99 })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(worker.verifySelection({ ...selection, dataDigest: '0'.repeat(64) })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const path = join(binding.workspaceRoot, 'points.geojson')
  await writeFile(path, (await readFile(path, 'utf8')).replace('here', 'away'))
  await expect(worker.verifySelection(selection)).rejects.toMatchObject({ code: 'DATA_CHANGED' })
  expect((await worker.inspect()).layers[0]?.dataDigest).not.toBe(layer?.dataDigest)
  await studio.close('owner')
  await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('recovers saved visibility after a crash and rejects pre-crash frames and revisions', async () => {
  const { worker } = await fixture()
  const layer = (await worker.inspect()).layers[0]
  if (!layer || !worker.pid) throw new Error('Missing layer or process')
  const frame = await worker.render(view)
  const edit = { action: 'visibility' as const, layerId: layer.layerId, visible: false }
  const edited = await worker.sync(7, edit)
  expect(edited.project.revision).toBe(8)
  expect(edited.layers[0]?.visible).toBe(false)
  const hidden = await worker.render(view)
  expect(hidden.png.equals(frame.png)).toBe(false)
  const pid = worker.pid
  process.kill(pid, 'SIGKILL')
  await vi.waitFor(() => {
    expect(worker.projectRevision).toBe(9)
    expect(worker.pid).toBeDefined()
    expect(worker.pid).not.toBe(pid)
  }, { timeout: 10000 })
  const after = await worker.inspect()
  expect(after.layers).toEqual([layer])
  expect(after.project).toMatchObject({ revision: 9, dirty: false })
  expect(worker.pid).not.toBe(pid)
  await expect(worker.sync(8, edit)).rejects.toMatchObject({ code: 'STALE' })
  await expect(worker.pick(hidden, pixel)).rejects.toMatchObject({ code: 'STALE' })
  const next = await worker.render(view)
  expect(next.requestSeq).toBeGreaterThan(hidden.requestSeq)
  expect(next.png.equals(frame.png)).toBe(true)
  await expect(worker.render(view, 8)).rejects.toMatchObject({ code: 'STALE' })
  expect(await worker.pick(next, pixel)).toMatchObject({ revision: 9, fid: 42 })
}, 30000)

it('exchanges QML, SLD and QPT and synchronizes a map frame in memory', async () => {
  const { studio, worker, binding } = await fixture()
  const before = await worker.inspect()
  const layerId = before.layers[0]?.layerId
  const layout = before.layouts[0]
  if (!layerId || !layout) throw new Error('Missing layout or layer')
  expect(layout.pages[0]?.widthMm).toBeGreaterThan(0)
  expect(layout.frames[0]).toMatchObject({ frameId: 'main', extent: view.extent, layerIds: [layerId] })
  const assets = {
    qml: (await worker.exportDocument({ format: 'qml', layerId })).value,
    sld: (await worker.exportDocument({ format: 'sld', layerId })).value,
    qpt: (await worker.exportDocument({ format: 'qpt', layoutId: layout.layoutId })).value,
  }
  await studio.close('owner')
  const current = await studio.open('owner', { ...binding, assets })
  expect(current.projectRevision).toBeGreaterThan(before.project.revision)
  await expect(current.sync(current.projectRevision, { action: 'style', layerId, assetId: 'missing' }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  for (const assetId of ['qml', 'sld']) {
    await current.sync(current.projectRevision, { action: 'style', layerId, assetId })
  }
  const copy = await current.importDocument(current.projectRevision, { name: 'Inset' }, assets.qpt)
  const inset = copy.layouts.find(row => row.name === 'Inset')
  if (!inset) throw new Error('Missing copied layout')
  const result = await current.sync(current.projectRevision, {
    action: 'frame', layoutId: inset.layoutId, frameId: 'main', layerIds: [layerId], extent: [8, 18, 12, 22],
  })
  expect(result.layouts.find(row => row.name === 'Inset')?.frames[0]?.extent).toEqual([8, 18, 12, 22])
  expect(result.project.sha256).toBe(before.project.sha256)
  expect(result.layers[0]?.dataDigest).toBe(before.layers[0]?.dataDigest)
}, 30000)

it('refuses a different workspace or concurrent open and closes the process before releasing the Session', async () => {
  const { studio, worker, binding } = await fixture()
  expect(() => studio.current('other', binding.workspaceRoot)).toThrow()
  expect(() => studio.current('owner', tmpdir())).toThrow()
  await expect(studio.open('owner', binding)).rejects.toMatchObject({ code: 'BUSY' })
  const pending = worker.render(view)
  const closing = studio.close('owner')
  await expect(pending).rejects.toMatchObject({ code: 'CLOSED' })
  await closing
  await expect(worker.inspect()).rejects.toMatchObject({ code: 'CLOSED' })
  expect(worker.pid).toBeUndefined()
}, 30000)

function editArchive(path: string, change: 'rename' | 'malformed' | 'entity') {
  execFileSync(python, ['-I', '-B', '-c', `
import sys, zipfile
path, change = sys.argv[1:]
with zipfile.ZipFile(path) as archive:
    files = {name: archive.read(name) for name in archive.namelist()}
with zipfile.ZipFile(path, "w") as archive:
    for name, data in files.items():
        if name.endswith(".qgs"):
            if change == "rename":
                data = data.replace(b"Sheet 1", b"Updated sheet")
            elif change == "entity":
                data = b'<!DOCTYPE qgis [<!ENTITY x "sample">]><qgis version="3.44"><projectlayers/></qgis>'
            else:
                data = b'<qgis version="3.44"><projectlayers/>'
        archive.writestr(name, data)
`, path, change])
}

it('keeps the same exclusive descriptor through desktop editing, publication and Qt restart', async () => {
  const { studio, worker, binding } = await fixture()
  const other = new QgisStudio()
  onTestFinished(() => other.dispose())
  const canonical = join(binding.workspaceRoot, binding.projectPath)
  const lock = canonical + '.studio.lock'
  const inode = (await stat(lock)).ino
  const pid = worker.pid
  const modes: string[] = []
  const unsubscribe = studio.onLeaseChange((lease) => { modes.push(lease.mode) })
  const conflict = async () => {
    await expect(other.open('secondary', binding)).rejects.toMatchObject({ code: 'LOCK_CONFLICT' })
    expect((await stat(lock)).ino).toBe(inode)
  }
  await conflict()
  const before = studio.lease('owner')
  const layer = (await worker.inspect()).layers[0]
  if (!layer) throw new Error('Missing layer')
  const edit = { action: 'visibility' as const, layerId: layer.layerId, visible: false }
  const beginning = studio.beginModeAHandover('owner')
  await expect(worker.sync(7, edit)).rejects.toMatchObject({ code: 'MODE_CONFLICT' })
  const lease = await beginning
  const path = lease.privateCopyPath
  if (!path) throw new Error('No desktop copy')
  expect(lease).toMatchObject({ mode: 'mode_a', sessionId: 'owner', projectId: before.projectId, projectRevision: 7 })
  expect(lease.leaseGeneration).toBeGreaterThan(before.leaseGeneration)
  expect(lease.baseSha256).toBe(createHash('sha256').update(await readFile(canonical)).digest('hex'))
  expect(await readFile(path)).toEqual(await readFile(canonical))
  const privateStat = await stat(path)
  expect(privateStat.ino).not.toBe((await stat(canonical)).ino)
  expect(privateStat.nlink).toBe(1)
  expect(privateStat.mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ sessionId: 'owner', ownerPid: process.pid,
    state: 'mode_a', canonicalPath: canonical, leaseGeneration: lease.leaseGeneration })
  await conflict()
  await expect(worker.sync(7, edit)).rejects.toMatchObject({ code: 'MODE_CONFLICT' })
  await expect(worker.importDocument(7, { name: 'Blocked' }, { format: 'qpt', document: '<Layout/>' }))
    .rejects.toMatchObject({ code: 'MODE_CONFLICT' })
  await expect(studio.commitModeAHandover(before)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  await expect(studio.abortModeAHandover({ ...lease, projectId: 'other' })).rejects.toMatchObject({ code: 'STALE_LEASE' })
  editArchive(path, 'rename')
  const digest = createHash('sha256').update(await readFile(path)).digest('hex')
  const committing = studio.commitModeAHandover(lease)
  await expect(studio.abortModeAHandover(lease)).rejects.toMatchObject({ code: 'BUSY' })
  await conflict()
  expect(await committing).toMatchObject({ mode: 'mode_b', projectRevision: 8, newSha256: digest })
  expect(worker.pid).not.toBe(pid)
  const after = await worker.inspect()
  expect(after.project).toMatchObject({ revision: 8, sha256: digest, dirty: false })
  expect(after.layouts[0]?.name).toBe('Updated sheet')
  expect(after.layers[0]).toEqual(layer)
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  await conflict()
  await studio.close('owner')
  expect(modes).toEqual(['handing_over', 'mode_a', 'committing', 'mode_b', 'closed'])
  unsubscribe()
  await other.open('secondary', binding)
  expect(other.lease('secondary').leaseGeneration).toBeGreaterThan(lease.leaseGeneration)
  expect((await readdir(binding.workspaceRoot)).filter(name => name.startsWith('.studio-'))).toEqual([])
}, 30000)

it('drains queued edits and refuses to hand over a dirty preview without losing the edit', async () => {
  const { worker, studio } = await fixture()
  const layer = (await worker.inspect()).layers[0]
  if (!layer) throw new Error('Missing layer')
  const pending = worker.sync(7, { action: 'visibility', layerId: layer.layerId, visible: false })
  const begin = studio.beginModeAHandover('owner')
  await pending
  await expect(begin).rejects.toMatchObject({ code: 'DIRTY_PROJECT' })
  expect(studio.lease('owner').mode).toBe('mode_b')
  expect((await worker.inspect()).layers[0]?.visible).toBe(false)
}, 30000)

it('preserves an external write on CAS conflict and blocks Mode B after a failed integrity check', async () => {
  const { worker, studio, binding } = await fixture()
  const lease = await studio.beginModeAHandover('owner')
  const canonical = join(binding.workspaceRoot, binding.projectPath)
  const external = Buffer.from('external write')
  await writeFile(canonical, external)
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
  await expect(studio.abortModeAHandover(lease)).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
  expect(await readFile(canonical)).toEqual(external)
  expect(studio.lease('owner').mode).toBe('failed')
  await expect(worker.inspect()).rejects.toMatchObject({ code: 'MODE_CONFLICT' })
  if (lease.privateCopyPath) await expect(stat(lease.privateCopyPath)).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('rejects truncated ZIPs, malformed XML, entities and linked copies before replacing the project', async () => {
  const { worker, studio, binding } = await fixture()
  const canonical = join(binding.workspaceRoot, binding.projectPath)
  const original = await readFile(canonical)
  const lease = await studio.beginModeAHandover('owner')
  const path = lease.privateCopyPath
  if (!path) throw new Error('No desktop copy')
  for (const change of ['truncated', 'malformed', 'entity', 'linked'] as const) {
    if (change === 'linked') {
      await rm(path)
      await link(canonical, path)
    } else if (change === 'truncated') await writeFile(path, original.subarray(0, 32))
    else {
      await writeFile(path, original)
      editArchive(path, change)
    }
    await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
    expect(await readFile(canonical)).toEqual(original)
  }
  await rm(path)
  expect(await studio.abortModeAHandover(lease)).toMatchObject({ mode: 'mode_b', privateCopyPath: null })
  expect((await worker.inspect()).project.sha256).toBe(lease.baseSha256)
  const next = await studio.beginModeAHandover('owner')
  if (!next.privateCopyPath) throw new Error('No second desktop copy')
  await expect(studio.abortModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  await writeFile(next.privateCopyPath, 'unsaved')
  await studio.abortModeAHandover(next)
  await expect(stat(next.privateCopyPath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(canonical)).toEqual(original)
}, 30000)

it('recovers an abandoned flock and reconciles interrupted publication only against a recorded digest', async () => {
  const { studio, binding } = await fixture()
  const canonical = join(binding.workspaceRoot, binding.projectPath)
  const lock = canonical + '.studio.lock'
  const initial = studio.lease('owner')
  await studio.close('owner')
  const original = await readFile(canonical)
  execFileSync(python, ['-I', '-B', '-c', `
import fcntl, hashlib, json, os, sys
with open(sys.argv[1], "r+") as file:
    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    data = json.load(file)
    data.update(ownerPid=os.getpid(), state="committing", newSha256="0"*64,
                baseSha256=hashlib.sha256(open(sys.argv[2],"rb").read()).hexdigest())
    file.seek(0)
    json.dump(data, file)
    file.truncate()
    file.flush()
    os._exit(0)
`, lock, canonical])
  await writeFile(canonical, 'unrecognized')
  await expect(studio.open('next', binding)).rejects.toMatchObject({ code: 'WRITE_UNKNOWN' })
  await writeFile(canonical, original)
  await studio.open('next', binding)
  expect(studio.lease('next').leaseGeneration).toBeGreaterThan(initial.leaseGeneration)
  const lease = await studio.beginModeAHandover('next')
  if (!lease.privateCopyPath) throw new Error('No desktop copy')
  await studio.close('next')
  await expect(stat(lease.privateCopyPath)).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('refuses publication after the lock inode is replaced and leaves the replacement untouched', async () => {
  const { studio, binding } = await fixture()
  const lease = await studio.beginModeAHandover('owner')
  const path = join(binding.workspaceRoot, binding.projectPath)
  const lock = path + '.studio.lock'
  const original = await readFile(path)
  await rm(lock)
  await writeFile(lock, 'replacement')
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'LOCK_LOST' })
  await expect(studio.close('owner')).rejects.toMatchObject({ code: 'LOCK_LOST' })
  expect(await readFile(path)).toEqual(original)
  expect(await readFile(lock, 'utf8')).toBe('replacement')
}, 30000)

it('holds the Host lock when Qt dies during Mode A and reloads cleanly on abort', async () => {
  const { studio, binding, worker } = await fixture()
  const lease = await studio.beginModeAHandover('owner')
  const pid = worker.pid
  if (!pid) throw new Error('Missing worker')
  process.kill(pid, 'SIGKILL')
  await vi.waitFor(() => { expect(worker.pid).toBeUndefined() })
  await expect(studio.open('other', binding)).rejects.toMatchObject({ code: 'LOCK_CONFLICT' })
  expect(studio.lease('owner').mode).toBe('mode_a')
  await studio.abortModeAHandover(lease)
  expect((await worker.inspect()).project.sha256).toBe(lease.baseSha256)
  expect(worker.pid).not.toBe(pid)
}, 30000)

it('binds model handover actions to the current workspace and keeps private paths out of tool results', async () => {
  const { studio, binding } = await fixture()
  const tool = handoverTool(studio)
  const execute = (args: object, cwd = binding.workspaceRoot) => tool.execute(args, {
    agent: { session: { id: 'owner', header: { cwd } } }, signal: new AbortController().signal,
  } as ToolRunContext)
  await expect(execute({ action: 'begin' }, tmpdir())).rejects.toThrow()
  expect(await execute({ action: 'status' })).toMatchObject({ mode: 'mode_b' })
  const result = await execute({ action: 'begin' })
  const { projectId, leaseGeneration, baseSha256 } = studio.lease('owner')
  expect(result).toEqual({ mode: 'mode_a', projectId, leaseGeneration, baseSha256, projectRevision: 7 })
  await expect(execute({ action: 'commit' })).rejects.toThrow()
  await expect(execute({ action: 'abort', projectId, leaseGeneration: leaseGeneration - 1 })).rejects.toThrow()
  expect(await execute({ action: 'abort', projectId, leaseGeneration })).toEqual({
    mode: 'mode_b', projectId, leaseGeneration, projectRevision: 8,
  })
}, 30000)
