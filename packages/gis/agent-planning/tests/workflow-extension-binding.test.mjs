/** Signed descriptors, frozen arguments and pre-dispatch snapshot revalidation. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { compileGisWorkflowV2, computeDirtyNodes } from '../src/workflow-v2.ts'
import { auditWorkflowExtension, selectWorkflowExtension } from '../src/workflow-extension-store.ts'
import { runWorkflowNode } from '../src/workflow-execution.ts'
import { extensionFixture, extensionReceipt, extensionWorkflow, inspectingDispatch } from './fixtures/workflow-extensions.mjs'

const operator = 'gis_extension_run_operator'
const codec = 'gis_format_decode'
const decode = {
  input_path: 'sample.nc', variable: 'temperature', time_slice: 'none', level: 'none',
  crs: 'EPSG:4326', target_grid: 'native', qa_mask: { variable: 'qc', accepted_values: [1] },
  codec_params: { scale: 1 },
}
const measure = { params: { scale: 2 }, capability_tag: 'measure' }

function setup(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.extensions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = extensionFixture(root)
  return { ...fixture, compile: (input, options) => compileGisWorkflowV2(input, { extensions: fixture.extensions, ...options }) }
}

test('capability resolution freezes metadata and exact arguments across an activation switch', (t) => {
  const { install, activate, compile } = setup(t)
  const first = install()
  const second = install({ version: '2', image_profile: 'sci' })
  const draft = extensionWorkflow(operator, measure)
  activate(first)
  const compiled = compile(draft)
  assert.deepEqual(compiled.nodePlans[0].extensionBinding, first.binding)
  assert.deepEqual(compiled.workflow.nodes[0].extensionBinding, first.binding)
  assert.ok(Object.isFrozen(compiled.workflow.nodes[0].extensionBinding))
  assert.deepEqual(compiled.workflow.nodes[0].params, {
    extension_id: first.binding.extension_id, snapshot_id: first.binding.snapshot_id,
    expected_manifest_sha256: first.binding.manifest_sha256, params: measure.params,
  })
  assert.deepEqual(draft.nodes[0].params, measure)
  activate(second)
  const fresh = compile(draft)
  for (const key of ['graphDigest', 'paramsDigest']) assert.notEqual(fresh.approvalDigests[key], compiled.approvalDigests[key])
  assert.equal(computeDirtyNodes(compiled, fresh)[0].status, 'dirty')
  activate()
  assert.deepEqual(compile(compiled.workflow, { requireFrozenExtensions: true }), compiled)
  assert.throws(() => compile(draft), { code: 'EXTENSION_NOT_ACTIVE' })
  const pins = { snapshot_id: first.binding.snapshot_id, expected_manifest_sha256: first.binding.manifest_sha256 }
  assert.deepEqual(compile(extensionWorkflow(operator, { ...pins, params: measure.params })), compiled)
})

test('compiler resolves the store and signing key from Host environment and explicit overrides', (t) => {
  const { extensions, install, activate } = setup(t)
  const first = install()
  activate(first)
  for (const [name, value] of [
    ['GIS_EXTENSION_STORE_ROOT', extensions.storeRoot], ['GIS_EXTENSION_PUBLIC_KEY_PATH', extensions.publicKeyPath],
  ]) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  const input = extensionWorkflow(operator, measure)
  assert.deepEqual(compileGisWorkflowV2(input).workflow.nodes[0].extensionBinding, first.binding)
  assert.throws(() => compileGisWorkflowV2(input, { extensions: { publicKeyPath: join(extensions.storeRoot, 'public.pem') } }),
    { code: 'INVALID_EXTENSION_CONFIG' })
})

test('codec selection validates explicit scientific selectors and signed parameters', (t) => {
  const { install, activate, compile } = setup(t)
  const selected = install({ kind: 'codec' })
  activate(selected)
  const draft = extensionWorkflow(codec, { ...decode, extension_id: selected.binding.extension_id })
  const compiled = compile(draft)
  const node = compiled.workflow.nodes[0]
  assert.deepEqual(node.extensionBinding, selected.binding)
  assert.equal(node.params.codec_extension_id, selected.binding.extension_id)
  assert.equal(node.params.snapshot_id, selected.binding.snapshot_id)
  assert.equal(node.params.expected_manifest_sha256, selected.binding.manifest_sha256)
  assert.deepEqual(node.params.params, decode.codec_params)
  assert.equal(node.params.extension_id, undefined)
  assert.equal(node.params.codec_params, undefined)
  assert.deepEqual(compile(extensionWorkflow(codec, decode)), compiled)
  for (const name of ['variable', 'time_slice', 'level', 'crs', 'target_grid']) {
    const params = { ...decode }
    delete params[name]
    assert.throws(() => compile(extensionWorkflow(codec, params)), { code: 'AMBIGUOUS_FORMAT_REQUEST' })
  }
  for (const change of [
    { qa_mask: { variable: 'qc', accepted_values: [1, 1] } },
    { target_grid: { bounds: [0, 0, 1, 1], width: 0, height: 1 } },
    { codec_params: { scale: 0 } }, { params: { scale: 1 } }, { output_dir: 'sample.nc/out' },
    { max_chunks: 65_537 },
  ]) {
    assert.throws(() => compile(extensionWorkflow(codec, { ...decode, ...change })), { code: 'INVALID_EXTENSION_REQUEST' })
  }
  assert.throws(() => compile(extensionWorkflow(codec, { ...decode, format: 'hdf5' })), { code: 'EXTENSION_NOT_ACTIVE' })
  const other = install({ kind: 'codec', extension_id: 'other-codec' })
  activate(selected, other)
  assert.throws(() => compile(extensionWorkflow(codec, decode)), { code: 'AMBIGUOUS_EXTENSION_CAPABILITY' })
})

test('compiler rejects untrusted snapshots and inconsistent frozen pins', (t) => {
  const { install, activate, compile } = setup(t)
  const first = install()
  const second = install({ kind: 'codec', version: '2' })
  const unsigned = install({ version: 'unsigned', signed: false })
  const draft = extensionWorkflow(operator, { extension_id: first.binding.extension_id, params: measure.params })
  activate({ ...first, enabled: false })
  assert.throws(() => compile(draft), { code: 'EXTENSION_NOT_ACTIVE' })
  activate(second)
  assert.throws(() => compile(draft), { code: 'EXTENSION_WRONG_KIND' })
  activate(unsigned)
  assert.throws(() => compile(draft), { code: 'EXTENSION_SNAPSHOT_INVALID' })
  activate(first)
  assert.throws(() => compile(extensionWorkflow(operator, {})), { code: 'INVALID_EXTENSION_REQUEST' })
  const compiled = compile(draft)
  const pins = compiled.workflow.nodes[0].params
  for (const [params, code] of [
    [{ ...pins, expected_manifest_sha256: '0'.repeat(64) }, 'EXTENSION_MANIFEST_MISMATCH'],
    [{ ...pins, snapshot_id: second.binding.snapshot_id, expected_manifest_sha256: second.binding.manifest_sha256 }, 'EXTENSION_WRONG_KIND'],
    [{ ...pins, snapshot_id: '0'.repeat(64) }, 'EXTENSION_SNAPSHOT_INVALID'],
    [{ ...pins, extension_id: 'some-other-extension' }, 'EXTENSION_MANIFEST_MISMATCH'],
    [{ ...pins, expected_manifest_sha256: undefined }, 'INVALID_WORKFLOW'],
  ]) {
    assert.throws(() => compile(extensionWorkflow(operator, params)), { code })
  }
  const changed = structuredClone(compiled.workflow)
  delete changed.nodes[0].params.snapshot_id
  assert.throws(() => compile(changed), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  delete changed.nodes[0].extensionBinding
  assert.throws(() => compile(changed, { requireFrozenExtensions: true }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  writeFileSync(join(first.path, 'manifest.json'), '{}')
  assert.throws(() => compile(draft), { code: 'EXTENSION_SNAPSHOT_INVALID' })
})

test('workflow dispatch sends frozen arguments and refuses tampered payload before invoking the tool', async (t) => {
  const { extensions, install, activate, compile } = setup(t)
  const first = install()
  activate(first)
  const compiled = compile(extensionWorkflow(operator, measure))
  activate(install({ version: '2' }))
  let calls = 0
  const { ctx, agent } = inspectingDispatch((call, invocation) => {
    calls++
    assert.deepEqual(JSON.parse(call.arguments), compiled.workflow.nodes[0].params)
    assert.deepEqual(invocation.extensionBinding, first.binding)
    return extensionReceipt(first.binding)
  })
  const execute = () => runWorkflowNode(ctx, agent, { compiled, nodeId: 'extension', runId: 'run' },
    new AbortController().signal, extensions)
  await assert.rejects(execute(), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.equal(calls, 0)
  activate(first)
  assert.equal((await execute()).verified, true)
  writeFileSync(join(first.path, 'payload/run.py'), '# fixture version 8\n')
  await assert.rejects(execute(), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.equal(calls, 1)
})

test('workflow selection applies separate execution, approval and historical permissions', t => {
  const { extensions, install, activate, revoke, compile } = setup(t)
  const item = install()
  const foreign = install({ trustDomain: 'dev-test' })
  activate(foreign)
  assert.throws(() => compile(extensionWorkflow(operator, measure)), { code: 'EXTENSION_SIGNATURE_INVALID' })
  const selector = { kind: 'operator', snapshotId: item.binding.snapshot_id, manifestDigest: item.binding.manifest_sha256 }
  activate({ ...item, enabled: false })
  assert.throws(() => selectWorkflowExtension(extensions, selector, 'execution'), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.equal(selectWorkflowExtension(extensions, selector).snapshot_id, item.binding.snapshot_id)
  assert.throws(() => selectWorkflowExtension(extensions, { ...selector, manifestDigest: '0'.repeat(64) }),
    { code: 'EXTENSION_MANIFEST_MISMATCH' })
  activate(item)
  revoke({ by: 'snapshotId', value: item.binding.snapshot_id, trustDomain: 'local-authoring' })
  assert.throws(() => selectWorkflowExtension(extensions, selector), { code: 'EXTENSION_REVOKED' })
  assert.throws(() => selectWorkflowExtension(extensions, selector, 'execution'), { code: 'EXTENSION_REVOKED' })
  rmSync(join(item.path, 'payload'), { recursive: true })
  const audit = auditWorkflowExtension(extensions, item.binding.snapshot_id)
  assert.deepEqual(Object.keys(audit).sort(), ['checkpoint', 'executable', 'extensionId', 'keyFingerprint',
    'manifestSha256', 'mode', 'pluginDigest', 'reviewDigest', 'revoked', 'snapshotId', 'trustDomain', 'version'])
  assert.equal(audit.revoked, true)
  assert.equal(audit.executable, false)
  assert.ok(Object.isFrozen(audit) && Object.isFrozen(audit.checkpoint))
})
