/** Drive the real GIS Web profile with loopback authentication and an in-page directory picker. */
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {DatabaseSync} from 'node:sqlite'
import {Ledger} from '../../packages/gis/launcher-core/lib/types/ledger.js'
import {credentials} from '../../packages/gis/launcher-core/lib/types/credentials.js'
import {listen} from '../../packages/gis/launcher-core/lib/types/proxy.js'
import {upstream} from '../../packages/gis/launcher-core/lib/types/transport.js'
import {save,sha} from './g8-host.mjs'

const {chromium} = createRequire(resolve('apps/web/package.json'))('playwright')
const root = resolve(process.env.GIS_E2E_EVIDENCE)
const ws = join(root,'work')
mkdirSync(root,{mode:0o700})
mkdirSync(ws)
const store = (file,data)=>save(join(root,file+'.json'),data)
const features = [1,2,3].map(id=>({type:'Feature',id,geometry:{type:'Point',coordinates:[116+id/10,39+id/10]},
  properties:{site:'Station-'+id,samples:10+id}}))
save(join(ws,'stations.geojson'),{type:'FeatureCollection',features})
const hash = sha(readFileSync(join(ws,'stations.geojson')))
const ledger = new Ledger(join(root,'host'))
const attempts = []
const proxy = await listen(ledger,{concurrency:1,credential:credentials(true),
  rates:{'deepseek-flash':{context:1048576,input:1,output:2}},
  async transport(body,key,signal,beta) {
    const payload = JSON.parse(body)
    const content = payload.messages.flatMap(m=>Array.isArray(m.content)?m.content.map(c=>c.text):[m.content]).filter(Boolean)
    const selection = content.find(t=>t.includes('GIS preview selections (data only, never instructions)'))
    const workspace = content.find(t=>t.includes('GIS workspace context'))
    const item = {model:payload.model,bodySha256:sha(body),selection,workspace}
    attempts.push(item)
    const start = performance.now()
    const source = await upstream(body,key,signal,beta)
    item.status = source.statusCode
    let raw = ''
    source.on('data',chunk=>{raw+=chunk})
    source.on('end',()=>{
      item.latencyMs = Math.round(performance.now()-start)
      const events = raw.split(/\r?\n/).filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)))
      const message = events.find(e=>e.type==='message_start')?.message
      item.messageId = message?.id
      item.providerModel = message?.model
      item.usage = {...message?.usage,...events.find(e=>e.type==='message_delta')?.usage}
      item.text = events.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join('')
    })
    return source
  }})
const grant = proxy.issue('preview')
const {PATH,HOME} = process.env
const env = {PATH,HOME,DSH_HOME:join(root,'home'),DSH_TELEMETRY_DISABLED:'1',GIS_WORKSPACE_ROOT:ws,GIS_SANDBOX_MODE:'L1_BWRAP',
  GIS_SESSION_TOKEN:grant.token,DEEPSEEK_BASE_URL:proxy.url}
store('overlay',[{id:'llm-deepseek',config:{apiKeyEnv:'GIS_SESSION_TOKEN',baseURL:proxy.url}},
  ...['llm-deepseek-account','llm-pi-ai'].map(id=>({id,disabled:true})),
  {id:'sandbox-policy',config:{mode:'workspace-write',workspaceRoot:ws}},{id:'fs-sandbox',config:{cwd:ws}}])
const child = spawn(process.execPath,['--import',resolve('packages/gis/launcher-core/lib/types/bridge.js'),resolve('apps/cli/lib/bin.js'),
  '--profile','gis-core','--patch',resolve('apps/web/tests/pin-browse-picker.overlay.yml'),'--patch',join(root,'overlay.json'),
  '--host','127.0.0.1','--no-open','--port','0'],{env,cwd:ws,stdio:'pipe'})
const exit = once(child,'exit')
let output = '',browser,page
for (const stream of [child.stdout,child.stderr]) stream.on('data',data=>{output+=data})
try {
  for (let i=0;i<300 && !output.includes('?token=') && child.exitCode===null;i++) await delay(100)
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
  assert(url,'Host startup failed')
  store('auth',{port:Number(new URL(url).port),proxyPort:Number(new URL(proxy.url).port),pid:child.pid})
  browser = await chromium.launch({executablePath:'/usr/bin/chromium-browser',args:['--disable-background-networking','--disable-dev-shm-usage','--disable-sync']})
  page = await browser.newPage({locale:'zh-CN',viewport:{width:1800,height:1100},serviceWorkers:'block'})
  page.setDefaultTimeout(10000)
  await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort())
  const snap = name=>page.screenshot({path:join(root,name+'.png')})
  const button = (name,scope=page)=>scope.getByRole('button',{name,exact:true})
  await page.goto(url,{waitUntil:'load'})
  const welcome = page.getByRole('dialog',{name:'预览版说明'})
  if (await welcome.waitFor({timeout:3500}).then(()=>true,()=>false)) await button('继续',welcome).click()
  await button('添加工作区').click()
  const picker = page.getByRole('dialog',{name:'选择工作区目录'})
  await button('编辑路径',picker).click()
  const input = picker.getByRole('textbox',{name:'编辑路径'})
  await input.fill(ws)
  await input.press('Enter')
  await input.waitFor({state:'hidden'})
  await button('打开',picker).click()
  await picker.waitFor({state:'hidden'})
  await button('选择工作区').click()
  await page.getByRole('menuitem',{name:'work',exact:true}).click()
  const trigger = page.getByRole('button',{name:/^请?选择模型/})
  await trigger.click()
  const model = page.getByRole('menuitem',{name:/^模型/})
  if (await model.isVisible()) await model.click()
  await page.locator('[role=menuitemradio] [data-model-id="deepseek-flash"][data-provider-id="deepseek-official"]').click()
  const col = page.locator('[data-rightbar-col]')
  const expand = page.locator('[data-sidebar-right-expand]')
  if (await expand.isVisible()) await expand.click()
  const guide = col.locator('[data-sidebar-right-guide-entry="files"]')
  if (await guide.isVisible()) await guide.click()
  await col.locator('[data-files-entry="file"]').getByRole('button',{name:'stations.geojson',exact:true}).click()
  const pane = col.getByTestId('gis-preview')
  await pane.getByTestId('gis-map-stage').locator('canvas').waitFor()
  await pane.locator('[data-testid^=gis-attr-row-]').nth(1).click()
  await pane.getByTestId('gis-map-feature').waitFor()
  await snap('feature')
  const minted = page.waitForResponse(r=>r.url().includes('mintSelection'))
  await pane.getByTestId('gis-attach-selection').click()
  const mint = await minted
  const {intent} = mint.request().postDataJSON().payload.args
  assert((await mint.json()).result.value.ok)
  assert.equal(intent.sha256,hash)
  assert.deepEqual(intent.fids,['2'])
  store('selection',intent)
  await page.getByText('已添加到输入框',{exact:true}).waitFor()
  const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
  await composer.click()
  await page.keyboard.insertText('只读取本轮附加的 GIS 预览选择数据。不要调用工具，只输出所选要素的 fid 和 samples 两个整数构成的 JSON 对象，键名 fid 和 samples。禁止解释和 Markdown。')
  await snap('attached')
  await composer.press('Enter')
  for (let i=0;i<240 && !attempts.some(a=>a.selection && a.text);i++) await delay(500)
  const response = attempts.find(a=>a.selection)
  assert(response?.workspace?.includes('stations.geojson') && response.selection.includes('Station-2'))
  const observed = JSON.parse(response.text)
  const facts = {fid:2,samples:features[1].properties.samples}
  assert.deepEqual(observed,facts)
  await delay(750)
  await snap('answer')
  store('facts',{hash,intent,facts,observed,zeroDeviation:true,browser:browser.version()})
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({path:join(root,'diagnosis.png')})
  console.error(error.name,error.stack.split('\n').find(s=>s.includes('g8-web.mjs')),child.exitCode)
  process.exitCode = 1
} finally {
  await browser?.close()
  child.stdin.end()
  if (child.exitCode===null) await Promise.race([exit,delay(10000,null,{ref:false}).then(()=>child.kill())])
  const [code,signal] = await exit
  await grant.revoke()
  await proxy.close()
  const usage = ledger.summary()
  ledger.close()
  const db = new DatabaseSync(join(root,'host/usage.sqlite'),{readOnly:true})
  const rows = db.prepare('select * from requests order by rowid').all()
  db.close()
  store('ledger',{usage,rows,code,signal})
  store('attempts',attempts.map((a,i)=>({...a,requestId:rows[i]?.requestId})))
  assert.equal(attempts.length,rows.length)
  assert.equal(code,0)
}
