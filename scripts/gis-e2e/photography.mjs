/** Deploy pinned photo samples and compare persisted results with their native publications. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {gisCapability} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import profiles from './g7-inputs.json' with {type:'json'}

const digest = data => createHash('sha256').update(data).digest('hex')
function inputs(id,args) {
  const dataset = profiles[id]
  if (id === 'photo-camera') return args.images.map(({path}) => {
    const image = profiles['ext-opendronemap'].images.find(item=>item.path===path)
    assert(image)
    return image
  })
  if (id === 'photo-quality') return Object.entries(dataset.sha256s).map(([file,sha256])=>({path:dataset.path+'/'+file,sha256}))
  return [...dataset.images,...Object.values(dataset.model ?? {})]
}

export async function photoHost(workspaceRoot,rows) {
  assert.equal(rows.length,1)
  const [{name,args}] = rows[0].tools
  const id = gisCapability(name).id.slice(4)
  const source = resolve(process.env.GIS_G7_INPUTS)
  for (const {path,sha256} of inputs(id,args)) {
    const file = join(workspaceRoot,path)
    const data = await readFile(join(source,path))
    assert.equal(digest(data),sha256)
    await mkdir(dirname(file),{recursive:true})
    await writeFile(file,data,{flag:'wx'})
  }
  const options = {workspaceRoot}
  if (id === 'photo-camera') Object.assign(options,{python:'/usr/bin/python3',executable:'/usr/bin/exiftool',
    backendVersion:'13.50',executableSha256:'be0ffe684ac97142c1d58f77b86bf0c8c6a9a749f75f0ba7e86d3b0639ac2e9a'})
  else if (id === 'photo-quality') options.inputs = [profiles[id]]
  else {
    options.datasets = [profiles[id]]
    if (id !== 'photo-ortho') options.runtimeRoot = resolve(id==='ext-opendronemap'?process.env.GIS_ODM_RUNTIME:process.env.GIS_G7_WHEELS)
  }
  return {config:{[id]:options}}
}

export async function readPhoto(root,record,receipt,text,file) {
  const {name,args,plugin,callId} = record
  const expected = inputs(plugin.slice(4),args)
  if (name === 'photo.camera.inspect') {
    assert.equal(receipt.images.length,expected.length)
    for (const [i,{source,image_id}] of receipt.images.entries()) {
      assert.equal(image_id,args.images[i].imageId)
      assert.deepEqual({path:source.path,sha256:source.sha256},expected[i])
      const data = await readFile(join(root,source.path))
      assert.equal(digest(data),source.sha256)
      assert.equal(data.length,source.bytes)
    }
    const path = 'runs/intake.json'
    await writeFile(join(root,path),text,{flag:'wx'})
    assert.deepEqual(await file(path,digest(text)),receipt)
    return path
  }
  const dir = args.output ?? 'runs/'+args.output_name
  const path = dir+'/receipt.json'
  assert.equal(receipt.receiptRef ?? receipt.receipt_ref,path)
  const doc = await file(path)
  assert.equal(doc.tool,name)
  assert.equal(doc.plugin,plugin)
  assert.equal(doc.session_id ?? doc.sessionId,receipt.workbench?.sessionId ?? record.sessionId)
  assert.equal(doc.call_id ?? doc.callId,callId)
  const sources = doc.inputs ?? Object.values(doc.input.files)
  assert.deepEqual(sources.map(({ref,sha256})=>({path:ref,sha256})),expected)
  const primary = name==='ext.opendronemap.inspect_dataset'?'dataset.json':'summary.json'
  const products = {
    'photo.quality.pose_audit':['summary.json','camera-centers.json'],
    'photo.match_features':['summary.json','tie-points.csv'],
    'photo.prepare_mvs':['summary.json',...profiles['photo-reconstruction'].images.map(i=>'images/'+i.path.split('/').at(-1)),
      ...['cameras','frames','images','points3D','rigs'].map(x=>'sparse/'+x+'.txt')],
    'ext.colmap.match_database':['summary.json','matches.db'],
    'ext.opendronemap.inspect_dataset':['dataset.json'],
    'photo.ortho_process':['summary.json','mosaic.tif'],
  }
  assert.deepEqual(Object.keys(doc.outputs).sort(),products[name].sort())
  if (primary === 'dataset.json') {
    assert.equal(doc.execution.state,'completed')
    assert.equal(doc.execution.exit_code,0)
  } else assert.equal(doc.qc.structural ?? doc.qc.engineering,'PASS')
  const outputs = {}
  for (const [key,item] of Object.entries(doc.outputs)) {
    assert.match(item.sha256,/^[a-f0-9]{64}$/)
    assert(item.bytes>0)
    outputs[key] = await file(dir+'/'+key,item.sha256,item.bytes)
  }
  const {workbench,receiptVersion,verifiedFacts,deliveryCard,...native} = receipt
  if (primary === 'dataset.json') {
    const {images,qc,...summary} = outputs[primary]
    assert.equal(qc.structural,'PASS')
    assert.equal(images.length,native.image_count)
    assert.equal(images.reduce((n,x)=>n+x.width*x.height,0),native.total_pixels)
    assert.deepEqual(summary,native)
  } else if (name === 'ext.colmap.match_database') {
    const {images,...summary} = outputs[primary]
    assert.deepEqual(summary,native)
    assert.deepEqual(images.map(i=>i.name),doc.inputs.map(i=>i.name))
    assert.equal(images.length,native.image_count)
    assert.equal(images.reduce((sum,i)=>sum+i.keypoints,0),native.keypoints)
    assert.deepEqual(outputs['matches.db'],{images,verified_pairs:native.verified_pairs,inliers:native.inliers})
  } else assert.deepEqual(outputs[primary],native)
  return dir+'/'+primary
}
