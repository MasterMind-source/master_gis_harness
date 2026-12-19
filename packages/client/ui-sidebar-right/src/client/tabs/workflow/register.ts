/** Register the Workflow tab for the lifetime of its Session controller provider. */
import type { Context } from '@deepseek-ai/cordis'
import { IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { WorkflowPane } from './WorkflowPane.tsx'
import { en, zh, type WorkflowKey } from './locales.ts'
import { createWorkflowPanel } from './panel.ts'

const namespace = 'sidebarRightWorkflow'
const id = '@deepseek-ai/dsh-client-ui-sidebar-right/workflow'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Workflow status, actions and evidence. */
    sidebarRightWorkflow: WorkflowKey
  }
}

/**
 * Mount the two Workflow tab registrations once its controller provider is available.
 * @param ctx - Sidebar plugin context with its tab registry already provided.
 */
export function registerWorkflowTab(ctx: Context): void {
  ctx.inject(['sidebarRightWorkflow'], (ctx) => {
    const provider = ctx.sidebarRightWorkflow
    const { refreshIntervalMs } = provider
    if (!Number.isFinite(refreshIntervalMs) || refreshIntervalMs <= 0 || refreshIntervalMs > 2_147_483_647) {
      throw new RangeError('Workflow refreshIntervalMs must be a positive delay supported by setTimeout')
    }
    const t = ctx.locale.bind(namespace)
    ctx.effect(() => ctx.locale.register(namespace, { en, zh }), 'workflow: dictionaries')
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id,
      kind: 'workflow',
      priority: 'builtin',
      title: () => t('title'),
      guide: [{ id: 'workflow', order: 40, title: () => t('title'), description: () => t('description'), icon: IconBranchOutlineRegular }],
    }), 'workflow: tab type')
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id: `${id}/canvas`, kind: 'workflow-canvas', priority: 'builtin', title: () => t('canvasTitle'),
    }), 'workflow: canvas tab type')
    for (const key of [id, `${id}/canvas`]) ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key,
      locale: namespace,
      inject: sessionId => createWorkflowPanel(provider.forSession(sessionId), refreshIntervalMs),
    }, WorkflowPane)), 'workflow: tab body')
  })
}
