/** Shared file-delivery guidance for clients that render desktop-style file references. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'

/** Stable Loader identity. */
export const name = 'deliverable-file-references'

/** Prompt registry shared by the Web and SDK desktop compositions. */
export const inject = ['systemPrompt']

const INLINE_FILE_REFERENCES = 'Prefer showing the primary results within your final response alongside a brief explanation. '
  + 'Use ![Description](<path/to/image.png>) when an image supports an explanation or comparison. Use [Description](<path/to/image.png>) when referring to an image or listing files. Enclose Markdown file destinations in angle brackets, especially paths containing spaces. '

const PRESENT_GUIDANCE = 'Do not call present just to list edited source files, or run commands to check whether a diff view will appear. '
  + 'Use present to publish complete deliverables, including images, Office documents, spreadsheets, and slide decks, when separate access helps the user. Hosts that support file cards can show the presented file with preview and open actions. '

const FILE_LINK_DETAILS = 'Avoid repeating results already shown inline unless the separate card adds useful access. '
  + 'Outside commands, configuration expressions, and code blocks, link every mention of an existing file, including repeats and tables, to its full path relative to the working directory or absolute; append #L24 or #L24-L30 to the target for known lines. '
  + 'Use the filename or a clear alias as the label, adding only enough parent directories to distinguish files; keep full paths out of labels. Default to the name alone; when precise locations matter, append :24 or :24–30, with no # or L in the line suffix.'

/**
 * Register file-reference guidance with delivery instructions only for steps that can execute `present`.
 * @param ctx - context carrying the prompt registry.
 */
export function apply(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'ui:deliverable-file-references',
    order: ctx.systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES'),
    text: ({ scope, toolSet }) => INLINE_FILE_REFERENCES
      + (ctx.get('tools')?.executable('present', scope, toolSet) ? PRESENT_GUIDANCE : '')
      + FILE_LINK_DETAILS,
  })
}
