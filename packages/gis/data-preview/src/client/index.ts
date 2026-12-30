/** Native Sidebar contribution for the GIS workbench preview & authorized 3D sandbox Host service. */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context } from '@deepseek-ai/cordis'
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import contribution from '@deepseek-ai/dsh-gis-data-preview/remote'
import { createElement, useEffect, useState } from 'react'
import type { ComputerUseResult } from '../types.ts'
import { selectionAttacher } from './attach-selection.ts'
import { CompanionOverlay, companionController, type CompanionRequests, type RequestCompanion } from './CompanionOverlay.tsx'
import { Pane } from './Pane.tsx'
import { QgisModeAViewer, type RequestQgisModeA } from './QgisModeAViewer.tsx'
import { GIS_ID, gisDefinition } from './definition.ts'
import { en, zh, type GisKey } from './locales.ts'
import type { ListWorkspaceDirectory } from './useOverlays.tsx'
import css from './GisPreview.module.css'

export { qgisClickBack } from '../click-back.ts'
export { verifiedQgisPick } from './viewer-channel.ts'
export { QgisModeAViewer, type QgisModeAFrame, type QgisModeAViewerProps, type RequestQgisModeA } from './QgisModeAViewer.tsx'

type ComputerUseRemote = {
  [M in keyof CompanionRequests]: (
    sessionId: SessionId, request: CompanionRequests[M], signal: AbortSignal,
  ) => Promise<RemoteResult<ComputerUseResult>>
}

type ReadDesktop = (sessionId: SessionId, signal: AbortSignal) => Promise<ComputerUseResult>
type RunDesktop = (sessionId: SessionId, ...args: Parameters<RequestQgisModeA>) => ReturnType<RequestQgisModeA>
type PreviewProps = Parameters<typeof Pane>[0]

function WorkbenchPane({ readDesktop, runDesktop, ...pane }: PreviewProps & {
  readDesktop: ReadDesktop | undefined
  runDesktop: RunDesktop
}) {
  const { navigation } = pane.useTabInfo().tab
  const file = parseFileAddress(navigation.address.split(/[?#]/u)[0] ?? navigation.address)
  if (readDesktop && file?.scope === 'session' && /\.qg[zs]$/iu.test(file.path)) {
    return createElement(ModeAEntry, { ...pane, key: navigation.address, sessionId: file.sessionId as SessionId,
      readDesktop, runDesktop })
  }
  return createElement(Pane, pane)
}

function ModeAEntry({ sessionId, readDesktop, runDesktop, ...pane }: PreviewProps & {
  sessionId: SessionId
  readDesktop: ReadDesktop
  runDesktop: RunDesktop
}) {
  const { t, useTabInfo } = pane
  const { tab } = useTabInfo()
  const [open, setOpen] = useState(false)
  return createElement('section', { className: css.root },
    createElement('header', { className: css.headerBlock },
      createElement('button', { type: 'button', className: css.btn, onClick: () => { setOpen(!open) } },
        t(open ? 'modeABack' : 'modeATitle')),
      open
        ? createElement('button', { type: 'button', className: css.btn, onClick: () => { tab.actions.close() } }, t('close'))
        : createElement('span', { className: css.badge }, t('modeABeta')),
    ),
    open
      ? createElement(ModeAConnection, { sessionId, readDesktop, runDesktop, signal: tab.signal, t })
      : createElement(Pane, pane),
  )
}

function ModeAConnection({ sessionId, readDesktop, runDesktop, signal, t }: {
  sessionId: SessionId
  readDesktop: ReadDesktop
  runDesktop: RunDesktop
  signal: AbortSignal
  t: PreviewProps['t']
}) {
  const [reply, setReply] = useState<ComputerUseResult | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    void readDesktop(sessionId, lifetime).then((result) => {
      if (!lifetime.aborted) setReply(result)
    }).catch((_error: unknown) => {
      if (!lifetime.aborted) setReply({ ok: false, code: 'UNAVAILABLE' })
    })
    return () => { controller.abort() }
  }, [readDesktop, sessionId, signal, revision])

  if (!reply) return createElement('p', { role: 'status' }, t('modeAChecking'))
  if (!reply.ok || !reply.status.desktop || reply.status.emergencyStopped) {
    const notice = !reply.ok ? 'modeAStatusFailed' : reply.status.emergencyStopped ? 'modeARevoked' : 'modeANoDesktop'
    return createElement('div', { className: css.card },
      createElement('p', { role: 'status' }, t(notice)),
      createElement('button', { type: 'button', className: css.btn, onClick: () => {
        setReply(null)
        setRevision(value => value + 1)
      } }, t('retry')),
    )
  }
  return createElement(QgisModeAViewer, {
    desktop: reply.status.desktop, request: (...args) => runDesktop(sessionId, ...args), signal, t,
  })
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** GIS workbench preview copy. */
    gisPreview: GisKey | 'selectionDraftChanged'
  }
}

export const inject = ['slots', 'locale', 'sidebarRightTabs', 'remote']

/** @param ctx - native Client registries and authenticated Remote. */
export async function apply(ctx: Context): Promise<void> {
  const dispose = await ctx.remote.$mount(contribution)
  ctx.effect(() => dispose)
  ctx.inject(['remote.gisDataPreview'], (ctx) => {
    const read = async (...args: Parameters<typeof ctx.remote.gisDataPreview.preview>) => {
      const reply = await ctx.remote.gisDataPreview.preview(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'READ_FAILED' }
    }
    const inspect = async (...args: Parameters<typeof ctx.remote.gisDataPreview.inspect>) => {
      const reply = await ctx.remote.gisDataPreview.inspect(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'READ_FAILED' }
    }
    const qgis = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisFrame>) => {
      const reply = await ctx.remote.gisDataPreview.qgisFrame(...args)
      return reply.ok ? reply.value : { ok: false as const }
    }
    const qgisInteract = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisInteract>) => {
      const reply = await ctx.remote.gisDataPreview.qgisInteract(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'UNAVAILABLE' as const }
    }
    const qgisProject = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisProject>) => {
      const reply = await ctx.remote.gisDataPreview.qgisProject(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'UNAVAILABLE' as const }
    }
    const computerUse = () => ctx.get('remote.gisComputerUse') as ComputerUseRemote | undefined
    const requestCompanion: RequestCompanion = async (sessionId, method, body, signal) => {
      const reply = await computerUse()?.[method](sessionId, body, signal)
      return reply?.ok ? reply.value : undefined
    }
    const readDesktop: ReadDesktop = async (sessionId, signal) =>
      await requestCompanion(sessionId, 'getLeaseStatus', companionController(), signal) ?? { ok: false, code: 'UNAVAILABLE' }
    const runDesktop: RunDesktop = async (sessionId, action, desktop, signal) => {
      if (action === 'mode_a_stop') {
        // The Host implements stop through the owner-only Emergency Stop RPC.
        const reply = await requestCompanion(sessionId, 'emergencyStop', desktop, signal)
        if (reply?.ok && reply.status.emergencyStopped) return { ok: true }
        if (reply && !reply.ok && reply.code === 'STALE_LEASE') return { ok: false, code: 'REVOKED' }
        return { ok: false, code: 'STOP_UNKNOWN' }
      }
      const { projectId, desktopGeneration } = desktop
      const reply = await ctx.remote.gisDataPreview.qgisDesktop(sessionId, action, projectId, desktopGeneration, signal)
      if (reply.ok && reply.value.ok) return reply.value
      if (signal.aborted) return { ok: false }
      const status = await readDesktop(sessionId, signal)
      if (status.ok && (status.status.emergencyStopped || status.status.desktop?.projectId !== projectId
        || status.status.desktop.desktopGeneration !== desktopGeneration)) return { ok: false, code: 'REVOKED' }
      return { ok: false }
    }
    const viewer3d = async (...args: Parameters<typeof ctx.remote.gisDataPreview.viewer3d>) => {
      const reply = await ctx.remote.gisDataPreview.viewer3d(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'INPUT_CHANGED' as const }
    }
    const workspaceFiles = () => ctx.get('remote.workspaceFiles') as
      Partial<Pick<ClientRemote['workspaceFiles'], 'list'>> | undefined
    const listWorkspace: ListWorkspaceDirectory = async (sessionId, path, signal) => {
      const reply = await workspaceFiles()?.list?.(sessionId, path, signal)
      return reply?.ok ? reply.value : null
    }
    ctx.effect(() => ctx.sidebarRightTabs.register(gisDefinition()))
    ctx.effect(() => ctx.locale.register('gisPreview', {
      zh: { ...zh, selectionDraftChanged: '请先处理输入框中的草稿或其他附件，再添加问题' },
      en: { ...en, selectionDraftChanged: 'Finish editing the current draft or remove other attachments before adding a question.' },
    }))
    ctx.inject(['remote.gisComputerUse'], (ctx) => {
      ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities', id: 'gis.companion', locale: 'gisPreview',
        inject: () => ({ request: requestCompanion }),
      }, CompanionOverlay)))
    })
    const selectionActions = (sessionId: SessionId) => {
      const binding = ctx.get('sessions')?.binding(sessionId)
      const input = binding && ctx.get('conversation')?.input.for(binding.ctx)
      return {
        bindSelection: (actions: InputActions, conflict: string) => selectionAttacher(
          sessionId, (...args) => ctx.remote.gisDataPreview.mintSelection(...args),
          () => {
            const current = ctx.get('conversation')
            if (!binding || !input || !current || ctx.get('sessions')?.binding(sessionId) !== binding
              || current.input.for(binding.ctx) !== input) return
            return current.attachSelection?.bind(current)
          },
          input && { actions, conflict, read: () => input.state.getSnapshot() },
        ),
      }
    }
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: GIS_ID, locale: 'gisPreview', inject: selectionActions },
      props => createElement(WorkbenchPane, {
        ...props, read, inspect, viewer3d, qgis, qgisInteract, qgisProject, runDesktop,
        attach: props.bindSelection(props.inputActions, props.t('selectionDraftChanged')),
        readDesktop: computerUse() ? readDesktop : undefined,
        listWorkspace: workspaceFiles()?.list ? listWorkspace : undefined,
      }),
    )))
  })
}
