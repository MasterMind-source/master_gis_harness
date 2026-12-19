/** Offline replay of native analytical tools, including every declared output member. */
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import assert from 'node:assert/strict'
import table from './g2.json' with {type:'json'}
import {mockModel,runTable} from './table-runner.mjs'
import {smokeHost} from './smoke-host.mjs'

const groups = [['idw'],['weights','moran'],['prepare','infer','model','validate','residual'],['events'],['cube'],['tracks'],
  ['build','route','access']]
for (const ids of groups) {
  const network = ids.includes('build')
  const enabled = network ? process.env.GIS_SANDBOX_MODE==='L1_BWRAP' && process.env.GIS_NETWORK_RUNTIME
    : process.env.GIS_SANDBOX_MODE==='L1_OCI'
  test('isolated analytical sessions for '+ids.join(', '),{skip:!enabled},async()=>{
    const rows = table.filter(r=>ids.includes(r.id))
    const reports = await runTable(rows,mockModel,(lane,after)=>smokeHost(lane,after,undefined,rows))
    assert.deepEqual(reports.map(r=>r.id),ids)
    assert.equal(new Set(reports.map(r=>r.sessionId)).size,ids.length)
    for (const row of reports) {
      const [record] = row.records
      assert(row.passed && record.zeroDeviation,row.id+' '+(row.failure ?? record.failure))
      assert.equal(row.requests.length,2)
      assert.equal(record.receiptVersion,'gis.receipt.v2')
      if (row.id==='cube') {
        assert.equal(record.readback.valid,22)
        const qa = record.members.find(m=>m.output.path==='runs/cube/qa.tif')
        assert.equal(qa.readback.epsg,32650)
        assert.deepEqual(qa.readback.sums,[24,20,2,2,24,20,2,2])
      }
      if (row.id==='access') assert.deepEqual(record.readback.thresholds.map(t=>t.reachable_node_count),[2,4,5])
    }
  })
}
