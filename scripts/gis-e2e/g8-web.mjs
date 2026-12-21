/** Drive the real GIS Web profile with loopback authentication and an in-page directory picker. */
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {deploymentEnv,isolateLiveHost,liveEvidenceRoot,liveOptions} from './live-host.mjs'
import {save,sha} from './g8-host.mjs'

/**
 * @param root - Private evidence directory.
 * @param auth - Local proxy grant and verified release paths from the isolated launcher.
 * @returns Web command and allowlisted instance environment.
 */
export function webLaunch(root,auth) {
  const ws = join(root,'work')
  const {PATH,HOME} = process.env
  const env = {PATH,HOME,...deploymentEnv(auth.deployment ?? {}),DSH_HOME:join(root,'home'),DSH_TELEMETRY_DISABLED:'1',
    DSH_FS_READ_ROOTS:ws,GIS_WORKSPACE_ROOT:ws,GIS_SANDBOX_MODE:'L1_BWRAP',
    GIS_SESSION_TOKEN:auth.token,DEEPSEEK_BASE_URL:'http://127.0.0.1:'+auth.port}
  const runtime = auth.runtime ?? resolve(import.meta.dirname,'../..')
  const bridge = auth.runtime ? 'lib/bridge.js' : 'lib/types/bridge.js'
  const args = ['--no-global-search-paths','--import',join(runtime,'packages/gis/launcher-core',bridge),
    join(runtime,'apps/cli/lib/bin.js'),'--profile','gis-core',
    ...(auth.runtime ? ['--patch',join(root,'packs.yml')] : []),
    '--patch',resolve('apps/web/tests/pin-browse-picker.overlay.yml'),'--patch',join(root,'overlay.json'),
    '--host','127.0.0.1','--no-open','--port','0']
  return {args,env,ws}
}

/** @param attempts - Ordered provider exchanges. @returns Tool calls with a successful result in a later request. */
export function executedTools(attempts) {
  const calls = new Set(), completed = new Set()
  for (const attempt of attempts) {
    for (const id of attempt.results) if (calls.has(id)) completed.add(id)
    for (const id of attempt.calls) if (id) calls.add(id)
  }
  return [...completed]
}

async function runWeb(root,host,enableTools,webExit) {
  const {chromium} = createRequire(resolve('apps/web/package.json'))('playwright')
  const {args,env,ws} = webLaunch(root,host.auth)
  const store = (file,data)=>save(join(root,file+'.json'),data)
  const features = [1,2,3].map(id=>({type:'Feature',id,geometry:{type:'Point',coordinates:[116+id/10,39+id/10]},
    properties:{site:'Station-'+id,samples:10+id}}))
  save(join(ws,'stations.geojson'),{type:'FeatureCollection',features})
  const hash = sha(readFileSync(join(ws,'stations.geojson')))
  store('overlay',[{id:'llm-deepseek',config:{apiKeyEnv:'GIS_SESSION_TOKEN',baseURL:env.DEEPSEEK_BASE_URL}},
    ...['llm-deepseek-account','llm-pi-ai'].map(id=>({id,disabled:true})),
    {id:'sandbox-policy',config:{mode:'workspace-write',workspaceRoot:ws}},{id:'fs-sandbox',config:{cwd:ws}}])
  const child = spawn(process.execPath,args,{env,cwd:ws,stdio:'pipe'})
  const exit = once(child,'exit')
  let output = '',browser,page
  for (const stream of [child.stdout,child.stderr]) stream.on('data',data=>{output+=data})
  try {
    for (let i=0;i<300 && !output.includes('?token=') && child.exitCode===null;i++) await delay(100)
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
    assert(url,'Host startup failed')
    store('auth',{port:Number(new URL(url).port),proxyPort:Number(new URL(env.DEEPSEEK_BASE_URL).port),pid:child.pid})
    browser = await chromium.launch({env:{PATH:process.env.PATH,HOME:process.env.HOME},executablePath:'/usr/bin/chromium-browser',args:['--disable-background-networking','--disable-dev-shm-usage','--disable-sync']})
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
    let intent
    if (!enableTools) {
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
      intent = mint.request().postDataJSON().payload.args.intent
      assert((await mint.json()).result.value.ok)
      assert.equal(intent.sha256,hash)
      assert.deepEqual(intent.fids,['2'])
      store('selection',intent)
      await page.getByText('已添加到输入框',{exact:true}).waitFor()
    }
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    const prompt = enableTools
      ? process.env.GIS_E2E_PROMPT?.trim() || '请使用工作区工具核实 stations.geojson 的文件大小和 SHA-256 摘要。'
      : '只读取本轮附加的 GIS 预览选择数据。不要调用工具，只输出所选要素的 fid 和 samples 两个整数构成的 JSON 对象，键名 fid 和 samples。禁止解释和 Markdown。'
    await composer.click()
    await page.keyboard.insertText(prompt)
    await snap(enableTools ? 'prompt' : 'attached')
    await composer.press('Enter')
    let attempts
    for (let i=0;i<(enableTools ? 1200 : 240);i++) {
      const status = await host.send({})
      if (status.attempts) {
        attempts = status.attempts
        break
      }
      await delay(500)
    }
    assert(attempts,'No completed model turn')
    if (enableTools) {
      const completed = executedTools(attempts)
      assert(completed.length,'No successful tool result')
      store('facts',{completed,browser:browser.version()})
    } else {
      const response = attempts.find(a=>a.selection)
      assert(response?.workspace?.includes('stations.geojson') && response.selection.includes('Station-2'))
      const observed = JSON.parse(response.text)
      const facts = {fid:2,samples:features[1].properties.samples}
      assert.deepEqual(observed,facts)
      store('facts',{hash,intent,facts,observed,zeroDeviation:true,browser:browser.version()})
    }
    await delay(750)
    await snap('answer')
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({path:join(root,'diagnosis.png')})
    console.error(error.code ?? error.name,error.stack.split('\n').find(s=>s.includes('g8-web.mjs')),child.exitCode)
    process.exitCode = 1
  } finally {
    try { await browser?.close() }
    finally {
      child.stdin.end()
      if (child.exitCode===null) await Promise.race([exit,delay(10000,null,{ref:false}).then(()=>child.kill())])
      const [code,signal] = await exit
      Object.assign(webExit,{code,signal})
      assert.equal(code,0)
    }
  }
}

if (import.meta.main) {
  const root = liveEvidenceRoot()
  const openHost = isolateLiveHost()
  const flags = process.argv.slice(2)
  const {enableTools} = liveOptions(flags)
  mkdirSync(root,{mode:0o700})
  const host = await openHost(root,process.env.GIS_TEST_PACKS || '','web','deepseek-flash',flags)
  const webExit = {}
  try { await runWeb(root,host,enableTools,webExit) }
  finally { await host.close(webExit) }
}
