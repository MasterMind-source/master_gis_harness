/** Real offscreen QGIS project, including recovery from an OS-level process loss. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolsService, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { apply as applyLayoutBridge, inject as bridgeInject } from '../src/layout-bridge.ts'
import { handoverTool } from '../src/tool.ts'
import { AssetRegistry } from '../../asset-registry/src/registry.ts'
import { QgisStudio, resolveQgisAssets, StudioError } from '../src/index.ts'

const view = { width: 256, height: 256, extent: [9, 19, 11, 21] as [number, number, number, number] }
const pixel = { x: 128, y: 128 }
const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'

async function fixture(withRegistry = false, interactive = false, noLayout = false) {
  const instance = await mkdtemp(join(tmpdir(), 'studio-test-'))
  const workspaceRoot = join(instance, 'workspace')
  await mkdir(workspaceRoot)
  const studio = new QgisStudio({ trustedRoots: [workspaceRoot] })
  const registryRoot = withRegistry ? join(instance, 'assets') : undefined
  if (registryRoot) await mkdir(registryRoot)
  async function unseal(path: string) {
    await chmod(path, 0o700)
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await unseal(join(path, entry.name))
    }
  }
  onTestFinished(async () => {
    await studio.dispose()
    if (registryRoot) await unseal(registryRoot)
    await rm(instance, { recursive: true, force: true })
  })
  const fixtureArgs = interactive ? ['--interactive'] : noLayout ? ['--no-layout'] : []
  execFileSync(python, ['-I', '-B', join(import.meta.dirname, 'project.py'), ...fixtureArgs], {
    cwd: workspaceRoot, env: { PATH: '/usr/bin:/bin', HOME: workspaceRoot, TMPDIR: workspaceRoot,
      QT_QPA_PLATFORM: 'offscreen', XDG_CONFIG_HOME: workspaceRoot, XDG_CACHE_HOME: workspaceRoot,
      XDG_DATA_HOME: workspaceRoot, XDG_RUNTIME_DIR: workspaceRoot, QGIS_CUSTOM_CONFIG_PATH: join(workspaceRoot, 'profile') },
  })
  const binding = { python, workspaceRoot, registryRoot, projectPath: 'map.qgz', timeoutMs: 15000, initialRevision: 7 }
  const worker = await studio.open('owner', binding)
  return { studio, worker, binding }
}

it('limits project inspection and desktop probe guidance to tasks that require them', async () => {
  const workspaceRoot = await realpath(tmpdir())
  const studio = new QgisStudio({ trustedRoots: [workspaceRoot] })
  onTestFinished(() => studio.dispose())
  const ctx = new Context()
  ctx.provide('gisQgisStudio', studio)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  const bridge = ctx.plugin({ apply: applyLayoutBridge, inject: bridgeInject })
  onTestFinished(() => bridge.dispose())
  await bridge
  const inspect = ctx.tools.get('gis.qgis.inspect')
  if (!inspect) throw new Error('Layout bridge did not register project inspection')
  const handover = handoverTool(studio)
  expect(inspect.description).toContain('project open in this Session')
  expect(inspect.description).toContain('standalone data files with file or format-specific tools')
  expect(handover.description).toContain('Use only when the task requires an existing .qgz or .qgs project')
  expect(handover.description).toContain('Use list_projects only when the task requires a project and its path is unknown')
  expect(handover.description).toContain('Use mode_a_probe only when the task requests desktop editing')

  const execution = {
    agent: { session: { id: 'owner', header: { cwd: workspaceRoot } } }, signal: new AbortController().signal,
  } as ToolRunContext
  await expect(inspect.execute({}, execution)).rejects.toSatisfy((error: unknown) =>
    error instanceof StudioError && error.code === 'CLOSED' && error.message.includes('only if the task requires that project'))
  const guidance: unknown = expect.stringContaining('Use file or format-specific tools for standalone data files.')
  expect(await handover.execute({ action: 'status' }, execution)).toMatchObject({
    mode: 'closed', code: 'NO_QGIS_PROJECT', guidance,
  })
})

it('renders the saved canvas view for a project without a print layout', async () => {
  const { worker } = await fixture(false, false, true)
  const state = await worker.inspect()
  expect(state.layouts).toEqual([])
  const frame = await worker.renderDefault(state.project.revision)
  expect(frame.extent).toEqual([7, 18, 13, 22])
  expect(frame.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(frame.projectRevision).toBe(state.project.revision)
})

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
  expect(await readFile(lock, 'utf8')).toBe('')
  const record = JSON.parse(await readFile(canonical + '.studio.state', 'utf8')) as Record<string, unknown>
  expect(record).toMatchObject({ sessionId: 'owner', ownerPid: process.pid,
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
    with open(sys.argv[2] + ".studio.state") as state:
        data = json.load(state)
    os.unlink(sys.argv[2] + ".studio.state")
    data.update(ownerPid=os.getpid(), state="committing", newSha256="0"*64,
                baseSha256=hashlib.sha256(open(sys.argv[2],"rb").read()).hexdigest())
    file.seek(0)
    json.dump(data, file)
    file.write("\\nlegacy tail")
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
  expect(tool.description).toContain('Use only when the task requires an existing .qgz or .qgs project.')
  expect(tool.description).toContain('Inspect standalone data with file or format-specific tools.')
  expect(tool.description).toContain('Use mode_a_probe only when the task requests desktop editing')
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

it('binds live QML and QPT snapshots through the layout bridge and honors historical pins', async () => {
  const { studio, worker, binding } = await fixture(true)
  const root = binding.registryRoot!
  const registry = new AssetRegistry(root)
  const ctx = new Context()
  ctx.provide('gisQgisStudio', studio)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  const bridge = ctx.plugin({ apply: applyLayoutBridge, inject: bridgeInject })
  onTestFinished(() => bridge.dispose())
  await bridge
  const execute = async (edit: object) => {
    const tool = ctx.tools.get('gis.qgis.sync')
    if (!tool) throw new Error('Layout bridge did not register synchronization')
    return tool.execute({ revision: worker.projectRevision, edit }, {
      agent: { session: { id: 'owner', header: { cwd: binding.workspaceRoot } } }, signal: new AbortController().signal,
    } as ToolRunContext)
  }
  const source = join(binding.workspaceRoot, 'import')
  await mkdir(source)
  const before = await worker.inspect()
  const layerId = before.layers[0]!.layerId
  const layoutId = before.layouts[0]!.layoutId
  const qml = (await worker.exportDocument({ format: 'qml', layerId })).value.document
  const renderer = qml.match(/<renderer-v2[\s\S]*?<\/renderer-v2>/u)?.[0]
  if (!renderer) throw new Error('Exported QML has no renderer')
  const qpt = (await worker.exportDocument({ format: 'qpt', layoutId })).value.document.replace(/<!DOCTYPE[^>]*>/u, '')
  const install = async (version: string) => {
    const color = version === '1' ? '210,10,20,255' : '10,20,210,255'
    const styled = renderer.replace(/"(?:[0-9]{1,3},){3}255(?:,[^"]*)?"/gu, `"${color}"`)
    await writeFile(join(source, 'points.qml'), `<qgis><!-- ${version} -->${styled}</qgis>`)
    await writeFile(join(source, 'print.QPT'), qpt.replace('<Layout ', `<!-- ${version} --><Layout `))
    await registry.installPack({ packId: 'maps', version, kind: 'template', sourceDirectory: source,
      files: ['points.qml', 'print.QPT'] })
    return registry.activatePack('maps', version)
  }
  const initial = await install('1')
  const pid = worker.pid
  expect(await execute({ action: 'style', layerId, asset_id: 'maps:points' })).toMatchObject({
    layers: [{ style_asset: { asset_id: 'maps:points', snapshot_digest: initial.assetSnapshotDigest } }],
  })
  const firstFrame = await worker.render(view)
  const next = await install('2')
  expect(await execute({ action: 'style', layerId, assetId: 'points' })).toMatchObject({
    layers: [{ style_asset: { snapshot_digest: next.assetSnapshotDigest } }],
  })
  expect((await worker.render(view)).png.equals(firstFrame.png)).toBe(false)
  const template = await worker.sync(worker.projectRevision, { action: 'template', name: 'Hot', assetId: 'print' })
  const hot = template.layouts.find(row => row.name === 'Hot')!
  expect(hot.template_asset).toMatchObject({ asset_id: 'print', snapshot_digest: next.assetSnapshotDigest })
  expect(await execute({ action: 'render', layoutId: hot.layoutId })).toMatchObject({ template_asset: hot.template_asset })
  expect((await worker.renderLayout(hot.layoutId, worker.projectRevision)).png.subarray(0, 8).toString('hex'))
    .toBe('89504e470d0a1a0a')
  const pinned = await worker.sync(worker.projectRevision, { action: 'style', layerId, assetId: 'points', version: '1' })
  expect(pinned.layers[0]?.style_asset?.snapshot_digest).toBe(initial.assetSnapshotDigest)
  await registry.rollback(initial.assetSnapshotDigest)
  const rolledBack = await worker.sync(worker.projectRevision, { action: 'template', name: 'Hot', assetId: 'print', replace: true })
  expect(rolledBack.layouts.find(row => row.name === 'Hot')?.template_asset?.snapshot_digest).toBe(initial.assetSnapshotDigest)
  const later = await worker.sync(worker.projectRevision, {
    action: 'style', layerId, assetId: 'points', snapshot_id: next.assetSnapshotDigest,
  })
  expect(later.layers[0]?.style_asset?.snapshot_digest).toBe(next.assetSnapshotDigest)
  expect(worker.pid).toBe(pid)

  const revision = worker.projectRevision
  const tuned = await worker.interact(revision, { action: 'set_layer_style', layerId, opacity: 0.6 })
  expect(tuned).toMatchObject({ projectRevision: revision + 1, opacity: 0.6 })
  expect((await worker.inspect()).layers[0]?.style_asset?.snapshot_digest).toBe(next.assetSnapshotDigest)
  const tunedRevision = worker.projectRevision
  const payload = join(root, 'snapshots', initial.assetSnapshotDigest, 'assets', 'maps', 'points.qml')
  await chmod(payload, 0o600)
  await writeFile(payload, (await readFile(payload, 'utf8')).replace('<!-- 1 -->', '<!-- X -->'))
  await expect(worker.sync(tunedRevision, { action: 'style', layerId, assetId: 'points' }))
    .rejects.toMatchObject({ code: 'ASSET_REFUSED' })
  expect(worker.projectRevision).toBe(tunedRevision)
  expect(worker.pid).toBe(pid)
  expect((await studio.current('owner', binding.workspaceRoot).inspect()).layers[0]?.style_asset?.snapshot_digest)
    .toBe(next.assetSnapshotDigest)
  const expectedLayout = await worker.renderLayout(hot.layoutId, worker.projectRevision)
  await studio.close('owner')
  const reopened = await studio.open('owner', binding)
  const key = studio.lease('owner')
  const recover = ctx.tools.get('gis.qgis.handover') ?? handoverTool(studio)
  expect(await recover.execute({ action: 'recover_draft', projectId: key.projectId, leaseGeneration: key.leaseGeneration }, {
    agent: { session: { id: 'owner', header: { cwd: binding.workspaceRoot } } }, signal: new AbortController().signal,
  } as ToolRunContext)).toMatchObject({
    preview: { width: 768, height: 512 },
    state: { layers: [{ style_asset: { snapshot_digest: next.assetSnapshotDigest } }] },
  })
  const restoredLayout = await reopened.renderLayout(hot.layoutId, reopened.projectRevision)
  expect(restoredLayout.png.equals(expectedLayout.png)).toBe(true)
  expect(restoredLayout.template_asset).toMatchObject({ snapshot_digest: initial.assetSnapshotDigest })
}, 30000)

it('rejects linked files, uncommitted snapshots, and unsafe XML even with matching hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-assets-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const encode = (value: object) => JSON.stringify(value) + '\n'
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const history = join(root, 'history')
  await mkdir(history)
  const request = [{ ref: { assetId: 'points' }, format: 'qml' as const }]
  for (const [i, xml] of [
    '<qgis><script/></qgis>',
    '<!DOCTYPE qgis><qgis/>',
    '<qgis><image href="https://example.invalid/image.png"/></qgis>',
    '<qgis/>',
  ].entries()) {
    const body = { schemaVersion: 1, packId: 'maps', version: '1', kind: 'template',
      files: [{ path: 'points.qml', sha256: sha(xml), size: Buffer.byteLength(xml) }] }
    const pack = { schemaVersion: 1, packDigest: sha(encode(body)), ...Object.fromEntries(Object.entries(body).slice(1)) }
    const index = { schemaVersion: 1, activePacks: [pack] }
    const digest = sha(encode(index))
    const snapshot = join(root, 'snapshots', digest)
    const folder = join(snapshot, 'assets', 'maps')
    await mkdir(folder, { recursive: true })
    await writeFile(join(snapshot, 'snapshot.json'), encode({ schemaVersion: 1, assetSnapshotDigest: digest, activePacks: [pack] }))
    const payload = join(folder, 'points.qml')
    if (i === 3) {
      await writeFile(join(folder, 'actual.qml'), xml)
      await symlink('actual.qml', payload)
      await expect(resolveQgisAssets(root, [{ ...request[0]!, ref: { assetId: 'points', snapshotDigest: digest } }]))
        .rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' })
    } else await writeFile(payload, xml)
    const pointer = encode({ generation: 0, assetSnapshotDigest: digest, previousSnapshotDigest: null, previousRevisionDigest: null })
    await writeFile(join(history, sha(pointer) + '.json'), pointer)
    await writeFile(join(root, 'active.json'), pointer)
    await expect(resolveQgisAssets(root, request)).rejects.toMatchObject({ code: 'ASSET_REFUSED' })
  }
}, 30000)

it('renders vector and raster ramp, classification and opacity edits on the same worker', async () => {
  const { worker } = await fixture(false, true)
  const before = await worker.inspect()
  const vector = before.layers.find(layer => layer.kind === 'vector')!
  const raster = before.layers.find(layer => layer.kind === 'raster')!
  const pid = worker.pid
  let previous = await worker.render(view)
  type Style = Omit<Extract<Parameters<typeof worker.interact>[1], { action: 'set_layer_style' }>, 'action'>
  const edits: Style[] = [
    { layerId: vector.layerId, classification: { kind: 'categorized', field: 'group' }, colorRamp: 'viridis' },
    { layerId: vector.layerId, classification: { kind: 'graduated', field: 'score', method: 'equal_interval', classes: 3 } },
    { layerId: vector.layerId, classification: { kind: 'graduated', field: 'score', method: 'jenks', classes: 3 }, colorRamp: 'reds' },
    { layerId: vector.layerId, classification: { kind: 'graduated', field: 'score', method: 'pretty', classes: 3 }, colorRamp: 'blues' },
    { layerId: vector.layerId, opacity: 0.25 },
    { layerId: vector.layerId, classification: { kind: 'single' }, colorRamp: ['#ff0000', '#00ff00'] },
    { layerId: raster.layerId, classification: { kind: 'single', band: 1 }, colorRamp: 'terrain' },
    { layerId: raster.layerId, classification: { kind: 'categorized', band: 1 }, colorRamp: 'spectral' },
    { layerId: raster.layerId, classification: { kind: 'graduated', band: 1, method: 'quantile', classes: 3 } },
    { layerId: raster.layerId, colorRamp: ['#000088', '#eeaa33', '#66dd00'] },
    { layerId: raster.layerId, opacity: 0.4 },
  ]
  for (const edit of edits) {
    const revision = worker.projectRevision
    const edited = await worker.interact(revision, { ...edit, action: 'set_layer_style' })
    expect(edited).toMatchObject({ projectRevision: revision + 1, layerId: edit.layerId })
    if ('opacity' in edit) expect(edited).toMatchObject({ opacity: edit.opacity })
    const rendered = await worker.render(view)
    expect(rendered.png.equals(previous.png), JSON.stringify(edit)).toBe(false)
    previous = rendered
  }
  const revision = worker.projectRevision
  await expect(worker.interact(revision, {
    action: 'set_layer_style', layerId: vector.layerId, opacity: 0,
    classification: { kind: 'graduated', field: 'group', method: 'jenks', classes: 3 },
  })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await worker.render(view)).png.equals(previous.png)).toBe(true)
  expect(worker.projectRevision).toBe(revision)
  const edit = { action: 'set_layer_style', layerId: vector.layerId, opacity: 0.7 } as const
  const [first, second] = await Promise.allSettled([worker.interact(revision, edit), worker.interact(revision, edit)])
  expect(first).toMatchObject({ status: 'fulfilled', value: { projectRevision: revision + 1 } })
  expect(second).toMatchObject({ status: 'rejected', reason: { code: 'STALE' } })
  expect(worker.pid).toBe(pid)
  expect((await worker.inspect()).project).toMatchObject({ dirty: true, sha256: before.project.sha256 })
}, 30000)

it('filters vector subsets, invalidates their data digests and preserves the last accepted filter on refusal', async () => {
  const { worker } = await fixture(false, true)
  const before = await worker.inspect()
  const vector = before.layers.find(layer => layer.kind === 'vector')!
  const { layerId } = vector
  const pid = worker.pid
  const original = await worker.render(view)
  const command = { action: 'set_layer_filter', layerId } as const
  expect(await worker.interact(7, { ...command, expression: '"score" >= 20 AND "group" IN (\'a\', \'b\')' }))
    .toMatchObject({ matchedCount: 3, projectRevision: 8 })
  const filtered = await worker.render(view)
  expect(filtered.png.equals(original.png)).toBe(false)
  expect(await worker.pick(filtered, pixel)).toBeNull()
  const filteredState = await worker.inspect()
  expect(filteredState.project.dirty).toBe(true)
  expect(filteredState.layers.find(layer => layer.layerId === layerId)?.dataDigest).not.toBe(vector.dataDigest)

  for (const expression of ['"score" >=', '"absent" = 1', 'attribute(\'score\') = 10', '"score" > 0 -- comment']) {
    await expect(worker.interact(8, { ...command, expression })).rejects.toMatchObject({ code: 'INVALID_EXPRESSION' })
  }
  expect(worker.projectRevision).toBe(8)
  expect(worker.pid).toBe(pid)
  expect((await worker.render(view)).png.equals(filtered.png)).toBe(true)
  expect(await worker.interact(8, { ...command, expression: null })).toMatchObject({ matchedCount: 4, projectRevision: 9 })
  expect((await worker.render(view)).png.equals(original.png)).toBe(true)
  expect((await worker.inspect()).layers.find(layer => layer.layerId === layerId)?.dataDigest).toBe(vector.dataDigest)
  expect(await worker.interact(9, { ...command, expression: '"name" = \'O\'\'Brien\'' })).toMatchObject({ matchedCount: 1 })
}, 30000)

it('keeps the attribute table and highlighted canvas in sync for FIDs and project-coordinate hits', async () => {
  const { worker } = await fixture(false, true)
  const { layerId } = (await worker.inspect()).layers.find(layer => layer.kind === 'vector')!
  const table = { action: 'query_attributes', layerId } as const
  const select = { action: 'select_features', layerId } as const
  const largeFid = '9007199254740993'
  const page = await worker.interact(7, {
    ...table, filterExpression: '"score" >= 20', orderBy: { field: 'score', direction: 'desc' }, offset: 1, limit: 2,
  })
  expect(page).toMatchObject({ rows: [{ fid: 11 }, { fid: largeFid }], totalCount: 4, filteredCount: 3, selectedFids: [] })
  if (page.action !== 'query_attributes') throw new Error('Missing attribute page')
  const field = page.columns.findIndex(column => column.name === 'score')
  expect(page.columns[field]?.type).toBeTruthy()
  expect(page.rows.map(row => row.values[field])).toEqual([20, 20])
  const plain = await worker.render(view)
  expect(await worker.interact(7, { ...select, fids: [42, largeFid] })).toMatchObject({
    selectedFids: [42, largeFid], selectedCount: 2, selectedExtent: [9.5, 20, 10, 20.5], projectRevision: 8,
  })
  await expect(worker.pick(plain, pixel)).rejects.toMatchObject({ code: 'STALE' })
  expect((await worker.render(view)).png.equals(plain.png)).toBe(false)
  expect(await worker.interact(8, { ...table, selectedOnly: true, filterExpression: '"score" = 20' })).toMatchObject({
    rows: [{ fid: largeFid }], totalCount: 4, filteredCount: 1, selectedFids: [42, largeFid],
  })
  await expect(worker.interact(8, { ...select, fids: [123] })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(await worker.interact(8, { ...select, mode: 'toggle', point: { x: 10, y: 20, tolerance: 0.04 } }))
    .toMatchObject({ selectedFids: [largeFid], selectedExtent: [9.5, 20.5, 9.5, 20.5] })
  expect(await worker.interact(9, { ...select, mode: 'add', bbox: [9.4, 19.4, 9.6, 19.6] }))
    .toMatchObject({ selectedFids: [9, largeFid] })
  expect(await worker.interact(10, { ...table, selectedOnly: true })).toMatchObject({
    rows: [{ fid: 9 }, { fid: largeFid }], selectedFids: [9, largeFid], filteredCount: 2,
  })
  expect(await worker.interact(10, { ...select, mode: 'clear' }))
    .toMatchObject({ selectedFids: [], selectedCount: 0, selectedExtent: null })
  expect((await worker.render(view)).png.equals(plain.png)).toBe(true)
  expect((await worker.inspect()).project.dirty).toBe(false)
  await worker.interact(11, { ...select, fids: [9, 42] })
  await worker.interact(12, { action: 'set_layer_filter', layerId, expression: '"score" > 20' })
  expect(await worker.interact(13, { ...table, selectedOnly: true })).toMatchObject({
    rows: [{ fid: 9 }], selectedFids: [9], totalCount: 1, filteredCount: 1,
  })
  await expect(worker.interact(13, { ...select, fids: [42] })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const { dataDigest } = (await worker.inspect()).layers.find(layer => layer.layerId === layerId)!
  await expect(worker.verifySelection({ revision: 13, layerId, dataDigest, fid: 42 }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
}, 30000)

it('edits layout items through the Session tool and renders the revised first page', async () => {
  const { studio, worker, binding } = await fixture(false, true)
  const { layoutId } = (await worker.inspect()).layouts[0]!
  const tool = handoverTool(studio)
  const exec = (command: object, projectRevision = worker.projectRevision) => tool.execute(
    { action: 'interact', projectRevision, command },
    { agent: { session: { id: 'owner', header: { cwd: binding.workspaceRoot } } }, signal: new AbortController().signal } as ToolRunContext,
  )
  const inspection = await worker.interact(7, { action: 'inspect_layout', layoutId })
  if (inspection.action !== 'inspect_layout') throw new Error('Missing layout items')
  const heading = inspection.items.find(item => item.kind === 'label')!
  const map = inspection.items.find(item => item.kind === 'map')!
  const legend = inspection.items.find(item => item.kind === 'legend')!
  const scaleBar = inspection.items.find(item => item.kind === 'scalebar')!
  expect(heading).toMatchObject({ name: 'heading', visible: true, text: 'Original heading', widthMm: 80 })
  const initialScale: unknown = expect.any(Number)
  expect(map).toMatchObject({ name: 'main', extent: view.extent, scale: initialScale })
  expect(legend).toMatchObject({ title: 'Original legend' })
  expect(scaleBar).toMatchObject({ title: 'km' })
  const before = await worker.renderLayout(layoutId, 7)
  const command = { action: 'update_layout_item', layoutId }
  await expect(exec({ ...command, itemId: heading.itemId, changes: { script: 'print(1)' } })).rejects.toThrow('INVALID_INPUT')
  await expect(exec({ ...command, itemId: heading.itemId, changes: { text: 'New', widthMm: 0 } })).rejects.toThrow('INVALID_INPUT')
  await expect(exec({ ...command, itemId: heading.itemId, changes: { text: '[% 1 + 2 %]' } })).rejects.toThrow('INVALID_INPUT')
  await expect(exec({ ...command, itemId: heading.itemId, changes: { title: 'Wrong kind' } })).rejects.toThrow('INVALID_INPUT')
  expect(await exec({ ...command, itemId: heading.itemId, changes: {
    text: 'Reviewed map', fontSize: 21, xMm: 125, yMm: 12, widthMm: 70, heightMm: 25, rotation: 12,
  } })).toMatchObject({ projectRevision: 8, item: {
    text: 'Reviewed map', fontSize: 21, xMm: 125, yMm: 12, widthMm: 70, heightMm: 25, rotation: 12,
  } })
  const labeled = await worker.renderLayout(layoutId, 8)
  expect(labeled.png.equals(before.png)).toBe(false)
  await expect(exec({ ...command, itemId: legend.itemId, changes: { title: 'Early' } }, 7)).rejects.toThrow('STALE')

  expect(await exec({ ...command, itemId: map.itemId, changes: { extent: [9.5, 19.5, 10.5, 20.5] } }))
    .toMatchObject({ item: { extent: [9.5, 19.5, 10.5, 20.5] } })
  const scaled = await exec({ ...command, itemId: map.itemId, changes: { scale: 1000000 } })
  const targetScale: unknown = expect.closeTo(1000000, -2)
  expect(scaled).toMatchObject({ item: { scale: targetScale } })
  expect(await exec({ ...command, itemId: legend.itemId, changes: { title: 'Map legend', visible: false } }))
    .toMatchObject({ item: { title: 'Map legend', visible: false } })
  expect(await exec({ ...command, itemId: scaleBar.itemId, changes: { title: 'kilometres' } }))
    .toMatchObject({ item: { title: 'kilometres' } })
  const layoutItems: unknown = expect.arrayContaining([expect.objectContaining({ itemId: heading.itemId, text: 'Reviewed map' })])
  expect(await exec({ action: 'inspect_layout', layoutId })).toMatchObject({ items: layoutItems })
  expect((await worker.renderLayout(layoutId, 12)).png.equals(labeled.png)).toBe(false)
  expect((await worker.inspect()).project).toMatchObject({ revision: 12, dirty: true })
}, 30000)

function unpackProject(source: string, destination: string) {
  execFileSync(python, ['-IB', '-c', `
import sys, zipfile
from pathlib import Path
with zipfile.ZipFile(sys.argv[1]) as archive:
    name = next(name for name in archive.namelist() if name.endswith(".qgs"))
    Path(sys.argv[2]).write_bytes(archive.read(name))
`, source, destination])
}

it('lists confined projects and drains and reaps the old worker before switching to a plain QGIS project', async () => {
  const { studio, worker, binding } = await fixture()
  const { workspaceRoot } = binding
  const original = join(workspaceRoot, 'map.qgz')
  await mkdir(join(workspaceRoot, 'maps'))
  unpackProject(original, join(workspaceRoot, 'second.qgs'))
  await writeFile(join(workspaceRoot, 'maps', 'nested.qgz'), await readFile(original))
  await symlink(original, join(workspaceRoot, 'linked.qgz'))
  await symlink(tmpdir(), join(workspaceRoot, 'linked-dir'))
  await writeFile(join(workspaceRoot, 'hard.qgz'), await readFile(original))
  await link(join(workspaceRoot, 'hard.qgz'), join(workspaceRoot, 'hard-copy.qgz'))
  const execute = (args: object, cwd = workspaceRoot, interpreter = python) =>
    handoverTool(studio, { ...binding, python: interpreter }).execute(args, {
      agent: { id: 'owner', session: { id: 'owner', header: { cwd } } }, signal: new AbortController().signal,
    } as ToolRunContext)
  expect(await execute({ action: 'list_projects' })).toEqual({
    projects: ['map.qgz', 'maps/nested.qgz', 'second.qgs'], truncated: false,
  })
  await expect(execute({ action: 'list_projects' }, tmpdir())).rejects.toMatchObject({ code: 'UNTRUSTED_WORKSPACE' })

  const old = studio.lease('owner')
  const pid = worker.pid!
  const { layerId } = (await worker.inspect()).layers[0]!
  const checkedPython = join(workspaceRoot, 'check-previous-pid')
  const interpreter = "'" + python.replaceAll("'", "'\"'\"'") + "'"
  await writeFile(checkedPython, [
    '#!/bin/sh',
    `if kill -0 ${pid} 2>/dev/null; then exit 73; fi`,
    `exec ${interpreter} "$@"`,
  ].join('\n') + '\n', { mode: 0o700 })
  const editing = worker.sync(worker.projectRevision, { action: 'visibility', layerId, visible: false })
  const switched = await execute({ action: 'switch', projectPath: 'second.qgs',
    projectId: old.projectId, leaseGeneration: old.leaseGeneration }, workspaceRoot, checkedPython)
  await expect(editing).resolves.toMatchObject({ project: { dirty: true } })
  expect(switched).toMatchObject({ mode: 'mode_b', state: { project: { path: 'second.qgs', dirty: false } } })
  const active = studio.lease('owner')
  expect(() => process.kill(pid, 0)).toThrow()
  expect(studio.current('owner', workspaceRoot).pid).not.toBe(pid)
  expect(active.projectId).not.toBe(old.projectId)
  expect(active.leaseGeneration).toBeGreaterThan(old.leaseGeneration)
  expect(active.projectRevision).toBeGreaterThan(old.projectRevision)
  await expect(worker.inspect()).rejects.toMatchObject({ code: 'STALE_LEASE' })
  expect(() => studio.current('owner', workspaceRoot, old)).toThrow('STALE_LEASE')
  await expect(execute({ action: 'render', projectId: old.projectId, leaseGeneration: old.leaseGeneration, view }))
    .rejects.toThrow('STALE_LEASE')

  const plain = studio.current('owner', workspaceRoot)
  await plain.sync(plain.projectRevision, { action: 'visibility', layerId, visible: false })
  expect(await studio.save(active)).toMatchObject({ state: { project: { path: 'second.qgs', dirty: false } } })
  const reopened = await studio.switchProject(active, binding)
  expect(reopened).toMatchObject({ state: { project: { path: 'map.qgz', dirty: false } },
    draftRecovery: { available: true, stale: false, operationCount: 1 } })
  expect(reopened.lease.leaseGeneration).toBeGreaterThan(active.leaseGeneration)
}, 30000)

it('rejects a delayed revision 8 discard after queued edits persist revision 10 under the same lease', async () => {
  const { studio, worker, binding } = await fixture()
  const { project, layers } = await worker.inspect()
  const layer = layers[0]
  if (!layer) throw new Error('Missing layer')
  const edit = { action: 'visibility', layerId: layer.layerId, visible: false } as const
  await worker.sync(7, edit)
  const key = studio.lease('owner')
  const { projectId, leaseGeneration } = key
  const file = join(binding.workspaceRoot, '.gis-studio-drafts', projectId + '.json')
  const draft = { projectDigest: project.sha256, revision: 8, lease: leaseGeneration }
  const tool = handoverTool(studio)
  const discard = (args: object) => tool.execute({ action: 'discard_draft', projectId, leaseGeneration, ...args }, {
    agent: { session: { id: 'owner', header: { cwd: binding.workspaceRoot } } }, signal: new AbortController().signal,
  } as ToolRunContext)
  await expect(discard({ projectRevision: 8 })).rejects.toThrow('INVALID_INPUT. Check the required fields for this action and correct the arguments.')
  await expect(discard({ draft })).rejects.toThrow('INVALID_INPUT')
  await worker.sync(8, { ...edit, visible: true })
  const latest = { ...draft, revision: 10 }
  await Promise.all([
    worker.sync(9, edit),
    expect(studio.discardDraft(key, { ...draft, revision: 9 }, 9)).rejects.toMatchObject({ code: 'STALE' }),
  ])
  const bytes = await readFile(file)
  expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({ ...latest, operationCount: 3 })
  await expect(discard({ draft, projectRevision: 8 })).rejects.toThrow('STALE. Reopen or inspect the project before retrying.')
  await expect(discard({ draft, projectRevision: 10 })).rejects.toThrow('STALE')
  await expect(discard({ draft: latest, projectRevision: 8 })).rejects.toThrow('STALE')
  await expect(discard({ draft: { ...latest, lease: leaseGeneration + 1 }, projectRevision: 10 })).rejects.toThrow('STALE')
  await expect(discard({ draft: { ...latest, projectDigest: '0'.repeat(64) }, projectRevision: 10 })).rejects.toThrow('STALE')
  expect(await readFile(file)).toEqual(bytes)
  expect(await worker.inspect()).toMatchObject({ project: { dirty: true, revision: 10 }, layers: [{ visible: false }] })
  expect(await discard({ draft: latest, projectRevision: 10 })).toMatchObject({ state: { project: { dirty: false } } })
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('persists successive checkpoints across a killed worker and recovers or discards them in one operation', async () => {
  const { studio, worker, binding } = await fixture(false, true)
  const original = await worker.inspect()
  const { layerId } = original.layers.find(layer => layer.kind === 'vector')!
  const { layoutId } = original.layouts[0]!
  const inspected = await worker.interact(7, { action: 'inspect_layout', layoutId })
  if (inspected.action !== 'inspect_layout') throw new Error('Missing layout')
  const { itemId } = inspected.items.find(item => item.kind === 'label')!
  const initialPng = await worker.render(view)
  const key = studio.lease('owner')
  const file = join(binding.workspaceRoot, '.gis-studio-drafts', key.projectId + '.json')
  const checkpoint = async (): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'))
  await worker.interact(7, {
    action: 'set_layer_style', layerId, opacity: 0.4, classification: { kind: 'categorized', field: 'group' }, colorRamp: 'reds',
  })
  const first = await checkpoint()
  expect(first).toMatchObject({ projectDigest: original.project.sha256, revision: 8, lease: key.leaseGeneration, operationCount: 1 })
  await worker.interact(8, { action: 'update_layout_item', layoutId, itemId, changes: { text: 'Recovered label', fontSize: 16 } })
  expect(await checkpoint()).toMatchObject({ projectDigest: original.project.sha256, revision: 9, operationCount: 2 })
  await worker.interact(9, { action: 'set_layer_filter', layerId, expression: '"score" >= 20' })
  expect(await checkpoint()).toMatchObject({ projectDigest: original.project.sha256, revision: 10, operationCount: 3 })
  const editedPng = await worker.render(view)
  expect(editedPng.png.equals(initialPng.png)).toBe(false)
  await worker.interact(10, { action: 'select_features', layerId, fids: [9] })
  expect(await checkpoint()).toMatchObject({ revision: 10, operationCount: 3 })

  const pid = worker.pid!
  process.kill(pid, 'SIGKILL')
  await vi.waitFor(() => {
    expect(worker.pid).toBeDefined()
    expect(worker.pid).not.toBe(pid)
  }, { timeout: 10000 })
  const pending = await studio.projectState('owner', binding.workspaceRoot)
  expect(pending).toMatchObject({ draftRecovery: { available: true, stale: false, operationCount: 3, revision: 10 },
    state: { project: { dirty: false } } })
  await expect(worker.interact(worker.projectRevision, { action: 'set_layer_style', layerId, opacity: 0.2 }))
    .rejects.toMatchObject({ code: 'DRAFT_PENDING' })
  await studio.close('owner')
  const reopened = new QgisStudio()
  onTestFinished(() => reopened.dispose())
  const restoredWorker = await reopened.open('owner', binding)
  const status = await reopened.projectState('owner', binding.workspaceRoot)
  const { draftRecovery, lease } = status
  if (!draftRecovery.available) throw new Error('Missing recovery prompt')
  await expect(reopened.recoverDraft(lease, { revision: draftRecovery.revision - 1 }, view))
    .rejects.toMatchObject({ code: 'STALE' })
  const recovered = await reopened.recoverDraft(lease, { revision: draftRecovery.revision, lease: draftRecovery.lease }, view)
  expect(recovered.state.project).toMatchObject({ dirty: true, sha256: original.project.sha256 })
  expect(recovered.state.project.revision).toBeGreaterThan(status.state.project.revision)
  expect(recovered.state.project.revision).toBeGreaterThan(draftRecovery.revision)
  expect(recovered.preview.png.equals(editedPng.png)).toBe(true)
  expect(await checkpoint()).toMatchObject({ lease: lease.leaseGeneration, revision: recovered.state.project.revision, operationCount: 3 })
  expect(await restoredWorker.interact(restoredWorker.projectRevision, { action: 'query_attributes', layerId }))
    .toMatchObject({ selectedFids: [], totalCount: 3 })
  const recoveredItems: unknown = expect.arrayContaining([expect.objectContaining({ text: 'Recovered label', fontSize: 16 })])
  expect(await restoredWorker.interact(restoredWorker.projectRevision, { action: 'inspect_layout', layoutId }))
    .toMatchObject({ items: recoveredItems })

  const live = recovered.state.project
  const identity = { projectDigest: live.sha256, revision: live.revision, lease: lease.leaseGeneration }
  expect(await reopened.discardDraft(lease, identity, live.revision)).toMatchObject({
    draftRecovery: { available: false }, state: { project: { sha256: original.project.sha256, dirty: false } },
  })
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await restoredWorker.render(view)).png.equals(initialPng.png)).toBe(true)
}, 30000)

it('refuses a draft for externally changed bytes and clears the next draft only after explicitly saving', async () => {
  const { studio, worker, binding } = await fixture()
  const canonical = join(binding.workspaceRoot, binding.projectPath)
  const { layerId } = (await worker.inspect()).layers[0]!
  const edit = { action: 'visibility', layerId, visible: false } as const
  const file = join(binding.workspaceRoot, '.gis-studio-drafts', studio.lease('owner').projectId + '.json')
  await worker.sync(7, edit)
  await studio.close('owner')
  editArchive(canonical, 'rename')
  const updated = await readFile(canonical)
  const next = await studio.open('owner', binding)
  const { lease, draftRecovery } = await studio.projectState('owner', binding.workspaceRoot)
  expect(draftRecovery).toMatchObject({ available: true, stale: true, operationCount: 1 })
  await expect(studio.recoverDraft(lease, {}, view)).rejects.toMatchObject({ code: 'DRAFT_STALE' })
  await expect(studio.save(lease)).rejects.toMatchObject({ code: 'DRAFT_PENDING' })
  expect(await readFile(canonical)).toEqual(updated)

  if (!draftRecovery.available) throw new Error('Missing stale draft')
  await studio.discardDraft(lease, draftRecovery, lease.projectRevision)
  await next.sync(next.projectRevision, edit)
  const uncommitted = await readFile(file)
  const preview = await next.render(view)
  expect(await readFile(canonical)).toEqual(updated)
  const saved = await studio.save(lease, next.projectRevision)
  expect(saved.state.project.dirty).toBe(false)
  expect(saved.newSha256).not.toBe(createHash('sha256').update(updated).digest('hex'))
  expect(saved.newSha256).toBe(createHash('sha256').update(await readFile(canonical)).digest('hex'))
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await next.render(view)).png.equals(preview.png)).toBe(true)
  await studio.close('owner')
  const record = canonical + '.studio.state'
  const closed = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>
  await writeFile(file, uncommitted, { mode: 0o600 })
  await writeFile(record, JSON.stringify({
    ...closed, state: 'committing', baseSha256: createHash('sha256').update(updated).digest('hex'),
    newSha256: saved.newSha256, modeBSave: true,
  }))
  await studio.open('owner', binding)
  expect(await studio.projectState('owner', binding.workspaceRoot)).toMatchObject({
    state: { layers: [{ visible: false }], layouts: [{ name: 'Updated sheet' }] }, draftRecovery: { available: false },
  })
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('refuses linked draft storage without changing the project or following the link', async () => {
  const { studio, worker, binding } = await fixture()
  const { layerId } = (await worker.inspect()).layers[0]!
  const draftDir = join(binding.workspaceRoot, '.gis-studio-drafts')
  const outside = join(binding.workspaceRoot, 'elsewhere')
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, draftDir)
  const edit = { action: 'visibility', layerId, visible: false } as const
  await expect(worker.sync(7, edit)).rejects.toMatchObject({ code: 'DRAFT_FAILED' })
  expect(await readdir(outside)).toEqual([])
  expect((await worker.inspect()).project.dirty).toBe(false)
  await rm(draftDir)
  await worker.sync(7, edit)
  const draft = join(draftDir, studio.lease('owner').projectId + '.json')
  const linked = join(outside, 'linked.json')
  await link(draft, linked)
  const before = await readFile(linked)
  const key = studio.lease('owner')
  const identity = { projectDigest: (await worker.inspect()).project.sha256, revision: key.projectRevision, lease: key.leaseGeneration }
  await expect(studio.discardDraft(key, identity, key.projectRevision)).rejects.toMatchObject({ code: 'DRAFT_FAILED' })
  expect(await readFile(linked)).toEqual(before)
}, 30000)
