import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runProfile } from '../../../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../../boot/app-boot/lib/index.js'
import { SessionId } from '../../../core/session/lib/index.js'
import { projectToolSchema } from '../../../core/tools/lib/index.js'
import { toolSchemaSha256 } from '../../agent-tool-discovery/lib/index.js'
import { planningToolSchemaSha256 } from '../lib/index.js'

const geoPackage = 'geo-package'
const signal = new AbortController().signal
const selection = { provider: 'gis-offline', model: 'gis-offline' }
const receipt = { receiptSchema: 'gis-tool-result/v1', qc: ['readback'] }
const save = process.env.GIS_PLANNING_COMPAT_MATRIX

function compatibility(declaration) {
  const { properties = {}, required = [] } = declaration.parameters
  const fields = Object.entries(properties).filter(([, rule]) =>
    !['boolean', 'integer', 'number', 'string', 'null'].includes(rule.type)).map(([field]) => field)
  const requiredExtensions = fields.filter(field => required.includes(field))
  return { name: declaration.name, schemaSha256: planningToolSchemaSha256(declaration), scalarOnly: fields.length === 0, requiredExtensions, optionalExtensions: fields.filter(field => !required.includes(field)) }
}

test('mounted profiles expose Host planning and validate the scalar reprojection and simplification chain', async t => {
  const work = await mkdtemp(join(tmpdir(), 'gis-mounted-planning-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const matrix = {}
  for (const [profile, count] of [['gis-core', 25], ['gis-terrain-hydro', 22]]) {
    await t.test(profile, async () => {
      const previous = [process.env.GIS_WORKSPACE_ROOT, process.env.DSH_HOME]
      process.env.GIS_WORKSPACE_ROOT = work
      process.env.DSH_HOME = join(work, profile)
      let ctx
      let handle
      try {
        ;({ ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles: [],
          args: ['--port', '0', '--no-open'] }))
        handle = await ctx.agents.create({
          sessionId: SessionId('gis-mounted-planning'),
          meta: { cwd: work },
          agentOptions: selection,
          setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
        })
        const agent = handle.agent
        const resolve = () => ctx.tools.resolve({ agent, modelSelection: selection, signal })
        const admission = await resolve()
        try {
          const definitions = ctx.tools.definitions(agent, admission)
          const declarations = definitions.map(def => projectToolSchema(def, false))
          assert.equal(declarations.length, count)
          assert.equal(declarations.some(item => /planning/u.test(item.name)), false)
          assert.equal(typeof ctx.gisAgentPlanning.prepare, 'function')
          matrix[profile] = declarations.map(compatibility).sort((a, b) => a.name.localeCompare(b.name))
          if (profile !== 'gis-core') return
          const project = name => declarations.find(item => item.name === name)
          const reference = name => {
            const declaration = project(name)
            assert.ok(declaration, name)
            const schemaSha256 = planningToolSchemaSha256(declaration)
            assert.equal(schemaSha256, toolSchemaSha256(declaration))
            return { name, schemaSha256 }
          }
          const reproject = reference('vector.reproject')
          const simplify = reference('vector.geometry.simplify')
          const cards = (toolSet, capability) => ctx.gisAgentToolDiscovery.discover(agent, toolSet, {
            domain: 'vector', capability, inputKind: geoPackage, outputKind: geoPackage, inputFields: ['input'],
          }, signal)
          for (const [reference, capability] of [[reproject, 'reprojection'], [simplify, 'simplification']]) {
            const result = cards(admission, capability)
            assert.equal(result.status, 'MATCHES')
            assert.deepEqual(result.candidates.map(({ name, schemaSha256 }) => ({ name, schemaSha256 })), [reference])
          }
          const draft = {
            schemaVersion: 1, planId: 'project-then-simplify', goal: 'Simplify geometry at a specified metre tolerance.',
            artifacts: [{ id: 'source', kind: geoPackage, sha256: '1'.repeat(64) }],
            steps: [{
              id: 'simplify', tool: simplify,
              bindings: [{ parameter: 'input', kind: geoPackage, from: { type: 'step-output', stepId: 'reproject', outputId: 'projected' } }],
              literals: [{ parameter: 'layer', value: 'parcels' }, { parameter: 'output', value: 'simplified.gpkg' },
                { parameter: 'tolerance', value: 2, unit: 'metre' }, { parameter: 'unit', value: 'metre' },
                { parameter: 'preserveTopology', value: true }],
              outputs: [{ id: 'simplified', kind: geoPackage }], completion: receipt,
            }, {
              id: 'reproject', tool: reproject,
              bindings: [{ parameter: 'input', kind: geoPackage, from: { type: 'artifact', artifactId: 'source' } }],
              literals: [{ parameter: 'layer', value: 'parcels' }, { parameter: 'output', value: 'projected.gpkg' },
                { parameter: 'targetCrs', value: 'EPSG:32654' }],
              outputs: [{ id: 'projected', kind: geoPackage }], completion: receipt,
            }],
          }
          const prepare = (toolSet, input) => ctx.gisAgentPlanning.prepare(agent, toolSet, input, signal)
          const result = prepare(admission, draft)
          assert.equal(result.status, 'READY_FOR_AGENT', JSON.stringify(result.steps))
          assert.deepEqual(result.order, ['reproject', 'simplify'])
          assert.deepEqual(result.steps[1].dependsOn, ['reproject'])
          const invalid = structuredClone(draft)
          invalid.steps[0].literals.find(item => item.parameter === 'preserveTopology').value = 'true'
          assert.deepEqual(prepare(admission, invalid).steps[1].blockers,
            [{ code: 'PARAMETER_MISMATCH', parameter: 'preserveTopology' }])
          const definition = definitions.find(item => item.name === reproject.name)
          for (const change of [{ description: definition.description + ' Changed.' },
            { parameters: { ...definition.parameters, targetCrs: { type: 'integer', required: true } } }]) {
            const undo = agent.ctx.tools.register({ ...definition, ...change })
            const updated = await resolve()
            try {
              const current = ctx.tools.definitions(agent, updated).find(item => item.name === reproject.name)
              assert.notEqual(toolSchemaSha256(projectToolSchema(current, false)), reproject.schemaSha256)
              assert.equal(cards(updated, 'reprojection').status, 'NO_ADMITTED_MATCH')
              assert.equal(cards(updated, 'simplification').status, 'MATCHES')
              const changed = prepare(updated, draft)
              assert.deepEqual(changed.steps[0].blockers, [{ code: 'SCHEMA_CHANGED' }])
              assert.deepEqual(changed.steps[1].blockers, [{ code: 'DEPENDENCY_BLOCKED', upstreamStepId: 'reproject' }])
            } finally {
              updated.dispose()
              undo()
            }
          }
        } finally {
          admission.dispose()
        }
      } finally {
        await handle?.dispose()
        await ctx?.fiber.dispose()
        for (const [i, key] of ['GIS_WORKSPACE_ROOT', 'DSH_HOME'].entries()) {
          if (previous[i] === undefined) delete process.env[key]
          else process.env[key] = previous[i]
        }
      }
    })
  }
  if (save) await writeFile(save, JSON.stringify({ schemaVersion: 1, profiles: matrix }, null, 2) + '\n')
})
