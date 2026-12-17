import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const styles = readFileSync(new URL('../src/client/GisPreview.module.css', import.meta.url), 'utf8')

function declarations(name: string) {
  return styles.split(`.${name} {`)[1]?.split('}')[0]
}

it('fills the sidebar and gives the active preview the spare vertical space', () => {
  for (const name of ['root', 'body']) {
    expect(declarations(name)).toContain('display: flex')
    expect(declarations(name)).toContain('flex-direction: column')
    expect(declarations(name)).toContain('min-height: 0')
  }
  expect(declarations('root')).toContain('height: 100%')
  for (const name of ['body', 'mapStageWrap', 'rasterStage', 'sandboxFrame', 'tableWrap']) {
    expect(declarations(name)).toContain('flex: 1')
    expect(declarations(name)).not.toMatch(/max-height:|height: clamp/)
  }
  for (const name of ['mapCanvas', 'rasterImg', 'rasterOverlayImg', 'sandboxFrame']) {
    expect(declarations(name)).toContain('height: 100%')
    expect(declarations(name)).toContain('width: 100%')
  }
  expect(declarations('rasterImg')).toContain('object-fit: contain')
  expect(declarations('tableWrap')).toContain('overflow: auto')
})
