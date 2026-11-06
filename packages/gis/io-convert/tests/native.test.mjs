/** D03 C: actual built Cordis, Session, ToolsService, native executor and local subprocess. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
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

test("built native registration, authenticated Session call, closed schema refusal, policy denial and disposal", async () => {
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
    const plugin = ctx.plugin(Converter, { python, runtimeManifest: pinnedPath, workspaceRoot: root, maxFileBytes: 16777216, maxBatchBytes: 536870912, maxFeatures: 10000, maxCells: 4000000, maxOutputBytes: 536870912, timeoutMs: 30000 })
    await plugin
    assert.equal(ctx.tools.schemas().filter(x => x.name === "gis_io_convert.batch").length, 1)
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
    await plugin.dispose()
    assert.ok(!ctx.tools.schemas().some(x=>x.name==="gis_io_convert.batch"))
    assert.equal((await call({...args,outputDir:"disposed"})).isError,true)
  } finally { await ctx.fiber.dispose(); await rm(root,{recursive:true,force:true}) }
})
