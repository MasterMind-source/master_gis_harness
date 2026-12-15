/** D03 C: actual built Cordis, Session, ToolsService, native executor and local subprocess. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFile, mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import Loader from "@deepseek-ai/cordis-plugin-loader"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"
import ToolRuntime, { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"
import * as NativeToolExecutor from "@deepseek-ai/dsh-tool-executor-native"
import { LocalSubprocessRuntime } from "@deepseek-ai/dsh-subprocess-local"
import SessionStore from "@deepseek-ai/dsh-session"
const Converter = process.env.GIS_TEST_PACKAGE_ENTRY
  ? await import(process.env.GIS_TEST_PACKAGE_ENTRY)
  : await import('../lib/index.js')
import { canonicalJson, parseReceipt, outputSchema } from "./validation-schema.js"
import { createHash } from "node:crypto"
const runtimeManifest = process.env.GIS_TEST_RUNTIME_MANIFEST
if (!runtimeManifest) throw new Error("GIS_TEST_RUNTIME_MANIFEST is required")
const python = process.env.GIS_TEST_PYTHON
if (!python) throw new Error("GIS_TEST_PYTHON must name the approved GDAL interpreter")

test("packed Loader registration, conflict rollback, reload, Session conversion, rejection and disposal", async () => {
  const root = await mkdtemp(join(tmpdir(), "gis-native-test-"))
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SessionStore)
    const pinnedPath = join(root, "runtime.json")
    const pinnedText = await readFile(runtimeManifest, "utf8")
    await writeFile(pinnedPath, pinnedText)
    const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
    // The native executor accepts an execution carrier, without starting an LLM loop.
    // Session and all capability services above are real; no converter/provider is mocked.
    const agent = { id: session.id, session, ctx }
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    const config = { python, runtimeManifest: pinnedPath, workspaceRoot: root, maxFileBytes: 268435456,
      maxBatchBytes: 268435456, maxFeatures: 10000, maxCells: 64000000, maxOutputBytes: 268435456, timeoutMs: 30000 }
    const entry = process.env.GIS_TEST_PACKAGE_ENTRY ?? new URL("../lib/index.js", import.meta.url).href
    const schemas = () => ctx.tools.schemas().filter(x => x.name === "gis_io_convert.batch")
    const load = async (name, settings = config) => {
      await ctx.loader.root.update([{ id: "converter", name, config: settings }])
      await ctx.loader.await()
      return ctx.loader.resolve("converter")
    }
    const unload = async () => {
      await ctx.loader.update("converter", { disabled: true })
      await ctx.loader.root.update([])
      await ctx.loader.await()
      assert.equal(schemas().length, 0)
    }
    let registered = false
    ctx.loader.builtins.conflict = { inject: Converter.inject, apply(context, options) {
      Converter.apply(context, options)
      registered = schemas().length === 1
      Converter.apply(context, options)
    } }
    const failed = await load("cordis:conflict")
    assert.equal(registered, true)
    await assert.rejects(failed.fiber.await(), /gis_io_convert.batch/)
    assert.equal(schemas().length, 0)
    await unload()
    for (const field of ["maxFileBytes", "maxCells"]) {
      const invalid = await load(entry, { ...config, [field]: config[field] + 1 })
      await assert.rejects(invalid.fiber.await(), new RegExp(field))
      await unload()
    }
    await load(entry)
    assert.equal(schemas().length, 1)
    await unload()
    await load(entry)
    assert.equal(schemas().length, 1)
    assert.deepEqual(schemas()[0], JSON.parse(await readFile(new URL("./model-schema.json", import.meta.url))))
    const input = { type: "FeatureCollection", name: "points", crs: { type: "name", properties: { name: "urn:ogc:def:crs:OGC:1.3:CRS84" } }, features: [{ type: "Feature", id: 1, properties: { label: "地点", n: 3 }, geometry: { type: "Point", coordinates: [12,45] } }] }
    await writeFile(join(root,"input.geojson"), JSON.stringify(input))
    const args = { items: [{ id: "one", profile: "vector_geojson_to_gpkg", input: "input.geojson", outputStem: "points", layer: "points" }], outputDir: "result", lossPolicy: "reject", failurePolicy: "atomic_batch" }
    let calls = 0
    const call = async (data, carrier = agent, signal = new AbortController().signal) => {
      const batch = await ctx.tools.execute({ calls: [{ type: "tool-call", id: `native-${++calls}`, name: "gis_io_convert.batch", arguments: JSON.stringify(data) }], ...(carrier ? {agent: carrier} : {}), signal })
      return batch.results[0].result
    }
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(result.value.sessionId, session.id)
    assert.equal(result.value.callId, "native-1")
    assert.equal(result.value.backend.version, "3.11.5")
    const expected = { request: args, sessionId: session.id, callId: "native-1", runtimeHash: createHash("sha256").update(canonicalJson(JSON.parse(pinnedText))).digest("hex") }
    assert.deepEqual(parseReceipt(result.value, expected), result.value)
    const mutations = {
      empty_items: r => { r.items = [] },
      invalid_hash: r => { r.items[0].inputFiles[0].sha256 = "not-a-hash" },
      negative_size: r => { r.items[0].inputFiles[0].sizeBytes = -1 },
      negative_count: r => { r.items[0].sourceMetadata.featureCount = -1 },
      wrong_session: r => { r.sessionId = "another-session" },
      wrong_call: r => { r.callId = "another-call" },
      wrong_runtime: r => { r.backend.identity = "GDAL/OGR:" + "0".repeat(64) },
      outside_path: r => { r.outputDir = "../outside" },
      wrong_output: r => { r.items[0].outputFiles[0].path = "result/unrequested.gpkg" },
      profile_kind: r => { r.items[0].profile = "raster_envi_to_gtiff" },
      declared_loss: r => { r.items[0].losses = ["business field dropped"] },
      missing_qc: r => { r.items[0].qc.checks = [] },
    }
    for (const [label, mutate] of Object.entries(mutations)) {
      const invalid = structuredClone(result.value); mutate(invalid)
      assert.throws(() => parseReceipt(invalid, expected), /RECOVERY_REQUIRED/, label)
    }
    assert.deepEqual(JSON.parse(await readFile(join(root,"result/receipt.json"),"utf8")),result.value)
    const reverse = await call({ ...args, outputDir: "vector-reverse", items: [{id: "reverse", profile: "vector_gpkg_to_geojson", input: "result/points.gpkg", outputStem: "points", layer: "points"}] })
    assert.equal(reverse.isError, false, JSON.stringify(reverse))
    await writeFile(join(root, "raster.tif"), await readFile(new URL("./data/public/byte.tif", import.meta.url)))
    const rasterArgs = { ...args, outputDir: "raster-envi", items: [{id: "raster", profile: "raster_gtiff_to_envi", input: "raster.tif", outputStem: "raster"}] }
    const envi = await call(rasterArgs)
    assert.equal(envi.isError, false, JSON.stringify(envi))
    assert.deepEqual(validateJsonSchemaValue(outputSchema, envi.value, ""), [])
    assert.equal(envi.value.items[0].sourceMetadata.kind, "raster")
    const gtiff = await call({ ...args, outputDir: "raster-gtiff", items: [{id: "raster", profile: "raster_envi_to_gtiff", input: "raster-envi/raster.dat", outputStem: "raster"}] })
    assert.equal(gtiff.isError, false, JSON.stringify(gtiff))
    assert.equal(gtiff.value.items[0].outputMetadata.bands[0].sampleHash, envi.value.items[0].sourceMetadata.bands[0].sampleHash)
    assert.equal((await call({...args, outputDir:"unknown", driver:"VRT"})).isError, true)
    assert.equal((await call({...args, outputDir:"no-agent"}, null)).isError, true)
    assert.equal((await call({...args, outputDir:"again"})).isError, false)
    const drift = JSON.parse(pinnedText)
    drift.files[0].sha256 = "0".repeat(64)
    await writeFile(pinnedPath, JSON.stringify(drift))
    const driftResult = await call({...args, outputDir:"runtime-drift"})
    assert.equal(driftResult.isError, true)
    assert.ok(!(await readdir(root)).includes("runtime-drift"))
    await writeFile(pinnedPath, pinnedText)
    const policy = ctx.on("tools/pre-execute", (_exec, next) => ({kind:"deny",reason:"test denies conversion"}))
    assert.equal((await call({...args,outputDir:"denied"})).isError,true)
    policy()
    assert.ok(!(await readdir(root)).includes("denied"))
    const abort = new AbortController(); abort.abort()
    assert.equal((await call({...args,outputDir:"cancelled"},agent,abort.signal)).isError,true)
    assert.ok(!(await readdir(root)).includes("cancelled"))
    assert.equal((await call(args)).isError, true)
    assert.deepEqual(JSON.parse(await readFile(join(root, "result/receipt.json"), "utf8")), result.value)
    if (process.env.GIS_TEST_SCENES) await checkScenes(root, call, config)
    assert.equal((await readdir(root)).some(name => name.startsWith(".gis-convert-")), false)
    await unload()
    assert.ok(!ctx.tools.schemas().some(x=>x.name==="gis_io_convert.batch"))
    assert.equal((await call({...args,outputDir:"disposed"})).isError,true)
  } finally { await ctx.fiber.dispose(); await rm(root,{recursive:true,force:true}) }
})

async function checkScenes(root, call, limits) {
  const items = []
  for (const folder of ["task1_forest_canopy", "task2a_taihu_chla"]) {
    const dir = join(process.env.GIS_TEST_SCENES, folder, "inputs")
    for (const file of (await readdir(dir)).sort()) {
      if (!/\.(dat|hdr|dbf|shp|shx|prj|cpg)$/.test(file)) continue
      await copyFile(join(dir, file), join(root, file))
      if (file.endsWith(".dat")) items.push({ id: file.slice(0,-4), input: file, outputStem: file.slice(0,-4), profile: "raster_envi_remote_to_gtiff" })
      if (file.endsWith(".shp")) items.push({ id: "lake", input: file, outputStem: "lake", profile: "vector_shp_to_gpkg", layer: "taihu_vector" })
    }
  }
  assert.equal(items.length, 4)
  const request = { items, outputDir: "scenes", lossPolicy: "reject", failurePolicy: "atomic_batch" }
  const result = await call(request)
  assert.equal(result.isError, false, JSON.stringify(result))
  const receipt = result.value
  assert.deepEqual(JSON.parse(await readFile(join(root, "scenes/receipt.json"), "utf8")), receipt)
  for (const item of receipt.items) {
    for (const file of [...item.inputFiles, ...item.outputFiles]) {
      const bytes = await readFile(join(root, file.path))
      assert.equal(file.sizeBytes, bytes.length)
      assert.equal(file.sha256, createHash("sha256").update(bytes).digest("hex"))
    }
  }
  const raster = r => r.items.find(item => item.profile === "raster_envi_remote_to_gtiff")
  const shp = r => r.items.find(item => item.profile === "vector_shp_to_gpkg")
  for (const mutate of [
    r => { raster(r).outputFiles.pop() },
    r => { raster(r).outputFiles[1].role = "header" },
    r => { raster(r).outputFiles[1].path = "scenes/unrelated.envi.json" },
    r => { raster(r).outputFiles[1].sha256 = "invalid" },
    r => { raster(r).qc.checks.pop() },
    r => { shp(r).inputFiles.pop() },
    r => { shp(r).inputFiles[1].role = "projection" },
    r => { shp(r).qc.checks.pop() },
    r => { raster(r).inputFiles[0].sizeBytes = 268435457 },
  ]) {
    const invalid = structuredClone(receipt)
    mutate(invalid)
    assert.throws(() => parseReceipt(invalid), /RECOVERY_REQUIRED/)
  }
  const exact = structuredClone(receipt)
  const scene = raster(exact)
  exact.items = [scene]
  scene.inputFiles[0].sizeBytes = 268435456
  for (const state of [scene.sourceMetadata, scene.outputMetadata]) {
    state.width = state.height = 4000
  }
  assert.equal(parseReceipt(exact), exact)
  scene.inputFiles[0].sizeBytes = 1
  scene.outputFiles[0].sizeBytes = 268435456
  assert.equal(parseReceipt(exact), exact)
  for (const state of [scene.sourceMetadata, scene.outputMetadata]) state.height++
  assert.throws(() => parseReceipt(exact), /RECOVERY_REQUIRED/)
  const expected = { request, sessionId: receipt.sessionId, callId: receipt.callId,
    runtimeHash: receipt.backend.identity.split(":")[1], limits }
  for (const field of ["maxBatchBytes", "maxOutputBytes", "maxCells", "maxFileBytes", "maxFeatures"]) {
    const cap = field === "maxFeatures" ? 0 : 1
    assert.throws(() => parseReceipt(receipt, { ...expected, limits: { ...limits, [field]: cap } }), /RECOVERY_REQUIRED/)
  }
  const cpg = structuredClone(receipt)
  shp(cpg).inputFiles.push({ ...shp(cpg).inputFiles[0], sizeBytes: 5, path: "taihu_vector.cpg", role: "encoding" })
  assert.equal(parseReceipt(cpg), cpg)
  shp(cpg).inputFiles.push(shp(cpg).inputFiles[4])
  assert.throws(() => parseReceipt(cpg), /RECOVERY_REQUIRED/)
  const failed = await call({ ...request, outputDir: "failed", items: [{ ...items[0], profile: "raster_envi_to_gtiff" }] })
  assert.equal(failed.isError, true)
  assert.ok(!(await readdir(root)).includes("failed"))
  if (process.env.GIS_TEST_READBACK) {
    for (const name of await readdir(join(root, "scenes"))) {
      await copyFile(join(root, "scenes", name), join(process.env.GIS_TEST_READBACK, name))
    }
  }
}
