/** Catalog reconciliation and negative controls for the operator workflows. */
import assert from 'node:assert/strict'
import test from 'node:test'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import {repeatFacts} from './g8-host.mjs'
import {scaffold,validate} from '../gis-authoring/scaffold.mjs'

test('the four workflows cover every local service without inventing a tool definition',()=>{
  const expected = ['bundle-manifest','plugin-catalog','agent-context','data-preview','job-management',
    'agent-planning','agent-plugin-creation']
  assert.deepEqual(catalog.entries.find(e=>e.id==='gis-plugin-activation')?.tools,['gis_extension_run_operator'])
  assert.deepEqual(catalog.entries.filter(e=>!e.tools.length && e.id!=='gis-ext-earth-engine').map(e=>e.id).sort(),
    expected.map(id=>'gis-'+id).sort())
})
test('a summary must preserve exact counts without extra properties',async()=>{
  const facts = {resumed:2}
  const reply = data=>async()=>({requestId:'test',stop_reason:'end_turn',content:[{text:JSON.stringify(data)}]})
  assert((await repeatFacts(reply(facts),facts)).zeroDeviation)
  await assert.rejects(repeatFacts(reply({resumed:3}),facts))
  await assert.rejects(repeatFacts(reply({...facts,extra:0}),facts))
})
test('unreviewed source cannot enter the isolated candidate trial',()=>{
  const brief = {id:'user-station-box',kind:'js',requirement:'WGS84 bbox'}
  const files = scaffold(brief)
  validate(brief,files)
  assert.throws(()=>validate(brief,{...files,'src/index.js':'export const name = "other"'}),/CONTRACT_MISMATCH/)
})
