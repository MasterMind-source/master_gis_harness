/** Current-revision workflow checkpoints and Host-owned publication records. */
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'

const SCHEMA_VERSION = 4
const schema = `
  CREATE TABLE IF NOT EXISTS workflow_runs (
    run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, revision INTEGER NOT NULL,
    lease_generation INTEGER NOT NULL DEFAULT 0, owner_id TEXT, state TEXT NOT NULL,
    graph_digest TEXT NOT NULL, params_digest TEXT NOT NULL, asset_snapshot_digest TEXT NOT NULL,
    budget_digest TEXT NOT NULL, approval_id TEXT, approved_by TEXT, approved_at INTEGER,
    workflow_json TEXT NOT NULL, publication_intent_json TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error_json TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workflow_nodes (
    run_id TEXT REFERENCES workflow_runs, node_id TEXT, revision INTEGER NOT NULL,
    node_fingerprint TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER, finished_at INTEGER, verified INTEGER NOT NULL DEFAULT 0, diagnostic TEXT,
    verified_facts_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, publication_intent_json TEXT,
    outputs_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(run_id,node_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workflow_samples (
    sample_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL, sample_index INTEGER NOT NULL,
    item_key TEXT NOT NULL, state TEXT NOT NULL, params_json TEXT NOT NULL,
    verified_facts_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, started_at INTEGER, finished_at INTEGER,
    outputs_json TEXT NOT NULL DEFAULT '{}', UNIQUE(run_id,node_id,sample_index),
    FOREIGN KEY(run_id,node_id) REFERENCES workflow_nodes ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workflow_artifacts (
    artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
    sample_id TEXT REFERENCES workflow_samples ON DELETE CASCADE, artifact_path TEXT NOT NULL,
    sha256 TEXT NOT NULL, mime_type TEXT, metadata_json TEXT NOT NULL, publication_state TEXT NOT NULL,
    staged_path TEXT, target_path TEXT, revision INTEGER NOT NULL, lease_generation INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    FOREIGN KEY(run_id,node_id) REFERENCES workflow_nodes ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_publications ON workflow_artifacts(run_id,publication_state);
`

const revisionSchema = `
  ALTER TABLE workflow_runs ADD COLUMN session_id TEXT;
  ALTER TABLE workflow_runs ADD COLUMN execution_ms INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE workflow_revisions (
    run_id TEXT NOT NULL REFERENCES workflow_runs, revision INTEGER NOT NULL,
    audit_json TEXT NOT NULL, PRIMARY KEY(run_id,revision)
  ) STRICT;
`

// Checkpoints point to the execution they reused. Replacing dirty nodes retains the run's receipt history.
const receiptSchema = `
  ALTER TABLE workflow_nodes ADD COLUMN receipt_digest TEXT;
  ALTER TABLE workflow_samples ADD COLUMN receipt_digest TEXT;
  CREATE TABLE workflow_step_receipts (
    run_id TEXT NOT NULL REFERENCES workflow_runs, execution_seq INTEGER NOT NULL,
    step_id TEXT NOT NULL, item_key TEXT NOT NULL, revision INTEGER NOT NULL, attempt INTEGER NOT NULL,
    tool_name TEXT, step_status TEXT NOT NULL CHECK(step_status IN ('published','completed')),
    input_digest TEXT NOT NULL, params_digest TEXT NOT NULL, dag_digest TEXT NOT NULL,
    upstream_receipt_digests_json TEXT NOT NULL, output_artifacts_json TEXT NOT NULL,
    metadata_json TEXT NOT NULL, receipt_digest TEXT NOT NULL UNIQUE,
    PRIMARY KEY(run_id,execution_seq)
  ) STRICT;
  CREATE INDEX workflow_receipt_lookup ON workflow_step_receipts(run_id,step_id,item_key,execution_seq);
`

// One current checkpoint per item. History belongs to workflow_step_receipts.
// Preserve rowid for snapshot ordering and leave unobserved legacy inputs unknown.
const sampleSchema = `
  CREATE TABLE workflow_samples_v4 (
    sample_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL, sample_index INTEGER NOT NULL,
    item_key TEXT NOT NULL, state TEXT NOT NULL, params_json TEXT NOT NULL,
    verified_facts_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, started_at INTEGER, finished_at INTEGER,
    outputs_json TEXT NOT NULL DEFAULT '{}', receipt_digest TEXT, input_digest TEXT,
    UNIQUE(run_id,node_id,item_key),
    FOREIGN KEY(run_id,node_id) REFERENCES workflow_nodes ON DELETE CASCADE
  ) STRICT;
  INSERT INTO workflow_samples_v4(rowid,sample_id,run_id,node_id,sample_index,item_key,state,params_json,
    verified_facts_json,error_json,started_at,finished_at,outputs_json,receipt_digest,input_digest)
    SELECT s.rowid,s.sample_id,s.run_id,s.node_id,s.sample_index,s.item_key,s.state,s.params_json,
      s.verified_facts_json,s.error_json,s.started_at,s.finished_at,s.outputs_json,s.receipt_digest,r.input_digest
    FROM workflow_samples s LEFT JOIN workflow_step_receipts r ON r.receipt_digest=s.receipt_digest
      AND r.run_id=s.run_id AND r.step_id=s.node_id AND r.item_key=s.item_key AND r.step_status='completed';
  DROP TABLE workflow_samples;
  ALTER TABLE workflow_samples_v4 RENAME TO workflow_samples;
  CREATE UNIQUE INDEX workflow_sample_inputs ON workflow_samples(run_id,node_id,item_key,input_digest);
  CREATE INDEX workflow_sample_positions ON workflow_samples(run_id,node_id,sample_index);
`

/**
 * Open or upgrade the workflow database and require WAL with full synchronization.
 * @param path - Private Host SQLite file.
 * @returns A connection with durable commits and foreign key enforcement.
 */
export function openWorkflowDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' || db.prepare('PRAGMA synchronous').get()?.synchronous !== 2) {
      throw new Error('Workflow WAL with FULL synchronization unavailable')
    }
    // DROP TABLE would cascade into workflow_artifacts. SQLite requires this setting outside the transaction.
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version === 0) db.exec(schema)
    if (version === 0 || version === 1) db.exec(revisionSchema)
    if (version === 0 || version === 1 || version === 2) db.exec(receiptSchema)
    if (version === 0 || version === 1 || version === 2 || version === 3) {
      db.exec(sampleSchema)
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Workflow migration found an invalid reference')
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    } else if (version !== SCHEMA_VERSION) {
      throw new Error('Unsupported workflow database version')
    }
    db.exec('COMMIT; PRAGMA foreign_keys=ON')
    if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) throw new Error('Workflow foreign keys unavailable')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const id = z.string()
const integer = z.int().nonnegative()
const status = { runId: id, state: id, error: z.object({ code: id, kind: z.enum(['hard_fault', 'approval_gate']).optional(), nodeId: id.optional() }).nullable() }
const timestamps = { createdAt: integer, updatedAt: integer }
const execution = {
  ...status, nodeId: id, startedAt: integer.nullable(), finishedAt: integer.nullable(),
  verifiedFacts: z.array(z.object({ name: id, value: z.union([z.number(), z.boolean()]), unit: id, definition: id,
    formulaVersion: id, sourceField: id, readbackHash: id, sources: z.array(z.enum(['content', 'value'])) })),
  outputs: z.record(id, z.json()),
}
const publicationFile = z.object({
  artifactId: z.uuidv4(), artifactPath: id.optional(), stagedPath: id, targetPath: id, sha256: id.regex(/^[a-f0-9]{64}$/u),
})
const intent = publicationFile.extend({
  nodeId: id, revision: integer, leaseGeneration: integer,
  sandboxSiblings: z.array(publicationFile).optional(),
})

/** Validated Host rows. JSON columns decode to their logical property names. */
export const rows = {
  revision: z.object({
    proposedBy: z.literal('monitor'), rationale: id, changedAt: integer, revision: integer, leaseGeneration: integer,
    before: z.record(id, id), after: z.record(id, id), approvalPreserved: z.boolean(),
    changedParams: z.array(z.object({ nodeId: id, before: z.record(id, z.json()), after: z.record(id, z.json()) })),
    gateReason: z.enum(['BUDGET_EXCEEDED', 'REVIEW_REQUIRED']).nullable(),
  }),
  run: z.object({
    ...status, ...timestamps, workflowId: id, revision: integer, leaseGeneration: integer, ownerId: id.nullable(),
    graphDigest: id, paramsDigest: id, assetSnapshotDigest: id, budgetDigest: id,
    approvalId: id.nullable(), approvedBy: id.nullable(), approvedAt: integer.nullable(),
    sessionId: id.nullable(), executionMs: integer, workflow: z.json(), publicationIntent: intent.nullable(),
    state: z.enum(['awaiting_approval', 'ready', 'running', 'paused', 'cancelled', 'failed', 'completed']),
  }),
  node: z.object({
    ...execution, revision: integer, nodeFingerprint: id, attempt: integer, diagnostic: id.nullable(),
    publicationIntent: intent.nullable(), verified: z.union([z.literal(0), z.literal(1)]).transform(value => value === 1),
    state: z.enum(['pending', 'dirty', 'running', 'completed', 'failed', 'cancelled', 'skipped']),
  }),
  sample: z.object({
    ...execution, sampleId: id, sampleIndex: integer, itemKey: id, inputDigest: id.regex(/^[a-f0-9]{64}$/u).nullable(), params: z.json(),
  }),
  artifact: z.object({
    ...timestamps, artifactId: id, runId: id, nodeId: id, sampleId: id.nullable(), artifactPath: id, sha256: id,
    revision: integer, leaseGeneration: integer, mimeType: id.nullable(), metadata: z.json(),
    publicationState: z.enum(['reported', 'intent_recorded', 'published', 'rolled_back']),
    stagedPath: id.nullable(), targetPath: id.nullable(),
  }),
}

/**
 * Decode JSON columns and map SQLite names to workflow field names.
 * @param row - Raw SQLite row.
 * @returns Decoded fields for validation.
 */
export function decodeRow(row: Record<string, SQLOutputValue>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => {
    const key = name.replace(/_json$/u, '').replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase())
    return [key, name.endsWith('_json') && typeof value === 'string' ? JSON.parse(value) : value]
  }))
}
