/** Node-half coverage for the model guidance paired with Web file references. */

import { readFile } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import SystemPrompt, { type AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type ToolActivationContext } from '@deepseek-ai/dsh-tools'
import { apply, inject } from '../src/index.ts'

let ctx: Context

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
})

afterEach(async () => {
  await ctx.fiber.dispose()
})

async function guidance(context?: AssembleContext) {
  return (await ctx.systemPrompt.assemble(context)).sections
    .find(entry => entry.name === 'ui:deliverable-file-references')?.text
}

async function mountTools() {
  await ctx.plugin(ToolRuntime)
  ctx.tools.setExecutor({
    describe: () => ({ schemas: [] }),
    execute: async () => { throw new Error('Prompt assembly does not execute tools') },
  })
}

const present = defineTool({
  name: 'present',
  description: 'Present a file.',
  parameters: {},
  output: { schema: { type: 'null' }, render: () => [] },
  execute: async () => null,
})

function stepContext(): ToolActivationContext {
  return {
    agent: {} as ToolActivationContext['agent'],
    modelSelection: { provider: 'test', model: 'test' },
    signal: new AbortController().signal,
  }
}

describe('desktop file-reference prompt', () => {
  it('includes both delivery instructions while present is executable and the plugin is mounted', async () => {
    await mountTools()
    ctx.tools.register(present, { when: () => true })
    const mounted = await ctx.plugin({ apply, inject })
    const step = stepContext()
    const toolSet = await ctx.tools.resolve(step)
    try {
      const text = await guidance({ scope: step.agent, toolSet })
      expect(text).toMatchInlineSnapshot('"Prefer showing the primary results within your final response alongside a brief explanation. Use ![Description](<path/to/image.png>) when an image supports an explanation or comparison. Use [Description](<path/to/image.png>) when referring to an image or listing files. Enclose Markdown file destinations in angle brackets, especially paths containing spaces. Do not call present just to list edited source files, or run commands to check whether a diff view will appear. Use present to publish complete deliverables, including images, Office documents, spreadsheets, and slide decks, when separate access helps the user. Hosts that support file cards can show the presented file with preview and open actions. Avoid repeating results already shown inline unless the separate card adds useful access. Outside commands, configuration expressions, and code blocks, link every mention of an existing file, including repeats and tables, to its full path relative to the working directory or absolute; append #L24 or #L24-L30 to the target for known lines. Use the filename or a clear alias as the label, adding only enough parent directories to distinguish files; keep full paths out of labels. Default to the name alone; when precise locations matter, append :24 or :24–30, with no # or L in the line suffix."')

      for (const scenario of ['desktop-context', 'desktop-ptc-context']) {
        const sidecar = await readFile(new URL(`../../../../snapshots/sdk/${scenario}/system-prompt.expected.md`, import.meta.url), 'utf8')
        expect(sidecar, scenario).toContain(text)
      }

      await mounted.dispose()
      expect(await guidance({ scope: step.agent, toolSet })).toBeUndefined()
    } finally {
      toolSet.dispose()
    }
  })

  it('keeps file-link guidance without a tool registry', async () => {
    await ctx.plugin({ apply, inject })
    const text = await guidance()
    expect(text).toContain('Enclose Markdown file destinations in angle brackets')
    expect(text).not.toMatch(/\bpresent\b/)
  })

  it.each(['absent', 'disabled', 'deferred'])('omits both delivery instructions when present is %s', async (availability) => {
    await mountTools()
    await ctx.plugin({ apply, inject })
    const step = stepContext()
    if (availability !== 'absent') ctx.tools.register(present, { when: () => availability !== 'disabled' })
    if (availability === 'deferred') ctx.tools.stage(step.agent, ['present'], [])
    const toolSet = await ctx.tools.resolve(step)
    try {
      const text = await guidance({ scope: step.agent, toolSet })
      expect(text).toContain('Enclose Markdown file destinations in angle brackets')
      expect(text).not.toMatch(/\bpresent\b/)
    } finally {
      toolSet.dispose()
    }
  })

  it('pins file-link guidance in Web compositions without present', async () => {
    await ctx.plugin({ apply, inject })
    const text = await guidance()
    for (const scenario of ['creation-recommendations', 'fresh-round-trip', 'official-subagent-bundle',
      'optional-string-editor', 'plugin-recommendations', 'ptc-round']) {
      const sidecar = await readFile(new URL(`../../../../snapshots/web/${scenario}/system-prompt.expected.md`, import.meta.url), 'utf8')
      expect(sidecar, scenario).toContain(text)
    }
    const shipped = await readFile(new URL('../../../../apps/web/tests/expected/web-runtime-context/file-reference-prompt.expected.md',
      import.meta.url), 'utf8')
    expect(shipped.trimEnd()).toBe(text)
  })
})
