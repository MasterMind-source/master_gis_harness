/** Import a deployment-approved GeoPackage into its authorized Session workspace. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

const version = '0.2.2-rc.1'
const ingestName = 'gis.artifact.ingest'

/** Single approved input and destination for one ingestion registration. */
export interface IngestionConfig {
  /** Canonical absolute source path. */
  source: string
  /** SHA-256 reviewed before registration. */
  sha256: string
  /** Canonical absolute workspace. */
  workspace: string
  /** Session whose workspace owns the destination. */
  sessionId: string
  /** Deployment byte limit. */
  maxBytes: number
}

/**
 * Register a receipt-producing ingestion tool with the owning plugin context.
 * @param ctx Plugin context carrying the native tool registry.
 * @param config Reviewed source, byte limit, and destination Session.
 */
export function mountIngestion(ctx: Context, config: IngestionConfig): void {
  const { source, workspace, sessionId, sha256, maxBytes } = config
  const name = basename(source)
  if (!isAbsolute(source) || !isAbsolute(workspace) || workspace === '/' || !/^[A-Za-z0-9_.-]+\.gpkg$/u.test(name)
    || !/^[0-9a-f]{64}$/u.test(sha256) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Invalid GIS ingestion configuration')
  }
  ctx.effect(() => ctx.tools.register(defineTool({
    name: ingestName,
    description: 'Import the approved GeoPackage and return a SHA-256 receipt.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args, exec) {
      const session = exec.agent?.session
      if (session?.id !== sessionId || session.header.cwd !== workspace ||
        await realpath(workspace) !== workspace || await realpath(source) !== source) {
        throw new Error('GIS ingestion path denied')
      }
      exec.signal.throwIfAborted()
      const fd = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let bytes: Buffer
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error('GIS ingestion size denied')
        bytes = Buffer.alloc(stat.size)
        let offset = 0
        while (offset < bytes.length) {
          exec.signal.throwIfAborted()
          const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
          if (bytesRead === 0) throw new Error('GIS ingestion source changed')
          offset += bytesRead
        }
        if ((await fd.stat()).size !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== sha256) {
          throw new Error('GIS ingestion source hash mismatch')
        }
      } finally { await fd.close() }
      const staging = await mkdtemp(join(workspace, '.gis-ingest-'))
      const temp = join(staging, name)
      const path = join(workspace, name)
      try {
        await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
        exec.signal.throwIfAborted()
        await link(temp, path)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      return {
        success: true, tool: ingestName, sessionId, callId: exec.callId, output: { path, sha256 },
        schemaVersion: 1, plugin: 'mcp-qgis-desktop', pluginVersion: version, toolVersion: version,
      }
    },
  })), 'register GIS ingestion tool')
}
