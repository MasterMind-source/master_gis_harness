/** Right-sidebar inventory and explicit controls for the Host asset registry. */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AssetInventoryView, AssetPackInput, AssetPackKind } from '../types.ts'
import { manifestFromLines, rollbackTarget, type AssetCommand, type AssetReply, type readInventory, type runAssetAction } from './actions.ts'
import css from './Pane.module.css'

type Translate = TranslateNS<'gisAssets'>
type Pack = AssetInventoryView['packs'][number]
type Failure = Extract<AssetReply<never>, { ok: false }>
type Execute = (command: AssetCommand) => void

/** Bound RPC callbacks injected when the Host Remote is available. */
export type AssetsInjected = {
  read: () => ReturnType<typeof readInventory>
  execute: (command: AssetCommand) => ReturnType<typeof runAssetAction>
}

const kinds: readonly AssetPackKind[] = ['symbol-pack', 'rule-pack', 'dataset-profile', 'recipe', 'template']
const emptyManifest: Omit<AssetPackInput, 'files'> = { packId: '', version: '', kind: 'symbol-pack', sourceDirectory: '' }

function FailureNotice({ failure, t }: { failure: Failure; t: Translate }) {
  if (failure.code === 'TRANSPORT') return <p role="alert">{t('transport')}</p>
  return <p role="alert">
    {t('refused')} ({failure.code}). {failure.message}
    {failure.path && <> {t('path')} <code>{failure.path}</code></>}
  </p>
}

/**
 * Render the current registry and refresh after every attempted change.
 * @param props - Translations and the authenticated action callbacks.
 * @returns The Assets tab content.
 */
export function Pane({ t, read, execute }: AssetsInjected & { t: Translate }) {
  const [inventory, setInventory] = useState<AssetInventoryView>()
  const [readFailed, setReadFailed] = useState(false)
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<Failure>()
  const [status, setStatus] = useState<{ kind: 'changed' } | { kind: 'verified'; digest: string }>()
  const pending = useRef(true)

  const receive = useCallback((result: AssetReply<AssetInventoryView>) => {
    setReadFailed(!result.ok)
    if (result.ok) setInventory(result.value)
  }, [])

  useEffect(() => {
    let current = true
    void read().then((result) => {
      if (!current) return
      receive(result)
      pending.current = false
      setBusy(false)
    })
    return () => { current = false }
  }, [read, receive])

  async function run(command?: AssetCommand) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setFailure(undefined)
    setStatus(undefined)
    try {
      if (!command) {
        receive(await read())
        return
      }
      const reply = await execute(command)
      if (!reply.result.ok) setFailure(reply.result)
      if (reply.kind === 'change') {
        receive(reply.inventory)
        if (reply.result.ok) setStatus({ kind: 'changed' })
      } else if (reply.result.ok) {
        setStatus({ kind: 'verified', digest: reply.result.value.assetSnapshotDigest })
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const disabled = busy || readFailed || !inventory
  return (
    <section className={css.pane} aria-label={t('title')} data-testid="gis-assets">
      <div className={css.toolbar}>
        <h2>{t('activeSnapshot')}</h2>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { void run() }}>{t('refresh')}</Button>
      </div>
      {busy && !inventory && <p role="status">{t('loading')}</p>}
      {readFailed && <p role="alert">{t('stale')}</p>}
      {failure && <FailureNotice failure={failure} t={t} />}
      {status && <p role="status">
        {t(status.kind)} {status.kind === 'verified' && <code>{status.digest}</code>}
      </p>}
      {inventory && <>
        <div className={css.card}>
          <p>{t('generation')} {inventory.generation}</p>
          <code>{inventory.assetSnapshotDigest}</code>
          <Button size="sm" variant="outline" disabled={disabled}
            onClick={() => { void run({ kind: 'verify', digest: inventory.assetSnapshotDigest }) }}>{t('verify')}</Button>
        </div>
        <InstallForm t={t} disabled={disabled} execute={(command) => { void run(command) }} />
        {inventory.packs.length === 0 && <p>{t('empty')}</p>}
        {kinds.map((kind) => {
          const packs = inventory.packs.filter(pack => pack.kind === kind)
          return packs.length > 0 && <section className={css.group} key={kind}>
            <h3>{t(kind)}</h3>
            <ul>{packs.map(pack => <PackRow key={pack.packDigest} pack={pack} t={t}
              disabled={disabled} execute={(command) => { void run(command) }} />)}</ul>
          </section>
        })}
        <History inventory={inventory} t={t} disabled={disabled} execute={(command) => { void run(command) }} />
      </>}
    </section>
  )
}

function InstallForm({ t, disabled, execute }: { t: Translate; disabled: boolean; execute: Execute }) {
  const [draft, setDraft] = useState(emptyManifest)
  const [files, setFiles] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    execute({ kind: 'install', input: manifestFromLines(draft, files) })
  }
  return <details className={css.card}>
    <summary>{t('install')}</summary>
    <p className={css.muted}>{t('staging')}</p>
    <form className={css.form} onSubmit={submit}>
      <label>{t('packId')} <input required maxLength={64} value={draft.packId}
        onChange={(event) => { setDraft({ ...draft, packId: event.target.value }) }} /></label>
      <label>{t('version')} <input required maxLength={48} value={draft.version}
        onChange={(event) => { setDraft({ ...draft, version: event.target.value }) }} /></label>
      <label>{t('kind')} <select value={draft.kind} onChange={(event) => {
        const kind = kinds.find(kind => kind === event.target.value)
        if (kind) setDraft({ ...draft, kind })
      }}>{kinds.map(kind => <option key={kind} value={kind}>{t(kind)}</option>)}</select></label>
      <label>{t('source')} <input required value={draft.sourceDirectory}
        onChange={(event) => { setDraft({ ...draft, sourceDirectory: event.target.value }) }} /></label>
      <label>{t('files')} <textarea required rows={4} value={files}
        onChange={(event) => { setFiles(event.target.value) }} /></label>
      <Button type="submit" size="sm" variant="primary" disabled={disabled}>{t('install')}</Button>
    </form>
  </details>
}

function PackRow({ pack, t, disabled, execute }: { pack: Pack; t: Translate; disabled: boolean; execute: Execute }) {
  const [confirming, setConfirming] = useState(false)
  const [force, setForce] = useState(false)
  const { packId, version, packDigest, active, installed } = pack
  const phase = active ? 'deactivate' : 'activate'
  function closeConfirmation() { setConfirming(false); setForce(false) }
  return <li className={css.card}>
    <p><strong>{packId}</strong> <span className={css.muted}>{version}</span></p>
    <p className={css.muted}>{installed ? t('installed') : t('snapshotOnly')}{active && <> · {t('active')}</>}</p>
    <div className={css.actions}>
      <Button size="sm" variant="outline" disabled={disabled || confirming} onClick={() => {
        execute({ kind: phase, packId, packDigest })
      }}>{t(phase)}</Button>
      {installed && <Button size="sm" variant="outline" disabled={disabled} aria-expanded={confirming}
        onClick={() => { if (confirming) closeConfirmation(); else setConfirming(true) }}>{t('uninstall')}</Button>}
    </div>
    {installed && confirming && <div className={css.form}>
      {active && <label className={css.check}>
        <input type="checkbox" checked={force} onChange={(event) => { setForce(event.target.checked) }} />
        {t('force')}
      </label>}
      <div className={css.actions}>
        <Button size="sm" variant="primary" disabled={disabled || (active && !force)} onClick={() => {
          execute({ kind: 'uninstall', packId, packDigest, force: active && force })
          closeConfirmation()
        }}>{t('confirmUninstall')}</Button>
        <Button size="sm" onClick={closeConfirmation}>{t('cancel')}</Button>
      </div>
    </div>}
  </li>
}

function History({ inventory, t, disabled, execute }: {
  inventory: AssetInventoryView
  t: Translate
  disabled: boolean
  execute: Execute
}) {
  const [selected, setSelected] = useState('')
  const [invalid, setInvalid] = useState(false)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const target = rollbackTarget(selected)
    if (target === undefined || (typeof target === 'number' && target >= inventory.generation)) {
      setInvalid(true)
      return
    }
    execute({ kind: 'rollback', target })
  }
  return <details className={css.card}>
    <summary>{t('history')}</summary>
    {inventory.history.length === 0 ? <p>{t('noHistory')}</p> : <>
      <ol className={css.history}>{inventory.history.map(entry => <li key={entry.generation}>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => {
          setSelected(String(entry.generation))
          setInvalid(false)
        }}>{t('generation')} {entry.generation}</Button>
        <code>{entry.assetSnapshotDigest}</code>
      </li>)}</ol>
      <form className={css.form} onSubmit={submit}>
        <label>{t('rollbackTarget')} <input required maxLength={64} value={selected}
          aria-invalid={invalid} onChange={(event) => { setSelected(event.target.value); setInvalid(false) }} /></label>
        {invalid && <p role="alert">{t('invalidTarget')}</p>}
        <Button type="submit" size="sm" variant="outline" disabled={disabled}>{t('rollback')}</Button>
      </form>
    </>}
  </details>
}
