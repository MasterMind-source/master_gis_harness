/** Localized operator review from the persisted plan, independent of tool-supplied explanations. */
import { lookupWorkflowToolContract, type WorkflowToolContract } from '@deepseek-ai/dsh-gis-agent-planning'
import { isSensitiveWorkflowKey, redactWorkflowText } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { workflowApprovalPrompt } from './workflow-approval-prompt.ts'
import type { WorkflowFanOutProgress, WorkflowRemoteSnapshot } from './workflow-remote-types.ts'
import type { WorkflowSnapshot } from './workflow-store.ts'

const workloads = {
  geoai_train: '模型训练', geoai_eval: '模型评估', raster_heavy: '栅格密集计算', vector_heavy: '矢量密集计算',
  pointcloud_3d: '三维点云', photogrammetry: '摄影测量', qgis_render: 'QGIS 渲染', standard: '标准',
} satisfies Record<WorkflowToolContract['resourceClass'], string>

function label(text: string): string {
  return text.length <= 100 && !isSensitiveWorkflowKey(text) && /^[\p{L}\p{M}\p{N} _.,()（）-]+$/u.test(text)
    ? redactWorkflowText(text) : '[redacted]'
}

function pathLabel(path: string): string {
  if (path.length > 120 || isSensitiveWorkflowKey(path) || !path.split('/').every(part =>
    part !== '.' && part !== '..' && /^[\p{L}\p{M}\p{N}_.{}() -]+$/u.test(part) &&
    part.trim() === part && redactWorkflowText(part) === part &&
    !/^(?:\.env|\.ssh|\.gnupg|id_rsa|id_ed25519)|\.(?:pem|key|p12|env)$/iu.test(part))) return '[redacted]'
  return path
}

function record(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function addPaths(paths: Set<string>, value: JsonValue | undefined) {
  for (const entry of Array.isArray(value) ? value : [value]) {
    const path = typeof entry === 'string' ? entry : record(entry)?.path
    if (typeof path === 'string') paths.add(pathLabel(path))
  }
}

function preview(values: Set<string>) {
  const shown = [...values].slice(0, 3)
  return shown.join(' · ') + (values.size > shown.length ? ` … (+${values.size - shown.length})` : '')
}

/** Describe the requested execution using only declared paths, manifest metadata and resource limits.
 * @param run - Persisted revision under review.
 * @param progress - Planned sample counts from the same snapshot.
 * @returns Presentation copy shared by the tool approval and the Workflow tab.
 */
export function workflowDisplayReason(
  run: WorkflowSnapshot['run'],
  progress: ReadonlyMap<string, WorkflowFanOutProgress>,
): NonNullable<WorkflowRemoteSnapshot['displayReason']> {
  const { workflow, workflowId } = run
  const { maxCpuThreads, maxRamMiB, maxWallClockSec, maxNodes, maxFanOutItems, allowGpu } = workflow.budget
  const reads = new Set<string>()
  const writes = new Set<string>()
  const tools = new Set<string>()
  const tiers = new Set<WorkflowToolContract['resourceClass']>()
  const counts: (number | undefined)[] = []
  let manifests = 0
  let mutates = false
  let external = false
  let overwrite = false
  for (const node of workflow.nodes) {
    if (node.enabled === false) continue
    const { params } = node
    if (node.kind === 'fan_out') {
      counts.push(progress.get(node.nodeId)?.total)
    } else if (node.kind === 'input') {
      const batch = record(params.batch)
      if (batch) {
        manifests++
        addPaths(reads, batch.content)
        for (const template of Object.values(record(batch.outputs) ?? {})) addPaths(writes, template)
      } else {
        addPaths(reads, params.value ?? params.items ?? params.path)
      }
    } else if (node.kind === 'tool') {
      const contract = lookupWorkflowToolContract(node.toolName, params)
      tools.add(label(node.toolName))
      if (contract) tiers.add(contract.resourceClass)
      mutates ||= contract?.sideEffects !== 'read_only'
      external ||= contract?.sideEffects === 'external_io'
      overwrite ||= params.overwrite === true
      for (const port of contract?.inputs ?? []) {
        if (port.name === 'inputs') {
          for (const [key, value] of Object.entries(record(params.inputs) ?? {})) {
            if (!isSensitiveWorkflowKey(key)) addPaths(reads, value)
          }
        } else if (port.dataType !== 'json') addPaths(reads, params[port.name])
      }
      for (const [key, value] of Object.entries(params)) {
        if (/^output(?:$|[A-Z_])/u.test(key) && !isSensitiveWorkflowKey(key)) addPaths(writes, value)
      }
    }
  }
  const target = `${label(workflow.name)} (${label(workflowId)})`
  const actions = tools.size ? ' · ' + preview(tools) : ''
  const resources = `${maxRamMiB} MiB · ${maxWallClockSec} s`
  const tierNames = [...tiers].map(tier => workloads[tier])
  const risk = mutates || writes.size > 0 || overwrite
  const samples = counts.map(count => count === undefined ? '运行时确定' : `${count} 个样本`)
  const batches = counts.map(count => count ?? 'determined at runtime')
  return {
    zh: [
      `批准运行工作流「${target}」？${actions}`,
      `声明读取 ${preview(reads) || '未列出路径'} · 声明写入 ${preview(writes) || '未列出路径'}`,
      (manifests ? `${manifests} 份清单 · ` : '') + (counts.length ? `分批处理 ${samples.join(' / ')}` : '单次运行（无分批样本）'),
      `预算上限 CPU ${maxCpuThreads} 线程 · ${resources} · ${allowGpu ? '允许 GPU' : '仅 CPU'} · ${maxNodes} 个节点 · 每批 ${maxFanOutItems} 项` +
        (tiers.size ? ' · ' + tierNames.join('、') : ''),
      (risk ? (overwrite ? '已请求覆盖已有文件，请核对输出路径。' : '可能写入或修改数据，请核对同名文件的覆盖风险。') :
        '只读操作，未声明写入或覆盖。') + (external ? '涉及外部访问。' : ''),
    ].join('\n').replaceAll('[redacted]', '（已隐藏）'),
    en: [
      `Approve running workflow “${target}”?${actions}`,
      `Read ${preview(reads) || 'no paths listed'} · Write ${preview(writes) || 'no paths listed'}`,
      (manifests ? `Manifests ${manifests} · ` : '') +
        (counts.length ? `Samples per batch ${batches.join(' / ')}` : 'Single run without batches'),
      `Budget limits ${maxCpuThreads} CPU threads · ${resources} · ${allowGpu ? 'GPU allowed' : 'CPU only'} · ${maxNodes} nodes · ${maxFanOutItems} items per batch` +
        (tiers.size ? ' · ' + preview(tiers) : ''),
      (risk ? (overwrite ? 'Overwrite requested. Check output paths.' : 'May modify data. Check for files that could be overwritten.') :
        'Read only. No writes or overwrites declared.') + (external ? ' Includes external access.' : ''),
    ].join('\n'),
  }
}

/** Bind the tool approval to the same snapshot used for the Workflow tab summary.
 * @param run - Persisted revision under review.
 * @param progress - Sample counts for that revision.
 * @returns Audit reason and localized prompt with the full review values.
 */
export function workflowToolApproval(
  run: WorkflowSnapshot['run'],
  progress: ReadonlyMap<string, WorkflowFanOutProgress>,
): ReturnType<typeof workflowApprovalPrompt> {
  return workflowApprovalPrompt(run, workflowDisplayReason(run, progress))
}
