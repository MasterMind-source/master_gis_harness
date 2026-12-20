import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import catalog, { directoryAliases } from '../../plugin-catalog/src/catalog.generated.ts'
import { compileGisWorkflowV2 } from '../../agent-planning/src/workflow-v2.ts'
import { lookupWorkflowToolContract, workflowToolContractSchema } from '../../agent-planning/src/workflow-contracts.ts'
import { estimateResources } from '../../sandbox-runner/src/resource-broker.ts'

const directories = [
  'agent-tool-discovery', 'coordinate', 'data-workspace', 'hydro-terrainflow', 'hydro-watershed', 'io-convert',
  'metadata-index', 'pointcloud-io', 'project-session', 'provenance-evidence', 'raster-algebra',
  'raster-classification', 'raster-grid', 'raster-io', 'raster-statistics', 'rs-classification', 'rs-quality',
  'schema-clean', 'spatial-join', 'temporal-query', 'terrain-surface-model', 'terrain-visibility', 'trajectory',
  'vector-geometry', 'vector-overlay', 'vector-topology',
]
const manifests = new Map(directories.map(directory => {
  const base = new URL('../../' + directory + '/', import.meta.url)
  return [directory, { base, manifest: JSON.parse(readFileSync(new URL('package.json', base), 'utf8')) }]
}))
const hardware = { cpu: { availableCores: 8, logicalCores: 8 }, ram: { availableMiB: 8192, totalMiB: 8192 } }
const contracts = Object.assign({}, ...[...manifests.values()].map(({ manifest }) => manifest.workflowContract))
const lookupToolContract = name => Object.hasOwn(contracts, name) ? contracts[name] : undefined
const workflow = (nodes, edges) => ({
  schemaVersion: 'gis-workflow.v2', workflowId: 'test-declarations', name: 'Test declarations', revision: 1,
  assetSnapshotDigest: 'none',
  budget: { maxWallClockSec: 60, maxCpuThreads: 1, maxRamMiB: 2048, allowGpu: false, maxNodes: 4, maxFanOutItems: 1 },
  nodes, edges,
})

for (const [directory, { base, manifest }] of manifests) {
  test(`${directory} declares the catalog's workflow tools and their non-training budgets`, () => {
    const pluginId = directoryAliases[directory] ?? 'gis-' + directory
    const { workflowContract, resourceBudget } = manifest
    const owner = catalog.entries.find(entry => entry.id === pluginId)
    assert.equal(owner?.packageName, manifest.name)
    assert.deepEqual(Object.keys(workflowContract).sort(), [...owner.tools].sort())
    assert.equal(resourceBudget.training, false)
    assert.equal(resourceBudget.allowGpu, false)
    assert.ok(['standard', 'raster_heavy', 'vector_heavy', 'pointcloud_3d'].includes(resourceBudget.workload))
    if (resourceBudget.execution === 'sandbox') {
      const { workload, cpuThreads, gdalCacheMiB } = resourceBudget
      const estimate = estimateResources(hardware, workload, { cpuThreads, gdalCacheMiB })
      assert.equal(estimate.cpuThreads, 1)
      assert.equal(estimate.gpu, undefined)
      const governance = `governance: { workload: '${workload}', cpuThreads: ${cpuThreads}` +
        (gdalCacheMiB === undefined ? ' }' : `, gdalCacheMiB: ${gdalCacheMiB} }`)
      const src = new URL('src/', base)
      assert.ok(readdirSync(src).some(filename => filename.endsWith('.ts')
        && readFileSync(new URL(filename, src), 'utf8').includes(governance)), 'native adapter must pass the declared budget')
    } else {
      assert.equal(resourceBudget.execution, 'host')
      assert.equal(resourceBudget.workload, 'standard')
      assert.equal(resourceBudget.cpuThreads, 1)
    }
    for (const [name, declaration] of Object.entries(workflowContract)) {
      const checked = workflowToolContractSchema.parse(declaration)
      assert.equal(checked.toolName, name)
      assert.equal(checked.resourceClass, resourceBudget.workload)
      for (const field of ['crsPolicy', 'unitPolicy']) {
        const incomplete = structuredClone(declaration)
        delete incomplete.outputs[0][field]
        assert.equal(workflowToolContractSchema.safeParse(incomplete).success, false)
      }
      const { authScope: _auth, ...withoutAuthority } = declaration
      assert.equal(workflowToolContractSchema.safeParse(withoutAuthority).success, false)
      const existing = lookupWorkflowToolContract(name)
      if (existing) assert.deepEqual(checked, existing)
    }
  })
}

test('flow bundle wiring requires a known projected metre CRS and declared authority', () => {
  const flow = {
    nodeId: 'flow', kind: 'tool', toolName: 'hydro.terrainflow', declaredCrs: 'EPSG:32650', declaredUnit: 'meter',
    params: { dem: 'dem.tif', output_dir: 'flow', vertical_unit_to_metre: 1 },
  }
  const basin = {
    nodeId: 'basin', kind: 'tool', toolName: 'hydro.watershed', declaredCrs: 'EPSG:32650', declaredUnit: 'meter',
    params: { outlet: { x: 500000, y: 5500000, crs: 'EPSG:32650' }, output_dir: 'basin', snap_max_distance_m: 30 },
  }
  const draft = workflow([flow, basin], [
    { edgeId: 'bundle', fromNodeId: 'flow', fromPort: 'output', toNodeId: 'basin', toPort: 'flow_bundle' },
  ])
  const undeclared = { ...draft, nodes: [{ ...flow, toolName: 'gis.undeclared' }], edges: [] }
  assert.throws(() => compileGisWorkflowV2(undeclared, { lookupToolContract }), { code: 'UNDECLARED_WORKFLOW_CONTRACT' })
  assert.equal(compileGisWorkflowV2(draft, { lookupToolContract }).nodePlans.length, 2)
  basin.declaredCrs = 'EPSG:4326'
  assert.throws(() => compileGisWorkflowV2(draft, { lookupToolContract }), { code: 'CRS_MISMATCH' })
})

test('workspace resolution binds the native DatasetRef field', () => {
  const draft = workflow([
    { kind: 'tool', nodeId: 'reference', toolName: 'workspace.reference', params: { path: 'survey.gpkg' } },
    { kind: 'tool', nodeId: 'resolve', toolName: 'workspace.resolve', params: {} },
  ], [{ edgeId: 'ref', fromNodeId: 'reference', fromPort: 'ref', toNodeId: 'resolve', toPort: 'ref' }])
  const plan = compileGisWorkflowV2(draft, { lookupToolContract })
  assert.equal(plan.nodePlans.find(node => node.node.nodeId === 'reference').outputs.ref.dataType, 'dataset-reference')
})
