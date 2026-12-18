/** One engine per deployment. Only the PostGIS database role outlives a query worker. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {gisCapability} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

const elevation = '5b0b40ba345ebd294064635b63d6db087f6080056bd14a13143c63a2ef09c930'
const areas = 'd13f01211f809dc18cbbce578501841c318bf5b5ec3d044e4bdf684aa8930b51'
const points = 'e1f9ea354176d8bc2a9cfc870cca4adbe30e345f5706a56415dcc400aa5ccdd0'
const grass = {
  grass:'f35c80885845cf2c6b68e0636242ee442732ad3375abcad2e776db622389dbdb',
  region:'93520053905721c833071262c2bd27749083728b0fc7fc475a50759e0426ae14',
  projection:'6bd7813c7477a019e0a19305546c90bb2c2163f553438f315d487a8c1f1cf7b7',
  environment:'0bd18eeb3fb1de41124228f9afc2fd03becf39541748ca51f2a787ffcaa90d2a',
  import:'5e0e1f6d21450e824d0580b7ca6dd9625aa6fd4cc4589ae09ecfe0edb741b500',
  neighbors:'684c53bdf10202166dc7c464b05f0b5e13b825b331d456924b19f1e307f01cec',
  export:'1dc4f79859f9fe710fc704a9fb7b846b2fef146ba6a393a1037b8f8618947cef',
}
const saga = {
  binary:'42f52bba8c1f5d4bfa1e27ae4158e0b9fe2ea5d74f02239274e597d433371025',
  api:'cc441f95eb9ca5b923fd0a1541f32732f9de409e8db88ef9dae0c7c0c95b9a75',
  module:'e832f47be1517f6682987deee691ea185466188e2f6f3e04a21da3305678ff20',
}

/** Provision one pinned input and the selected native backend for an isolated table row. */
export async function engineHost(workspaceRoot,lane,rows) {
  assert.equal(rows.length,1)
  const {name}=rows[0].tools[0]
  const id=gisCapability(name).id.slice(4)
  const local=['ext-grass-gis','spatial-db'].includes(id)
  assert.equal(process.env.GIS_SANDBOX_MODE,local?'L1_BWRAP':'L1_OCI')
  if (!local) {
    assert.equal(process.env.GIS_OCI_ENGINE ?? 'docker','docker')
    const [image,prefix]=id==='ext-saga-gis'?['gis-oci-saga:v7','8ba94da4d948']:['gis-oci-cpu:v7','30aa7e485be7']
    const digest=execFileSync('docker',['image','inspect','--format={{.Id}}',image],{encoding:'utf8'}).trim()
    assert(digest.startsWith('sha256:'+prefix))
  }
  const sessionIds=new Map([[rows[0].id,randomUUID()]])
  const options={workspaceRoot}
  if (id==='ext-postgis') {
    const {GIS_G6_ADMIN:admin,GIS_G6_OID:oid}=process.env
    assert.match(admin,/^[a-f0-9]{64}$/)
    Object.assign(options,{socketPath:'container:'+admin+'/.s.PGSQL.5432',connectionRef:'local',datasetRef:'points',
      datasetRevision:'wp3-3a',datasetSha256:points,relationOid:Number(oid)})
  } else {
    const spatial=id==='spatial-db'
    const path=spatial?'areas.gpkg':'usgs-3dep.tif'
    const sha256=spatial?areas:elevation
    const data=await readFile(resolve(process.env.GIS_G6_INPUTS,path))
    assert.equal(createHash('sha256').update(data).digest('hex'),sha256)
    if (spatial) {
      await writeFile(join(lane,path),data,{flag:'wx',mode:0o400})
      const catalog=join(lane,'catalog.json')
      const approved={path,sha256,revision:'areas-v1',sessionIds:[...sessionIds.values()],
        layers:{areas:{table:'areas',primaryKey:'fid',columns:{code:'text',score:'real'}}}}
      await writeFile(catalog,JSON.stringify({version:1,root:lane,datasets:{approved}}),{flag:'wx',mode:0o400})
      Object.assign(options,{python:'/usr/bin/python3',catalog,runtimeRoot:lane,timeoutMs:30000})
    } else {
      await writeFile(join(workspaceRoot,path),data,{flag:'wx',mode:0o400})
      options.datasets=[{path,sha256,source:'USGS 3D Elevation Program, The National Map'}]
      switch (id) {
        case 'ext-grass-gis': options.backendHashes=grass; break
        case 'ext-saga-gis': Object.assign(options,{backendRoot:'/saga',backendHashes:saga}); break
        case 'ext-otb': options.backendRoot='/otb'; break
        case 'ext-whitebox': Object.assign(options,{backendBinary:'/wbt/bin/whitebox_tools',
          backendSha256:'79333dbfb23a7b0eb5e97d948098159727d0bfbf50da4449a135857f2477b3d6'}); break
        default: throw new Error('Unknown G6 engine')
      }
    }
  }
  return {config:{[id]:options},sessionIds}
}

/** Bind the native summary and its artifact to the same call and approved source. */
export async function readEngine(record,receipt,file) {
  const {workbench,verifiedFacts,receiptVersion,deliveryCard,...native}=receipt
  const {args}=record
  if (record.name==='gis_spatial_db.query') {
    const {artifact,...summary}=native
    assert.equal(artifact.path,args.output)
    assert.equal(summary.source.sourceHash,areas)
    assert.deepEqual(await file(artifact.path,artifact.sha256,artifact.sizeBytes),summary)
    return artifact.path
  }
  const {output,outputSha256,receipt:path,receiptSha256,...summary}=native
  const postgis=record.name==='gis_ext_postgis.query'
  const folder='runs/'+(postgis?args.output:args.outputDir)+'/'
  assert.equal(path,folder+'receipt.json')
  assert.equal(output,folder+(postgis?'matches.json':'filtered.tif'))
  const doc=await file(path,receiptSha256)
  assert.equal(doc.plugin,workbench.plugin)
  for (const [key,value] of Object.entries(summary)) assert.deepEqual(doc[key],value)
  assert.equal(doc.artifact.sha256,outputSha256)
  assert.equal(folder+doc.artifact.path,output)
  const result=await file(output,outputSha256,doc.artifact.sizeBytes)
  if (postgis) {
    assert.equal(doc.orderedPointsSha256,points)
    assert.equal(doc.snapshot.rollbackConfirmed,true)
    for (const key of ['matchedIds','returnedCount','truncated']) assert.deepEqual(result[key],summary[key])
  } else {
    assert.equal(doc.input.sha256,elevation)
    assert.equal(doc.input.path,args.input)
    assert.equal(doc.execution.processExitConfirmed,true)
    assert.equal(result.cells,summary.validCells)
  }
  return output
}
