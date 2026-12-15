import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as Camera from '../../packages/gis/photo-camera/lib/index.js'
import * as Ortho from '../../packages/gis/photo-ortho/lib/index.js'
import * as Quality from '../../packages/gis/photo-quality/lib/index.js'
import { nativeHost, toolCaller } from './native-host.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('D02 runs native image intake, georeferenced mosaic and published pose audit on their respective input profiles', async t => {
  const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const workspaceRoot = await mkdtemp(join(evidenceRoot, 'd02-'))
  const cameraFixtures = resolve(process.env.GIS_CAMERA_FIXTURES)
  const orthoFixtures = resolve(process.env.GIS_ORTHO_FIXTURES)
  const qualityFixtures = resolve(process.env.GIS_PHOTO_QUALITY_FIXTURES)
  await mkdir(join(workspaceRoot, 'runs'))
  await cp(join(orthoFixtures, 'assets'), join(workspaceRoot, 'assets'), { recursive: true })
  const { datasets } = JSON.parse(await readFile(join(orthoFixtures, 'fixture.json')))
  const mosaic = datasets.find(dataset => dataset.id === 'boulder-naip')
  const wrongCrs = datasets.find(dataset => dataset.id === 'wrong-crs')
  const { inputs } = JSON.parse(await readFile(join(qualityFixtures, 'fixture.json')))
  const publication = inputs.find(item => item.path === 'assets/shingle-roof')
  await cp(join(qualityFixtures, 'originals/shingle-roof'), join(workspaceRoot, publication.path), { recursive: true })
  const photos = ['DJI_0021.JPG', 'DJI_0023.JPG']
  for (const path of photos) await copyFile(join(cameraFixtures, path), join(workspaceRoot, 'assets', path))

  const ctx = await nativeHost(t, workspaceRoot)
  const executable = '/usr/bin/exiftool'
  await ctx.plugin(Camera, {
    workspaceRoot, python: '/usr/bin/python3', bubblewrap: '/usr/bin/bwrap', executable,
    executableSha256: sha256(await readFile(executable)),
    backendVersion: execFileSync(executable, ['-ver'], { encoding: 'utf8' }).trim(),
  })
  await ctx.plugin(Ortho, { workspaceRoot, datasets: [mosaic, wrongCrs] })
  await ctx.plugin(Quality, { workspaceRoot, inputs: [publication] })
  const call = toolCaller(ctx, workspaceRoot, 'photo-handoff')
  const images = photos.map((file, index) => ({ path: 'assets/' + file, imageId: 'photo-' + index }))
  const intake = await call('photo.camera.inspect', {
    images, cameraModelRef: null, controlDatasetRef: null, detail: 'intake',
    limits: { maxBytes: 12_000_000, timeoutMs: 20000 },
  })
  assert.equal(intake.images.length, 2)
  for (const [index, image] of intake.images.entries()) {
    assert.equal(image.source.path, images[index].path)
    assert.equal(image.source.sha256, sha256(await readFile(join(workspaceRoot, image.source.path))))
    assert(image.width_px > 0 && image.height_px > 0)
  }
  const ortho = await call('photo.ortho_process', {
    dataset_ref: mosaic.id, output_name: 'mosaic', mode: 'MOSAIC_GEOREFERENCED',
  })
  assert.equal(ortho.crs, 'EPSG:26913')
  assert.equal(ortho.valid_pixels, 163840)
  await call('photo.ortho_process', {
    dataset_ref: wrongCrs.id, output_name: 'mosaic-refusal', mode: 'MOSAIC_GEOREFERENCED',
  }, /CRS_MISMATCH/)
  const quality = await call('photo.quality.pose_audit', { input: publication.path, output: 'runs/quality' })
  assert.equal(quality.externalAccuracy, 'NOT_EVALUATED')
  assert.equal(quality.reprojection, 'NO_OBSERVATIONS')
  assert(quality.registeredImages > 0)
})
