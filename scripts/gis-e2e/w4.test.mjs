/** Keyless native session replay with real workers, authorized preview and ZIP publication. */
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import assert from 'node:assert/strict'
import { lstatSync } from 'node:fs'
import { usesOci } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { join } from 'node:path'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { mockModel, runTable } from './table-runner.mjs'
import { smokeHost } from './smoke-host.mjs'
import { matchesReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import table from './w4.json' with {type:'json'}

// Both cases boot the W4 profile. An explicit runtime must still pass preflight.
const skip = !usesOci() && process.env.GIS_REGRESSION_RUNTIME === undefined && !lstatSync('/opt/venvs/stat-regression', {throwIfNoEntry:false})
  && 'W4 requires the regression runtime. Set GIS_REGRESSION_RUNTIME or use L1_OCI.'

test('W4 executes all required calls with independent readback and matching usage', {skip}, async()=>{
  const reports = await runTable(table,mockModel,async (lane,after)=>{
    const host = await smokeHost(lane,after,undefined,table)
    const {ctx,root} = host
    const schemas = ctx.tools.schemas()
    for (const [pkg,name] of [['io-convert','model-schema.json'],['map-production','model-schema.snapshot.json'],
      ['raster-algebra','model-schema.json'],['stat-regression','model-schema.snapshot.json']]) {
      const saved = JSON.parse(await readFile(join(import.meta.dirname,'../../packages/gis',pkg,'tests',name),'utf8'))
      for (const item of [saved].flat()) {
        const actual = schemas.find(schema=>schema.name===item.name)
        if (['spatial.regression.prepare_from_samples','spatial.regression.validate'].includes(item.name) && !actual) continue
        assert.deepEqual(actual,item)
      }
    }
    const session = ctx.sessions.create(undefined,{meta:{cwd:root}})
    async function call(id,args) {
      const reply = await ctx.tools.execute({agent:{session,id:session.id,ctx},signal:AbortSignal.timeout(30000),
        calls:[{type:'tool-call',id,name:'gis_io_convert.batch',arguments:JSON.stringify(args)}]})
      return reply.results[0].result
    }
    const excel = {inputs:['assets/sites.xlsx'],output:'excel.gpkg',options:{longitude:'lon',latitude:'lat'}}
    const {value} = await call('excel',{composite:excel})
    assert(matchesReceiptV2(value))
    assert.deepEqual(value.readback,{crsEpsg:4326,featureCount:1,duplicatesRemoved:0})
    for (const [i,args] of [{composite:excel},{composite:{...excel,output:'../escape.gpkg'}},
      {composite:{...excel,options:{wkt:'absent'},output:'invalid.gpkg'}},{composite:excel,items:[]}].entries()) {
      assert((await call('invalid-'+i,args)).isError)
    }
    assert(!(await readdir(root)).some(n=>n.startsWith('.gis-task-') || n==='invalid.gpkg'))
    return host
  })
  if (process.env.GIS_E2E_REPORT) await writeFile(process.env.GIS_E2E_REPORT, JSON.stringify(reports,null,2)+'\n',{flag:'wx'})
  assert.equal(reports.length,4)
  for (const row of reports) {
    assert.equal(row.leakFree,true)
    assert.equal(row.records.length,3)
    assert.equal(row.requests.length,4)
    for (const record of row.records) {
      assert(record.passed, record.name+' '+record.failure+' '+record.errorCode)
      assert(record.invoked && record.requestId && record.usage.outputTokens > 0)
      assert.match(record.output.sha256,/^[a-f0-9]{64}$/)
      if (record.receipt === 'v2') assert(record.verifiedFacts.every(f=>record.deliveryCard.includes(f.name+'='+f.value)))
    }
    assert(row.passed)
  }
  const mixed = reports[3].records
  assert.deepEqual(mixed[2].readback.digests.slice(0,2), mixed.slice(0,2).map(r=>r.output.sha256))
  const [ingest,,delivery] = reports[0].records
  assert.equal(ingest.preview.sha256, delivery.readback.digest)
  assert.equal(reports[1].records[2].facts.columnHighHa,0.02)
  assert.equal(reports[2].records[2].facts.angularPass,false)
})

test('early completion, reused upstream IDs, argument drift and log leaks cannot pass', {skip}, async()=>{
  let workspace
  let index = 0
  const adapter = {...mockModel, async next(payload) {
    const response = await mockModel.next(payload)
    index++
    if (index === 3) {
      response.content[0].input.composite.output = 'unplanned.gpkg'
      return response
    }
    if (index === 4) await writeFile(join(workspace,'host.log'),mockModel.secrets[0])
    return {...response,requestId:'upstream-header',stop_reason:'end_turn',content:[{type:'text',text:'Done'}]}
  }}
  const rows = ['missing','duplicate','drift','leak'].map(id=>({...table[0],id}))
  const results = await runTable(rows,adapter,async (lane,after)=>{
    workspace = lane
    return smokeHost(lane,after,undefined,table)
  })
  assert.equal(results.length,4)
  assert(results.every(row=>!row.passed && row.records.length===3 && row.records.every(r=>!r.invoked && !r.passed)))
  assert.equal(results[0].requests[0].requestId,'upstream-header')
  assert.equal(results[0].requests[0].idSource,'header')
  assert.equal(results[1].failure,'DUPLICATE_REQUEST')
  assert.equal(results[2].failure,'UNEXPECTED_CALL')
  assert.equal(results[3].leakFree,false)
  assert(results[3].records.every(r=>r.failure==='SECRET'))
  assert(!JSON.stringify(results).includes(mockModel.secrets[0]))
  await assert.rejects(readdir(workspace),{code:'ENOENT'})
})
