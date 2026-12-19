/** Single-window instance editor. Live snapshots refresh runtime state without overwriting drafts. */
import { authorize, doctorCard, groups, invalid, send, usageCard,
  type Doctor, type Instance, type Mode, type PackOption, type Snapshot } from './model.ts'

function el(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing launcher element ' + id)
  return element
}
const button = (id: string) => el(id) as HTMLButtonElement
const input = el('id') as HTMLInputElement
const mode = el('mode') as HTMLSelectElement
const engine = el('engine') as HTMLSelectElement
const settings = el('settings') as HTMLFieldSetElement
const editor = el('packs') as HTMLFieldSetElement
const boxes = new Map<string, HTMLInputElement>()
let state: Snapshot | undefined
let current: string | null = null
let diagnosis: Doctor | undefined
let busy = false
let stale = false
let verified = ''
let generation = 0

const messages: Record<string, string> = {
  INVALID_INSTANCE: 'ID 用小写字母或数字开头，可含短横线和下划线，请避开设备名',
  DUPLICATE_ID: '此 ID 已存在，请使用其他名称',
  INVALID_SETTINGS: '请至少选择一个支持的整合包',
  DEVELOPER_GRANT_REQUIRED: '旗舰与开发包互斥。开发包需逐次确认',
  CHECK_RELEASE_PATHS: '请在 policy.json 中配置可信仓库、签名包目录和独立公钥',
  CHECK_LAUNCHER_PATHS: '请检查 Node.js、核心程序路径和私有目录后重启',
  CONFIGURE_TARIFF: '请在 policy.json 中配置模型费率后重启',
  CHECK_CLEANUP_LOG: '清理结果不确定。请检查实例日志和残留进程后重启',
  CHECK_SBOM_AND_COMPILER: '检查 Python 版本、包清单和编译器',
  WORKBENCH_FAILED: '工作台窗口无法打开，已停止实例。请检查系统 WebView',
  CLOSE_VIEW: '实例已停止，请手动关闭工作台窗口',
  INSTANCE_BUSY: '实例正在运行或清理失败，请检查状态和日志',
  USE_OCI: '此平台请选择 OCI',
  IPC_UNAVAILABLE: '与核心的连接已中断，操作结果未知。检查实例日志、私有目录和占用情况后重启',
  SIGNATURE_INVALID: '签名无效，请核对固定公钥和发布包',
  HASH_INVALID: '整合包摘要不匹配，请恢复可信发布包',
  PACK_SET_INVALID: '所选整合包不在完整签名集合内，请检查发布目录',
}

function part(tag: string, text: string, className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}

function confirmOnce(title: string, detail: string) {
  const dialog = document.querySelector('dialog')
  if (!dialog) throw new Error('Missing confirmation dialog')
  el('question').textContent = title
  el('warning').textContent = detail
  dialog.returnValue = 'cancel'
  return new Promise<boolean>((resolve) => {
    dialog.onclose = () => { resolve(dialog.returnValue === 'yes') }
    dialog.showModal()
  })
}

function draft(): Instance {
  return {
    id: current ?? input.value.trim(), mode: mode.value as Mode, engine: engine.value as Instance['engine'],
    packs: [...boxes].filter(([, box]) => box.checked).map(([id]) => id),
  }
}

function load(id: string | null) {
  const row = state?.instances.find(item => item.id === id)
  current = row?.id ?? null
  input.value = ''
  mode.value = row?.mode ?? (/Linux/.test(navigator.platform) ? 'native' : 'oci')
  engine.value = row?.engine ?? 'docker'
  const options = state?.packOptions ?? []
  const first = options.find(pack => pack.id === 'gis-pack-vector-data') ?? options.find(pack => pack.kind === 'core') ?? options.at(0)
  const choices = row?.packs ?? (first ? [first.id] : [])
  for (const [key, box] of boxes) box.checked = choices.includes(key)
  verified = ''
}

function controls() {
  const locked = busy || stale || !state
  const running = current !== null && state?.running.includes(current)
  const failed = current !== null && state?.cleanupFailed.includes(current)
  const saved = state?.instances.find(item => item.id === current)
  const unknown = saved?.packs.filter(id => !boxes.has(id)) ?? []
  const frozen = Boolean(locked || running || failed || unknown.length)
  const row = draft()
  const { packs } = row
  const dirty = saved && (row.mode !== saved.mode || row.engine !== saved.engine
    || packs.length !== saved.packs.length || packs.some(id => !saved.packs.includes(id)))
  el('name').textContent = current ?? '新建实例'
  el('idField').hidden = current !== null
  el('engineField').hidden = mode.value !== 'oci'
  settings.disabled = frozen
  editor.disabled = frozen
  const options = state?.packOptions ?? []
  const selectedOptions = options.filter(pack => packs.includes(pack.id))
  for (const pack of options) {
    const box = boxes.get(pack.id)
    if (!box) continue
    box.disabled = !box.checked && selectedOptions.some(other => (pack.kind === 'flagship' && other.requiresSeparateAuthorization)
      || (pack.requiresSeparateAuthorization && other.kind === 'flagship'))
  }
  el('count').textContent = '已选 ' + String(packs.length)
  el('verification').textContent = failed ? messages.CHECK_CLEANUP_LOG
    : unknown.length ? '存在无法编辑的整合包，请在核心中核对 · ' + unknown.join('、')
      : verified || '共享底层自动包含。启动时重新验签，开发权限仅当次有效。'
  button('new').disabled = locked
  button('doctor').disabled = busy
  button('save').textContent = current ? '保存' : '创建实例'
  button('save').hidden = Boolean(running)
  button('save').disabled = frozen || !packs.length
  button('delete').hidden = !current || Boolean(running)
  button('delete').disabled = locked || Boolean(failed)
  button('verify').hidden = !current || Boolean(running)
  button('start').hidden = !current || Boolean(running)
  button('start').textContent = dirty ? '保存并启动' : '启动工作台'
  button('verify').disabled = button('start').disabled = frozen || Boolean(invalid(packs, options))
  button('stop').hidden = !running
  button('stop').disabled = locked
  for (const item of el('instances').querySelectorAll('button')) item.disabled = locked
}

function cards() {
  if (diagnosis && diagnosis.mode === mode.value) {
    const card = doctorCard(diagnosis, draft().engine)
    el('health').replaceChildren(part('strong', card.ready ? '环境就绪' : '需要处理', card.ready ? 'ok' : 'warn'),
      part('p', card.detail), ...card.actions.map(hint => part('div', hint, 'hint')))
  } else el('health').textContent = '等待体检结果'
  if (!state) return
  const card = usageCard(state.usage)
  const metrics = part('div', '', 'metrics')
  for (const [label, value] of Object.entries(card.metrics)) {
    const item = part('div', '')
    item.append(part('strong', value), part('small', label))
    metrics.append(item)
  }
  el('usage').replaceChildren(metrics, part('p', card.budget), ...card.warnings.map(text => part('div', text, 'warn')))
}

function render(next: Snapshot) {
  if (stale) el('error').textContent = ''
  stale = false
  const previous = state
  state = next
  if (!previous) {
    renderPackOptions(next.packOptions)
    load(next.selected)
  }
  if (current && !next.instances.some(row => row.id === current)) load(null)
  const nav = el('instances')
  const items = next.instances.map(({ id }) => {
    const item = document.createElement('button')
    item.setAttribute('aria-current', String(id === current))
    item.append(part('span', id))
    if (next.running.includes(id)) item.append(part('small', '运行中', 'ok'))
    if (next.cleanupFailed.includes(id)) item.append(part('small', '清理失败', 'warn'))
    item.onclick = () => run('切换实例', async () => {
      await send({ action: 'select', id })
      load(id)
      await diagnose()
    })
    return item
  })
  if (!items.length) nav.replaceChildren(part('p', '暂无实例'))
  else if (nav.children.length !== items.length || items.some((item, i) => !item.isEqualNode(nav.children[i]))) {
    nav.replaceChildren(...items)
  }
  cards()
  controls()
}

async function diagnose() {
  diagnosis = undefined
  cards()
  diagnosis = await send({ action: 'gis-doctor', mode: draft().mode })
  cards()
}

function report(action: string, error: unknown) {
  const value = error instanceof Error ? error.message : error
  const code = typeof value === 'string' && /^[A-Z_]{1,80}$/.test(value) ? value : 'IPC_UNAVAILABLE'
  el('error').textContent = action + '失败 · ' + (messages[code] ?? '请检查配置和实例日志 · ' + code)
}

function refreshFailed(error: unknown) {
  stale = true
  report('刷新状态', error)
  controls()
}

async function run(action: string, task: () => Promise<void>) {
  if (busy) return
  busy = true
  generation++
  el('error').textContent = ''
  el('progress').textContent = action + '…'
  controls()
  try {
    await task()
  } catch (error) {
    report(action, error)
  } finally {
    try { render(await send({ action: 'list' })) }
    catch (error) { refreshFailed(error) }
    busy = false
    el('progress').textContent = ''
    controls()
  }
}

async function save(row: Instance) {
  const reason = invalid(row.packs, state?.packOptions ?? [])
  if (reason) throw new Error(reason)
  if (!current && state?.instances.some(item => item.id === row.id)) throw new Error('DUPLICATE_ID')
  await send({ ...row, action: current ? 'update' : 'create' })
  if (!current) {
    await send({ action: 'select', id: row.id })
    current = row.id
  }
}

function renderPackOptions(options: readonly PackOption[]) {
  for (const { title, packs } of groups(options)) {
    const group = part('div', '', 'group')
    group.append(part('h3', title))
    for (const { id, label, requiresSeparateAuthorization } of packs) {
      const choice = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.value = id
      boxes.set(id, box)
      box.onchange = async () => {
        if (requiresSeparateAuthorization && box.checked) {
          box.checked = await confirmOnce('选择 ' + label + '？', '此包允许开发功能。验签和启动时需分别确认，勾选不会授予执行权。')
        }
        verified = ''
        controls()
      }
      choice.append(box, label)
      group.append(choice)
    }
    editor.append(group)
  }
}

button('new').onclick = () => run('新建实例', async () => { load(null); await diagnose() })
button('save').onclick = () => run('保存实例', () => save(draft()))
button('delete').onclick = () => run('删除实例', async () => {
  if (current && await confirmOnce('删除 ' + current + '？', '将永久删除此实例的工作区、主目录和日志。此操作无法撤销。')) {
    await send({ action: 'delete', id: current })
    load(null)
    await diagnose()
  }
})
for (const action of ['verify', 'start'] as const) {
  const verb = action === 'verify' ? '验签' : '启动'
  button(action).onclick = () => run(verb, async () => {
    const row = draft()
    const request = await authorize(action, row, state?.packOptions ?? [], () => confirmOnce('授权本次' + verb + '？',
      row.id + ' 将使用 GeoAI 开发包。授权只对本次操作有效，不随实例保存。'))
    if (!request) return
    verified = ''
    await save(row)
    const result = await send(request)
    verified = result.digest ? '已验签 · SHA-256 ' + result.digest : '本次启动已通过验签'
  })
}
button('stop').onclick = () => run('停止', async () => {
  if (current) await send({ action: 'stop', id: current })
})
mode.onchange = () => { verified = ''; void run('体检', diagnose) }
engine.onchange = () => { verified = ''; cards(); controls() }
button('doctor').onclick = () => run('体检', diagnose)

void run('初始化', async () => {
  render(await send({ action: 'list' }))
  await diagnose()
})

async function poll() {
  const epoch = generation
  try {
    if (!busy) {
      const next = await send({ action: 'list' })
      if (epoch === generation) render(next)
    }
  } catch (error) {
    if (epoch === generation) refreshFailed(error)
  } finally {
    setTimeout(poll, 5000)
  }
}
setTimeout(poll, 5000)
