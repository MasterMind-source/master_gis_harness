/** Inline file details. Only expanded GeoPackages own a live metadata read. */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { FileTreeInput, TreeEntry } from './FileTree.tsx'
import type { LayerList, ReadLayers } from './dataset-reader.ts'
import css from './FileTree.module.css'

interface DetailsProps {
  entry: TreeEntry
  input: FileTreeInput
  readLayers: ReadLayers
  t: TranslateNS<'sidebarFiles'>
}

/** Render the companion selector or a GeoPackage disclosure.
 * @param props - workspace row, session reader and file actions.
 * @returns details for grouped datasets only.
 */
export function DatasetDetails({ entry, input, readLayers, t }: DetailsProps): ReactNode {
  const companions = entry.meta?.companions
  if (companions) {
    return (
      <details className={css.dataset}>
        <summary>{t('dataset.companions', { count: companions.length })}</summary>
        {companions.map(file => input.canOpen?.(file) === false
          ? <span key={file.path}>{file.name}</span>
          : <button type="button" key={file.path} aria-current={input.current === file.path || undefined}
            {...input.rowTriggerProps?.(file, 'file')} onClick={() => { input.onOpen(file) }}>{file.name}</button>)}
      </details>
    )
  }
  return /\.gpkg$/iu.test(entry.name) ? <Layers entry={entry} readLayers={readLayers} t={t} /> : null
}

function Layers({ entry, readLayers, t }: Omit<DetailsProps, 'input'>): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const cached = useRef<LayerList>()
  const [result, setResult] = useState<LayerList | 'loading' | 'failed'>('loading')
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    const { signal } = controller
    setResult('loading')
    const settle = (list?: LayerList): void => {
      if (signal.aborted) return
      cached.current = list
      setResult(list ?? 'failed')
    }
    void readLayers(entry.path, cached.current, signal).then(settle, () => { settle() })
    return () => { controller.abort() }
  }, [entry, readLayers, expanded, attempt])

  return (
    <div className={css.dataset}>
      <button type="button" aria-expanded={expanded} aria-label={t('dataset.expand', { name: entry.name })}
        onClick={() => { setExpanded(!expanded) }}>{t('dataset.layers')}</button>
      {expanded && (result === 'loading' ? <p role="status">{t('loading')}</p>
        : result === 'failed' ? (
          <p role="alert">{t('dataset.failed')} <button type="button" onClick={() => { setAttempt(attempt + 1) }}>{t('reload')}</button></p>
        ) : result.layers.length === 0 ? <p role="status">{t('dataset.empty')}</p> : (
          <ul className={css.level}>
            {result.layers.map(({ name, geometry, featureCount, crs, bounds }) => (
              <li key={name}>
                <div>{name}</div>
                {[geometry, featureCount === null ? null : t('dataset.features', { count: featureCount }), crs,
                  bounds && t('dataset.extent', { extent: [bounds.west, bounds.south, bounds.east, bounds.north].join(', ') }),
                ].filter(Boolean).join(' · ')}
              </li>
            ))}
            {result.totalLayers > result.layers.length && <li>{t('truncated')}</li>}
          </ul>
        ))}
    </div>
  )
}
