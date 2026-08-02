import { randomUUID } from 'node:crypto'
import type {
  AiImageArtifact,
  AiImageOperation,
  AiImageTaskError,
  AiImageTaskEvent,
  AiImageTaskState,
  AiImageSystemTaskGroup,
  AiImageUsage
} from '../../../shared/types/ai'
import { isProvenPreDispatchSubmitError } from './errors'

export interface ImageSqliteRunResult {
  changes?: number | bigint
  lastInsertRowid?: number | bigint
}

export interface ImageSqliteStatement {
  run(...params: unknown[]): ImageSqliteRunResult
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface ImageSqliteLike {
  exec(sql: string): unknown
  prepare(sql: string): ImageSqliteStatement
  transaction?<T extends (...args: never[]) => unknown>(fn: T): T
}

export interface ImageTaskInsert {
  taskId: string
  correlationId: string
  bindingId?: string
  resolutionDiagnosticJson?: string
  ownerPluginId: string
  clientTag?: string
  operation: AiImageOperation
  model: string
  providerId: string
  profileId: string
  profileVersion: string
  profileSnapshotEncrypted: Buffer
  adapterId: string
  adapterVersion: string
  credentialGeneration?: string
  requestEncrypted: Buffer
  requestSummaryJson: string
  attachmentIds?: string[]
  billed?: 'yes' | 'no' | 'unknown'
  retryOf?: string
}

export interface ImageTaskRecord extends ImageTaskInsert {
  credentialGeneration: string
  inputLinksMigrated: boolean
  state: AiImageTaskState
  revision: number
  progress?: number
  submitStartedAt?: number
  providerTaskIdEncrypted?: Buffer
  statusUrlEncrypted?: Buffer
  resultUrlEncrypted?: Buffer
  outputSourcesEncrypted?: Buffer
  cancelUrlEncrypted?: Buffer
  nextPollAt?: number
  pollAttempt: number
  submitAttempt: number
  downloadAttempt: number
  manualDownloadResume: boolean
  downloadLeaseId?: string
  downloadLeaseExpiresAt?: number
  reconcileStartedAt?: number
  billed: 'yes' | 'no' | 'unknown'
  cancellationJson?: string
  errorJson?: string
  usageJson?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface ImageTaskTransitionPatch {
  state: AiImageTaskState
  eventType?: AiImageTaskEvent['type']
  progress?: number | null
  providerTaskIdEncrypted?: Buffer | null
  statusUrlEncrypted?: Buffer | null
  resultUrlEncrypted?: Buffer | null
  outputSourcesEncrypted?: Buffer | null
  cancelUrlEncrypted?: Buffer | null
  nextPollAt?: number | null
  pollAttempt?: number
  reconcileStartedAt?: number | null
  billed?: 'yes' | 'no' | 'unknown'
  cancellationJson?: string | null
  errorJson?: string | null
  usageJson?: string | null
  completedAt?: number | null
  manualDownloadResume?: boolean
}

export interface ImageTaskEventRecord {
  eventId: string
  taskId: string
  revision: number
  type: AiImageTaskEvent['type']
  payloadJson: string
  createdAt: number
}

export interface ImageArtifactRecord extends AiImageArtifact {
  taskId: string
  relativePath: string
}

export interface ImageTaskCursor {
  beforeCreatedAt?: number
  beforeTaskId?: string
}

export const IMAGE_TASK_LIST_DEFAULT_LIMIT = 20
export const IMAGE_TASK_LIST_MAX_LIMIT = 100

export const IMAGE_SYSTEM_TASK_GROUP_STATES = {
  active: [
    'queued',
    'preparing',
    'submitting',
    'submitted',
    'running',
    'cancelling',
    'downloading',
    'reconciling'
  ],
  completed: ['completed'],
  failed_or_blocked: ['failed', 'blocked', 'cancelled'],
  billing_risk: ['unknown', 'safe_to_retry']
} as const satisfies Record<
  Exclude<AiImageSystemTaskGroup, 'all'>,
  readonly AiImageTaskState[]
>

export function normalizeImageTaskListLimit(limit?: number): number {
  if (!Number.isFinite(limit)) return IMAGE_TASK_LIST_DEFAULT_LIMIT
  return Math.max(
    1,
    Math.min(IMAGE_TASK_LIST_MAX_LIMIT, Math.floor(limit as number))
  )
}

export function buildImageTaskPage<
  T extends { taskId: string; createdAt: string }
>(
  fetched: T[],
  effectiveLimit: number
): { tasks: T[]; nextCursor?: string } {
  const hasNextPage = fetched.length > effectiveLimit
  const tasks = fetched.slice(0, effectiveLimit)
  const last = tasks.at(-1)
  return {
    tasks,
    nextCursor:
      hasNextPage && last
        ? encodeImageTaskCursor({
            createdAt: Date.parse(last.createdAt),
            taskId: last.taskId
          })
        : undefined
  }
}

export function decodeImageTaskCursor(
  cursor?: string
): ImageTaskCursor {
  if (!cursor) return {}
  const legacy = Number(cursor)
  if (Number.isFinite(legacy)) {
    return { beforeCreatedAt: legacy }
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { createdAt?: unknown; taskId?: unknown }
    const createdAt = Number(parsed.createdAt)
    if (
      !Number.isFinite(createdAt) ||
      typeof parsed.taskId !== 'string' ||
      !parsed.taskId
    ) {
      return {}
    }
    return {
      beforeCreatedAt: createdAt,
      beforeTaskId: parsed.taskId
    }
  } catch {
    return {}
  }
}

export function encodeImageTaskCursor(input: {
  createdAt: number
  taskId: string
}): string {
  return Buffer.from(
    JSON.stringify(input),
    'utf8'
  ).toString('base64url')
}

export const IMAGE_TASK_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ai_image_tasks (
    task_id TEXT PRIMARY KEY,
    owner_plugin_id TEXT NOT NULL,
    client_tag TEXT,
    operation TEXT NOT NULL,
    model TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    profile_version TEXT NOT NULL,
    profile_snapshot_encrypted BLOB NOT NULL,
    adapter_id TEXT NOT NULL,
    adapter_version TEXT NOT NULL,
    credential_generation TEXT NOT NULL DEFAULT 'legacy-unpinned',
    binding_id TEXT,
    correlation_id TEXT NOT NULL,
    submit_attempt INTEGER NOT NULL DEFAULT 0,
    download_attempt INTEGER NOT NULL DEFAULT 0,
    manual_download_resume INTEGER NOT NULL DEFAULT 0,
    download_lease_id TEXT,
    download_lease_expires_at INTEGER,
    reconcile_started_at INTEGER,
    resolution_diagnostic_json TEXT,
    input_links_migrated INTEGER NOT NULL DEFAULT 0,
    request_encrypted BLOB NOT NULL,
    request_summary_json TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    progress REAL,
    submit_started_at INTEGER,
    provider_task_id_encrypted BLOB,
    status_url_encrypted BLOB,
    result_url_encrypted BLOB,
    output_sources_encrypted BLOB,
    cancel_url_encrypted BLOB,
    next_poll_at INTEGER,
    poll_attempt INTEGER NOT NULL DEFAULT 0,
    billed TEXT NOT NULL DEFAULT 'no',
    retry_of TEXT,
    cancellation_json TEXT,
    error_json TEXT,
    usage_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_ai_image_tasks_owner_created
  ON ai_image_tasks(owner_plugin_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_ai_image_tasks_state_poll
  ON ai_image_tasks(state, next_poll_at);

  CREATE TABLE IF NOT EXISTS ai_image_task_events (
    event_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(task_id, revision),
    FOREIGN KEY(task_id) REFERENCES ai_image_tasks(task_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS ai_image_store_migrations (
    migration_id TEXT PRIMARY KEY,
    completed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_image_artifacts (
    artifact_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(task_id) REFERENCES ai_image_tasks(task_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS ai_image_task_inputs (
    task_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    PRIMARY KEY (task_id, attachment_id),
    FOREIGN KEY(task_id) REFERENCES ai_image_tasks(task_id) ON DELETE CASCADE,
    FOREIGN KEY(attachment_id) REFERENCES ai_attachments(attachment_id) ON DELETE RESTRICT
  );

  CREATE TABLE IF NOT EXISTS ai_attachments (
    attachment_id TEXT PRIMARY KEY,
    owner_plugin_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    filename TEXT,
    purpose TEXT,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS ai_image_remote_inputs (
    attachment_id TEXT NOT NULL,
    attachment_sha256 TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    profile_version TEXT NOT NULL,
    upload_endpoint TEXT NOT NULL,
    credential_generation TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    file_id TEXT NOT NULL,
    uri_encrypted BLOB,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (
      attachment_id,
      provider_id,
      profile_id,
      profile_version,
      upload_endpoint,
      credential_generation,
      purpose
    ),
    FOREIGN KEY(attachment_id) REFERENCES ai_attachments(attachment_id) ON DELETE CASCADE
  );
`

const TRANSITION_COLUMNS: Record<
  Exclude<keyof ImageTaskTransitionPatch, 'state' | 'eventType'>,
  string
> = {
  progress: 'progress',
  providerTaskIdEncrypted: 'provider_task_id_encrypted',
  statusUrlEncrypted: 'status_url_encrypted',
  resultUrlEncrypted: 'result_url_encrypted',
  outputSourcesEncrypted: 'output_sources_encrypted',
  cancelUrlEncrypted: 'cancel_url_encrypted',
  nextPollAt: 'next_poll_at',
  pollAttempt: 'poll_attempt',
  reconcileStartedAt: 'reconcile_started_at',
  billed: 'billed',
  cancellationJson: 'cancellation_json',
  errorJson: 'error_json',
  usageJson: 'usage_json',
  completedAt: 'completed_at',
  manualDownloadResume: 'manual_download_resume'
}

function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}

function optionalBuffer(value: unknown): Buffer | undefined {
  return value === null || value === undefined
    ? undefined
    : Buffer.from(value as Uint8Array)
}

function taskFromRow(value: unknown): ImageTaskRecord | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  return {
    taskId: String(row.task_id),
    ownerPluginId: String(row.owner_plugin_id),
    clientTag:
      row.client_tag === null || row.client_tag === undefined
        ? undefined
        : String(row.client_tag),
    operation: String(row.operation) as AiImageOperation,
    model: String(row.model),
    providerId: String(row.provider_id),
    profileId: String(row.profile_id),
    profileVersion: String(row.profile_version),
    profileSnapshotEncrypted: Buffer.from(
      row.profile_snapshot_encrypted as Uint8Array
    ),
    adapterId: String(row.adapter_id),
    adapterVersion: String(row.adapter_version),
    credentialGeneration:
      row.credential_generation === null ||
      row.credential_generation === undefined
        ? 'legacy-unpinned'
        : String(row.credential_generation),
    bindingId:
      row.binding_id === null || row.binding_id === undefined
        ? undefined
        : String(row.binding_id),
    correlationId:
      row.correlation_id === null || row.correlation_id === undefined
        ? String(row.task_id)
        : String(row.correlation_id),
    resolutionDiagnosticJson:
      row.resolution_diagnostic_json === null ||
      row.resolution_diagnostic_json === undefined
        ? undefined
        : String(row.resolution_diagnostic_json),
    inputLinksMigrated: Number(row.input_links_migrated || 0) === 1,
    requestEncrypted: Buffer.from(row.request_encrypted as Uint8Array),
    requestSummaryJson: String(row.request_summary_json),
    state: String(row.state) as AiImageTaskState,
    revision: Number(row.revision),
    progress: optionalNumber(row.progress),
    submitStartedAt: optionalNumber(row.submit_started_at),
    providerTaskIdEncrypted: optionalBuffer(row.provider_task_id_encrypted),
    statusUrlEncrypted: optionalBuffer(row.status_url_encrypted),
    resultUrlEncrypted: optionalBuffer(row.result_url_encrypted),
    outputSourcesEncrypted: optionalBuffer(row.output_sources_encrypted),
    cancelUrlEncrypted: optionalBuffer(row.cancel_url_encrypted),
    nextPollAt: optionalNumber(row.next_poll_at),
    pollAttempt: Number(row.poll_attempt),
    submitAttempt: Number(row.submit_attempt || 0),
    downloadAttempt: Number(row.download_attempt || 0),
    manualDownloadResume: Number(row.manual_download_resume || 0) === 1,
    downloadLeaseId:
      row.download_lease_id === null || row.download_lease_id === undefined
        ? undefined
        : String(row.download_lease_id),
    downloadLeaseExpiresAt: optionalNumber(row.download_lease_expires_at),
    reconcileStartedAt: optionalNumber(row.reconcile_started_at),
    billed: String(row.billed) as ImageTaskRecord['billed'],
    retryOf:
      row.retry_of === null || row.retry_of === undefined
        ? undefined
        : String(row.retry_of),
    cancellationJson:
      row.cancellation_json === null || row.cancellation_json === undefined
        ? undefined
        : String(row.cancellation_json),
    errorJson:
      row.error_json === null || row.error_json === undefined
        ? undefined
        : String(row.error_json),
    usageJson:
      row.usage_json === null || row.usage_json === undefined
        ? undefined
        : String(row.usage_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: optionalNumber(row.completed_at)
  }
}

function eventTypeFor(patch: ImageTaskTransitionPatch): AiImageTaskEvent['type'] {
  if (patch.eventType) return patch.eventType
  if (
    patch.state === 'completed' ||
    patch.state === 'failed' ||
    patch.state === 'cancelled'
  ) {
    return 'terminal'
  }
  return patch.progress !== undefined ? 'progress' : 'state_changed'
}

const IMAGE_TASK_STATES = new Set<AiImageTaskState>([
  'queued',
  'preparing',
  'submitting',
  'submitted',
  'running',
  'cancelling',
  'downloading',
  'completed',
  'failed',
  'cancelled',
  'blocked',
  'unknown',
  'reconciling',
  'safe_to_retry'
])
const PREVIEW_PAYLOAD_SANITIZATION_MIGRATION =
  'preview-payload-sanitization-v2'

function sanitizedPreviewPayload(value: string): string {
  let payload: Record<string, unknown> = {}
  let preview: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      payload = parsed as Record<string, unknown>
    }
    if (
      payload.preview &&
      typeof payload.preview === 'object' &&
      !Array.isArray(payload.preview)
    ) {
      preview = payload.preview as Record<string, unknown>
    }
  } catch {
    // Malformed historical payloads are replaced with fail-closed metadata.
  }
  const safePayload: Record<string, unknown> = {}
  if (
    typeof payload.state === 'string' &&
    IMAGE_TASK_STATES.has(payload.state as AiImageTaskState)
  ) {
    safePayload.state = payload.state
  }
  if (
    typeof payload.progress === 'number' &&
    Number.isFinite(payload.progress) &&
    payload.progress >= 0 &&
    payload.progress <= 1
  ) {
    safePayload.progress = payload.progress
  }
  const safePreview: Record<string, unknown> = {}
  if (
    typeof preview.index === 'number' &&
    Number.isInteger(preview.index) &&
    preview.index >= 0
  ) {
    safePreview.index = preview.index
  }
  if (
    typeof preview.mimeType === 'string' &&
    /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(preview.mimeType)
  ) {
    safePreview.mimeType = preview.mimeType
  }
  for (const key of ['artifactId', 'attachmentId'] as const) {
    const reference = preview[key]
    if (
      typeof reference === 'string' &&
      /^[A-Za-z0-9._:-]{1,256}$/.test(reference)
    ) {
      safePreview[key] = reference
    }
  }
  safePreview.available =
    preview.available === true ||
    typeof preview.image === 'string' ||
    typeof preview.base64 === 'string' ||
    typeof preview.data === 'string'
  safePayload.preview = safePreview
  return JSON.stringify(safePayload)
}

export class ImageTaskStore {
  private readonly now: () => number
  private eventListener?: (
    ownerPluginId: string,
    event: AiImageTaskEvent,
    clientTag?: string
  ) => void

  constructor(
    private readonly db: ImageSqliteLike,
    options: { now?: () => number } = {}
  ) {
    this.now = options.now || Date.now
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(IMAGE_TASK_SCHEMA_SQL)
    const columns = this.db
      .prepare('PRAGMA table_info(ai_image_tasks)')
      .all()
      .map((value) =>
        String((value as Record<string, unknown>).name)
      )
    if (!columns.includes('credential_generation')) {
      this.db.exec(
        "ALTER TABLE ai_image_tasks ADD COLUMN credential_generation TEXT NOT NULL DEFAULT 'legacy-unpinned'"
      )
    }
    if (!columns.includes('input_links_migrated')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN input_links_migrated INTEGER NOT NULL DEFAULT 0'
      )
    }
    if (!columns.includes('binding_id')) {
      this.db.exec('ALTER TABLE ai_image_tasks ADD COLUMN binding_id TEXT')
    }
    if (!columns.includes('correlation_id')) {
      this.db.exec('ALTER TABLE ai_image_tasks ADD COLUMN correlation_id TEXT')
    }
    this.db.exec(
      "UPDATE ai_image_tasks SET correlation_id = task_id WHERE correlation_id IS NULL OR correlation_id = ''"
    )
    if (!columns.includes('submit_attempt')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN submit_attempt INTEGER NOT NULL DEFAULT 0'
      )
    }
    if (!columns.includes('download_attempt')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN download_attempt INTEGER NOT NULL DEFAULT 0'
      )
    }
    if (!columns.includes('manual_download_resume')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN manual_download_resume INTEGER NOT NULL DEFAULT 0'
      )
    }
    if (!columns.includes('download_lease_id')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN download_lease_id TEXT'
      )
    }
    if (!columns.includes('download_lease_expires_at')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN download_lease_expires_at INTEGER'
      )
    }
    if (!columns.includes('reconcile_started_at')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN reconcile_started_at INTEGER'
      )
    }
    if (!columns.includes('resolution_diagnostic_json')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN resolution_diagnostic_json TEXT'
      )
    }
    if (!columns.includes('output_sources_encrypted')) {
      this.db.exec(
        'ALTER TABLE ai_image_tasks ADD COLUMN output_sources_encrypted BLOB'
      )
    }
    this.sanitizeHistoricalPreviewEvents()
  }

  setEventListener(
    listener?: (
      ownerPluginId: string,
      event: AiImageTaskEvent,
      clientTag?: string
    ) => void
  ): void {
    this.eventListener = listener
  }

  private atomic<T>(operation: () => T): T {
    if (this.db.transaction) {
      return this.db.transaction(operation as (...args: never[]) => T)()
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private sanitizeHistoricalPreviewEvents(): void {
    const migrationCompleted = this.db
      .prepare(
        `SELECT migration_id
         FROM ai_image_store_migrations
         WHERE migration_id = ?`
      )
      .get(PREVIEW_PAYLOAD_SANITIZATION_MIGRATION)
    if (migrationCompleted) return
    this.atomic(() => {
      const completedInsideTransaction = this.db
        .prepare(
          `SELECT migration_id
           FROM ai_image_store_migrations
           WHERE migration_id = ?`
        )
        .get(PREVIEW_PAYLOAD_SANITIZATION_MIGRATION)
      if (completedInsideTransaction) return
      const next = this.db.prepare(
        `SELECT event_id, payload_json
         FROM ai_image_task_events
         WHERE type = 'preview'
           AND (? IS NULL OR event_id > ?)
         ORDER BY event_id ASC
         LIMIT 1`
      )
      const update = this.db.prepare(
        `UPDATE ai_image_task_events
         SET payload_json = ?
         WHERE event_id = ? AND payload_json <> ?`
      )
      let cursor: string | null = null
      while (true) {
        const row = next.get(cursor, cursor) as
          | Record<string, unknown>
          | undefined
        if (!row) break
        const previous = String(row.payload_json)
        const sanitized = sanitizedPreviewPayload(previous)
        cursor = String(row.event_id)
        update.run(sanitized, cursor, sanitized)
      }
      this.db
        .prepare(
          `INSERT INTO ai_image_store_migrations (
            migration_id, completed_at
          ) VALUES (?, ?)`
        )
        .run(
          PREVIEW_PAYLOAD_SANITIZATION_MIGRATION,
          this.now()
        )
    })
  }

  insert(input: ImageTaskInsert): ImageTaskRecord {
    const now = this.now()
    this.atomic(() => {
      this.db
        .prepare(
          `INSERT INTO ai_image_tasks (
            task_id, owner_plugin_id, client_tag, operation, model, provider_id,
            profile_id, profile_version, profile_snapshot_encrypted,
            adapter_id, adapter_version, credential_generation,
            binding_id, correlation_id, submit_attempt, reconcile_started_at,
            resolution_diagnostic_json,
            input_links_migrated, request_encrypted, request_summary_json,
            state, revision,
            poll_attempt, billed, retry_of, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, 1, ?, ?, 'queued', 0, 0, ?, ?, ?, ?)`
        )
        .run(
          input.taskId,
          input.ownerPluginId,
          input.clientTag ?? null,
          input.operation,
          input.model,
          input.providerId,
          input.profileId,
          input.profileVersion,
          input.profileSnapshotEncrypted,
          input.adapterId,
          input.adapterVersion,
          input.credentialGeneration || 'legacy-unpinned',
          input.bindingId ?? null,
          input.correlationId,
          input.resolutionDiagnosticJson ?? null,
          input.requestEncrypted,
          input.requestSummaryJson,
          input.billed || 'no',
          input.retryOf ?? null,
          now,
          now
      )
      const insertInput = this.db.prepare(
        `INSERT INTO ai_image_task_inputs (task_id, attachment_id)
         SELECT ?, attachment_id
         FROM ai_attachments
         WHERE attachment_id = ? AND owner_plugin_id = ?`
      )
      for (const attachmentId of new Set(input.attachmentIds || [])) {
        const result = insertInput.run(
          input.taskId,
          attachmentId,
          input.ownerPluginId
        )
        if (Number(result.changes || 0) !== 1) {
          throw new Error(
            'Image task input attachment must be owned by the image task owner'
          )
        }
      }
    })
    const created = this.get(input.taskId)
    if (!created) throw new Error(`Failed to persist image task: ${input.taskId}`)
    return created
  }

  reconcileTaskInputs(
    taskId: string,
    ownerPluginId: string,
    attachmentIds: string[]
  ): void {
    this.atomic(() => {
      const task = this.db
        .prepare(
          `SELECT task_id FROM ai_image_tasks
           WHERE task_id = ? AND owner_plugin_id = ?`
        )
        .get(taskId, ownerPluginId)
      if (!task) {
        throw new Error(
          'Image task input migration owner does not match the task'
        )
      }
      this.db
        .prepare(
          'DELETE FROM ai_image_task_inputs WHERE task_id = ?'
        )
        .run(taskId)
      const insert = this.db.prepare(
        `INSERT INTO ai_image_task_inputs (task_id, attachment_id)
         SELECT ?, attachment_id
         FROM ai_attachments
         WHERE attachment_id = ? AND owner_plugin_id = ?`
      )
      for (const attachmentId of new Set(attachmentIds)) {
        const result = insert.run(
          taskId,
          attachmentId,
          ownerPluginId
        )
        if (Number(result.changes || 0) !== 1) {
          throw new Error(
            'Legacy image task input attachment is unavailable or owned by another plugin'
          )
        }
      }
      const updated = this.db
        .prepare(
          `UPDATE ai_image_tasks
           SET input_links_migrated = 1
           WHERE task_id = ? AND owner_plugin_id = ?`
        )
        .run(taskId, ownerPluginId)
      if (Number(updated.changes || 0) !== 1) {
        throw new Error('Failed to mark image task inputs as migrated')
      }
    })
  }

  get(taskId: string): ImageTaskRecord | null {
    return taskFromRow(
      this.db
        .prepare('SELECT * FROM ai_image_tasks WHERE task_id = ?')
        .get(taskId)
    )
  }

  getForOwner(taskId: string, ownerPluginId: string): ImageTaskRecord | null {
    return taskFromRow(
      this.db
        .prepare(
          'SELECT * FROM ai_image_tasks WHERE task_id = ? AND owner_plugin_id = ?'
        )
        .get(taskId, ownerPluginId)
    )
  }

  setOutputSources(taskId: string, encrypted: Buffer): boolean {
    const result = this.db
      .prepare(
        `UPDATE ai_image_tasks
         SET output_sources_encrypted = ?, updated_at = ?
         WHERE task_id = ?`
      )
      .run(encrypted, this.now(), taskId)
    return Number(result.changes || 0) === 1
  }

  list(input: {
    ownerPluginId: string
    states?: AiImageTaskState[]
    clientTag?: string
    limit?: number
    beforeCreatedAt?: number
    beforeTaskId?: string
  }): ImageTaskRecord[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (input.ownerPluginId !== '__app__') {
      clauses.push('owner_plugin_id = ?')
      params.push(input.ownerPluginId)
    }
    if (input.states?.length) {
      clauses.push(`state IN (${input.states.map(() => '?').join(', ')})`)
      params.push(...input.states)
    }
    if (input.clientTag !== undefined) {
      clauses.push('client_tag = ?')
      params.push(input.clientTag)
    }
    if (
      input.beforeCreatedAt !== undefined &&
      input.beforeTaskId !== undefined
    ) {
      clauses.push(
        '(created_at < ? OR (created_at = ? AND task_id < ?))'
      )
      params.push(
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeTaskId
      )
    } else if (input.beforeCreatedAt !== undefined) {
      clauses.push('created_at < ?')
      params.push(input.beforeCreatedAt)
    }
    params.push(
      Math.max(
        1,
        Math.min(
          IMAGE_TASK_LIST_MAX_LIMIT + 1,
          input.limit || IMAGE_TASK_LIST_DEFAULT_LIMIT
        )
      )
    )
    return this.db
      .prepare(
        `SELECT * FROM ai_image_tasks
         WHERE ${clauses.length > 0 ? clauses.join(' AND ') : '1 = 1'}
         ORDER BY created_at DESC, task_id DESC
         LIMIT ?`
      )
      .all(...params)
      .map(taskFromRow)
      .filter((task): task is ImageTaskRecord => Boolean(task))
  }

  listSystem(input: {
    group?: AiImageSystemTaskGroup
    query?: string
    limit?: number
    beforeCreatedAt?: number
    beforeTaskId?: string
  }): ImageTaskRecord[] {
    const group = input.group || 'all'
    const search = input.query?.trim().slice(0, 200).toLowerCase()
    const escaped = search?.replace(/[\\%_]/g, '\\$&')
    const clauses: string[] = []
    const params: unknown[] = []

    if (group === 'billing_risk') {
      clauses.push("(state IN ('unknown', 'safe_to_retry') OR billed = 'unknown')")
    } else if (group !== 'all') {
      const states = IMAGE_SYSTEM_TASK_GROUP_STATES[group]
      clauses.push(`state IN (${states.map(() => '?').join(', ')})`)
      params.push(...states)
    }
    if (escaped) {
      const pattern = `%${escaped}%`
      clauses.push(`(
        LOWER(task_id) LIKE ? ESCAPE '\\' OR
        LOWER(owner_plugin_id) LIKE ? ESCAPE '\\' OR
        LOWER(model) LIKE ? ESCAPE '\\' OR
        LOWER(provider_id) LIKE ? ESCAPE '\\' OR
        LOWER(COALESCE(client_tag, '')) LIKE ? ESCAPE '\\'
      )`)
      params.push(pattern, pattern, pattern, pattern, pattern)
    }
    if (
      input.beforeCreatedAt !== undefined &&
      input.beforeTaskId !== undefined
    ) {
      clauses.push(
        '(created_at < ? OR (created_at = ? AND task_id < ?))'
      )
      params.push(
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeTaskId
      )
    } else if (input.beforeCreatedAt !== undefined) {
      clauses.push('created_at < ?')
      params.push(input.beforeCreatedAt)
    }
    const requestedLimit = input.limit
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(
          1,
          Math.min(
            IMAGE_TASK_LIST_MAX_LIMIT + 1,
            Math.floor(requestedLimit as number)
          )
        )
      : IMAGE_TASK_LIST_DEFAULT_LIMIT
    params.push(limit)
    return this.db
      .prepare(
        `SELECT * FROM ai_image_tasks
         WHERE ${clauses.length > 0 ? clauses.join(' AND ') : '1 = 1'}
         ORDER BY created_at DESC, task_id DESC
         LIMIT ?`
      )
      .all(...params)
      .map(taskFromRow)
      .filter((task): task is ImageTaskRecord => Boolean(task))
  }

  markSubmitStarted(taskId: string): boolean {
    const now = this.now()
    const result = this.db
      .prepare(
        `UPDATE ai_image_tasks
         SET submit_started_at = ?, updated_at = ?
         WHERE task_id = ?
           AND submit_started_at IS NULL
           AND state IN ('queued', 'preparing', 'submitting')`
      )
      .run(now, now, taskId)
    return Number(result.changes || 0) === 1
  }

  transitionProvenPreDispatchSubmitFailure(
    taskId: string,
    error: AiImageTaskError,
    completedAt: number
  ): boolean {
    if (!isProvenPreDispatchSubmitError(error)) return false
    return this.transitionWithConditions(
      taskId,
      ['submitting'],
      {
        state: 'failed',
        billed: 'no',
        errorJson: JSON.stringify(error),
        completedAt
      },
      {
        clearSubmitStarted: true,
        requireSubmitStarted: true
      }
    )
  }

  incrementSubmitAttempt(
    taskId: string,
    expectedAttempt: number
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE ai_image_tasks
         SET submit_attempt = submit_attempt + 1, updated_at = ?
         WHERE task_id = ?
           AND state = 'submitting'
           AND submit_attempt = ?`
      )
      .run(this.now(), taskId, expectedAttempt)
    return Number(result.changes || 0) === 1
  }

  incrementDownloadAttempt(
    taskId: string,
    expectedAttempt: number
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE ai_image_tasks
         SET download_attempt = download_attempt + 1, updated_at = ?
           WHERE task_id = ?
           AND state = 'downloading'
           AND download_attempt = ?
           AND download_attempt < 3`
      )
      .run(this.now(), taskId, expectedAttempt)
    return Number(result.changes || 0) === 1
  }

  hasEventType(taskId: string, type: AiImageTaskEvent['type']): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT event_id FROM ai_image_task_events
           WHERE task_id = ? AND type = ? LIMIT 1`
        )
        .get(taskId, type)
    )
  }

  claimDownloadPass(
    taskId: string,
    leaseId: string,
    leaseDurationMs = 60_000
  ):
    | { kind: 'claimed'; downloadAttempt: number }
    | { kind: 'busy' | 'exhausted' | 'unavailable' } {
    return this.atomic(() => {
      const now = this.now()
      const current = this.get(taskId)
      if (!current || current.state !== 'downloading') {
        return { kind: 'unavailable' as const }
      }
      if (
        current.downloadLeaseId &&
        current.downloadLeaseExpiresAt !== undefined &&
        current.downloadLeaseExpiresAt > now
      ) {
        return { kind: 'busy' as const }
      }
      if (!current.manualDownloadResume && current.downloadAttempt >= 3) {
        return { kind: 'exhausted' as const }
      }
      const claimed = this.db
        .prepare(
          `UPDATE ai_image_tasks
           SET download_attempt = CASE
                 WHEN manual_download_resume = 1 THEN download_attempt
                 ELSE download_attempt + 1
               END,
               download_lease_id = ?,
               download_lease_expires_at = ?,
               updated_at = ?
           WHERE task_id = ?
             AND state = 'downloading'
             AND (
               download_lease_id IS NULL OR
               download_lease_expires_at IS NULL OR
               download_lease_expires_at <= ?
             )
             AND (
               manual_download_resume = 1 OR
               download_attempt < 3
             )`
        )
        .run(leaseId, now + Math.max(1, leaseDurationMs), now, taskId, now)
      if (Number(claimed.changes || 0) === 1) {
        const record = this.get(taskId)
        if (!record) throw new Error(`Image task disappeared: ${taskId}`)
        return { kind: 'claimed' as const, downloadAttempt: record.downloadAttempt }
      }
      return { kind: 'busy' as const }
    })
  }

  claimPreparedDownloadPass(input: {
    taskId: string
    leaseId: string
    fromStates: AiImageTaskState[]
    resultUrlEncrypted?: Buffer
    outputSourcesEncrypted?: Buffer
    leaseDurationMs?: number
  }):
    | { kind: 'claimed'; downloadAttempt: number }
    | { kind: 'busy' | 'exhausted' | 'unavailable' } {
    if (input.fromStates.length === 0) return { kind: 'unavailable' }
    let published:
      | {
          ownerPluginId: string
          clientTag?: string
          event: AiImageTaskEvent
        }
      | undefined
    const outcome = this.atomic(() => {
      const now = this.now()
      const isActiveLease = (record: ImageTaskRecord) =>
        Boolean(
          record.downloadLeaseId &&
            record.downloadLeaseExpiresAt !== undefined &&
            record.downloadLeaseExpiresAt > now
        )
      const classifyCurrent = (
        current: ImageTaskRecord | null
      ):
        | { kind: 'busy' | 'exhausted' | 'unavailable' }
        | undefined => {
        if (!current) return { kind: 'unavailable' }
        if (isActiveLease(current)) return { kind: 'busy' }
        if (!input.fromStates.includes(current.state)) {
          return { kind: 'unavailable' }
        }
        if (!current.manualDownloadResume && current.downloadAttempt >= 3) {
          return { kind: 'exhausted' }
        }
        return undefined
      }

      const current = this.get(input.taskId)
      const unavailable = classifyCurrent(current)
      if (unavailable) return unavailable

      const assignments = [
        "state = 'downloading'",
        'revision = revision + 1',
        'updated_at = ?',
        "billed = 'yes'",
        'result_url_encrypted = ?',
        'next_poll_at = NULL',
        'error_json = NULL',
        'completed_at = NULL',
        `download_attempt = CASE
           WHEN manual_download_resume = 1 THEN download_attempt
           ELSE download_attempt + 1
         END`,
        'download_lease_id = ?',
        'download_lease_expires_at = ?'
      ]
      const leaseDurationMs = Math.max(1, input.leaseDurationMs ?? 60_000)
      const params: unknown[] = [
        now,
        input.resultUrlEncrypted ?? null,
        input.leaseId,
        now + leaseDurationMs
      ]
      if (input.outputSourcesEncrypted !== undefined) {
        assignments.push('output_sources_encrypted = ?')
        params.push(input.outputSourcesEncrypted)
      }
      const placeholders = input.fromStates.map(() => '?').join(', ')
      params.push(input.taskId, ...input.fromStates, now)
      const claimed = this.db
        .prepare(
          `UPDATE ai_image_tasks
           SET ${assignments.join(', ')}
           WHERE task_id = ?
             AND state IN (${placeholders})
             AND (
               download_lease_id IS NULL OR
               download_lease_expires_at IS NULL OR
               download_lease_expires_at <= ?
             )
             AND (
               manual_download_resume = 1 OR
               download_attempt < 3
             )`
        )
        .run(...params)
      if (Number(claimed.changes || 0) !== 1) {
        return classifyCurrent(this.get(input.taskId)) || { kind: 'busy' as const }
      }

      const record = this.get(input.taskId)
      if (!record) throw new Error(`Image task disappeared: ${input.taskId}`)
      const eventId = randomUUID()
      this.db
        .prepare(
          `INSERT INTO ai_image_task_events (
            event_id, task_id, revision, type, payload_json, created_at
          ) VALUES (?, ?, ?, 'state_changed', ?, ?)`
        )
        .run(
          eventId,
          input.taskId,
          record.revision,
          JSON.stringify({ state: 'downloading' }),
          now
        )
      published = {
        ownerPluginId: record.ownerPluginId,
        clientTag: record.clientTag,
        event: {
          eventId,
          taskId: input.taskId,
          revision: record.revision,
          type: 'state_changed',
          state: 'downloading',
          progress: record.progress,
          timestamp: now
        }
      }
      return {
        kind: 'claimed' as const,
        downloadAttempt: record.downloadAttempt
      }
    })
    if (outcome.kind === 'claimed' && published && this.eventListener) {
      this.eventListener(
        published.ownerPluginId,
        published.event,
        published.clientTag
      )
    }
    return outcome
  }

  transitionDownloadLease(
    taskId: string,
    leaseId: string,
    patch: ImageTaskTransitionPatch
  ): boolean {
    return this.transitionWithConditions(taskId, ['downloading'], patch, {
      expectedDownloadLeaseId: leaseId,
      clearDownloadLease: true
    })
  }

  renewDownloadLease(
    taskId: string,
    leaseId: string,
    leaseDurationMs = 60_000
  ): boolean {
    const now = this.now()
    const result = this.db.prepare(
      `UPDATE ai_image_tasks
       SET download_lease_expires_at = ?, updated_at = ?
       WHERE task_id = ? AND state = 'downloading' AND download_lease_id = ?`
    ).run(now + Math.max(1, leaseDurationMs), now, taskId, leaseId)
    return Number(result.changes || 0) === 1
  }

  cancelDownloadLease(
    taskId: string,
    patch: ImageTaskTransitionPatch
  ): boolean {
    return this.transitionWithConditions(taskId, ['downloading'], patch, {
      clearDownloadLease: true
    })
  }

  transitionExhaustedDownload(
    taskId: string,
    fromStates: AiImageTaskState[],
    patch: ImageTaskTransitionPatch
  ): boolean {
    return this.transitionWithConditions(taskId, fromStates, patch, {
      clearDownloadLease: true,
      requireNoActiveDownloadLease: true
    })
  }

  completeExistingArtifacts(
    taskId: string,
    patch: ImageTaskTransitionPatch
  ): boolean {
    return this.transitionWithConditions(taskId, ['downloading'], patch, {
      clearDownloadLease: true,
      requireNoActiveDownloadLease: true
    })
  }

  refreshExpiredOutput(taskId: string, leaseId: string): boolean {
    // This is deliberately one transaction so concurrent workers cannot both
    // observe a missing refresh event and schedule duplicate polls.
    return this.transitionWithConditions(
      taskId,
      ['downloading'],
      {
        state: 'submitted',
        eventType: 'output_refreshed',
        billed: 'yes',
        nextPollAt: this.now(),
        errorJson: null,
        completedAt: null
      },
      {
        expectedDownloadLeaseId: leaseId,
        clearDownloadLease: true,
        requireProviderHandle: true,
        requireNoEventType: 'output_refreshed',
        maxDownloadAttempt: 2
      }
    )
  }

  transition(
    taskId: string,
    fromStates: AiImageTaskState[],
    patch: ImageTaskTransitionPatch
  ): boolean {
    return this.transitionWithConditions(taskId, fromStates, patch)
  }

  private transitionWithConditions(
    taskId: string,
    fromStates: AiImageTaskState[],
    patch: ImageTaskTransitionPatch,
    conditions: {
      expectedDownloadLeaseId?: string
      clearDownloadLease?: boolean
      clearSubmitStarted?: boolean
      requireSubmitStarted?: boolean
      requireProviderHandle?: boolean
      requireNoEventType?: AiImageTaskEvent['type']
      maxDownloadAttempt?: number
      requireNoActiveDownloadLease?: boolean
    } = {}
  ): boolean {
    if (fromStates.length === 0) return false
    let published:
      | {
          ownerPluginId: string
          clientTag?: string
          event: AiImageTaskEvent
        }
      | undefined
    const changed = this.atomic(() => {
      const assignments = ['state = ?', 'revision = revision + 1', 'updated_at = ?']
      const params: unknown[] = [patch.state, this.now()]
      if (conditions.clearDownloadLease) {
        assignments.push(
          'download_lease_id = NULL',
          'download_lease_expires_at = NULL'
        )
      }
      if (conditions.clearSubmitStarted) {
        assignments.push('submit_started_at = NULL')
      }
      for (const [key, column] of Object.entries(TRANSITION_COLUMNS) as Array<
        [
          Exclude<keyof ImageTaskTransitionPatch, 'state' | 'eventType'>,
          string
        ]
      >) {
        if (patch[key] !== undefined) {
          assignments.push(`${column} = ?`)
          params.push(
            key === 'manualDownloadResume'
              ? patch.manualDownloadResume
                ? 1
                : 0
              : patch[key] ?? null
          )
        }
      }
      const placeholders = fromStates.map(() => '?').join(', ')
      params.push(taskId, ...fromStates)
      const predicates: string[] = []
      if (conditions.expectedDownloadLeaseId) {
        predicates.push('download_lease_id = ?')
        params.push(conditions.expectedDownloadLeaseId)
      }
      if (conditions.requireSubmitStarted) {
        predicates.push('submit_started_at IS NOT NULL')
      }
      if (conditions.requireProviderHandle) {
        predicates.push(
          'provider_task_id_encrypted IS NOT NULL AND status_url_encrypted IS NOT NULL'
        )
      }
      if (conditions.maxDownloadAttempt !== undefined) {
        predicates.push('download_attempt <= ?')
        params.push(conditions.maxDownloadAttempt)
      }
      if (conditions.requireNoActiveDownloadLease) {
        predicates.push(
          '(download_lease_id IS NULL OR download_lease_expires_at IS NULL OR download_lease_expires_at <= ?)'
        )
        params.push(this.now())
      }
      if (conditions.requireNoEventType) {
        predicates.push(
          `NOT EXISTS (
            SELECT 1 FROM ai_image_task_events
            WHERE task_id = ai_image_tasks.task_id AND type = ?
          )`
        )
        params.push(conditions.requireNoEventType)
      }
      const result = this.db
        .prepare(
          `UPDATE ai_image_tasks
           SET ${assignments.join(', ')}
           WHERE task_id = ? AND state IN (${placeholders})
           ${predicates.map((predicate) => `AND ${predicate}`).join('\n')}`
        )
        .run(...params)
      if (Number(result.changes || 0) !== 1) return false

      const current = this.get(taskId)
      if (!current) throw new Error(`Image task disappeared: ${taskId}`)
      const eventId = randomUUID()
      const type = eventTypeFor(patch)
      const createdAt = this.now()
      const payload = {
        state: patch.state,
        ...(patch.progress !== undefined
          ? { progress: patch.progress }
          : {}),
        ...(patch.errorJson
          ? { error: JSON.parse(patch.errorJson) as AiImageTaskError }
          : {}),
        ...(patch.usageJson
          ? { usage: JSON.parse(patch.usageJson) as AiImageUsage }
          : {})
      }
      this.db
        .prepare(
          `INSERT INTO ai_image_task_events (
            event_id, task_id, revision, type, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          eventId,
          taskId,
          current.revision,
          type,
          JSON.stringify(payload),
          createdAt
        )
      published = {
        ownerPluginId: current.ownerPluginId,
        clientTag: current.clientTag,
        event: {
          eventId,
          taskId,
          revision: current.revision,
          type,
          state: current.state,
          progress:
            patch.progress === null
              ? undefined
              : patch.progress ?? current.progress,
          error: patch.errorJson
            ? (JSON.parse(patch.errorJson) as AiImageTaskError)
            : undefined,
          timestamp: createdAt
        }
      }
      return true
    })
    if (changed && published && this.eventListener) {
      this.eventListener(
        published.ownerPluginId,
        published.event,
        published.clientTag
      )
    }
    return changed
  }

  listEvents(taskId: string, sinceRevision = -1): ImageTaskEventRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM ai_image_task_events
         WHERE task_id = ? AND revision > ?
         ORDER BY revision ASC`
      )
      .all(taskId, sinceRevision)
      .map((value) => {
        const row = value as Record<string, unknown>
        return {
          eventId: String(row.event_id),
          taskId: String(row.task_id),
          revision: Number(row.revision),
          type: String(row.type) as AiImageTaskEvent['type'],
          payloadJson: String(row.payload_json),
          createdAt: Number(row.created_at)
        }
      })
  }

  listEventsPage(input: {
    taskId: string
    afterRevision?: number
    throughRevision?: number
    limit: number
  }): ImageTaskEventRecord[] {
    const limit = Number.isFinite(input.limit)
      ? Math.max(1, Math.min(101, Math.floor(input.limit)))
      : 1
    const afterRevision = Number.isFinite(input.afterRevision)
      ? Math.max(-1, Math.floor(input.afterRevision as number))
      : -1
    const throughRevision = Number.isFinite(input.throughRevision)
      ? Math.max(-1, Math.floor(input.throughRevision as number))
      : undefined
    const rows = throughRevision === undefined
      ? this.db
          .prepare(
            `SELECT * FROM ai_image_task_events
             WHERE task_id = ? AND revision > ?
             ORDER BY revision ASC
             LIMIT ?`
          )
          .all(input.taskId, afterRevision, limit)
      : this.db
          .prepare(
            `SELECT * FROM ai_image_task_events
             WHERE task_id = ? AND revision > ? AND revision <= ?
             ORDER BY revision ASC
             LIMIT ?`
          )
          .all(input.taskId, afterRevision, throughRevision, limit)
    return rows
      .map((value) => {
        const row = value as Record<string, unknown>
        return {
          eventId: String(row.event_id),
          taskId: String(row.task_id),
          revision: Number(row.revision),
          type: String(row.type) as AiImageTaskEvent['type'],
          payloadJson: String(row.payload_json),
          createdAt: Number(row.created_at)
        }
      })
  }

  publishEvent(
    taskId: string,
    input: {
      type: 'progress' | 'preview' | 'warning' | 'output_refreshed'
      progress?: number
      preview?: AiImageTaskEvent['preview']
      error?: AiImageTaskError
    }
  ): boolean {
    let published:
      | {
          ownerPluginId: string
          clientTag?: string
          event: AiImageTaskEvent
        }
      | undefined
    const changed = this.atomic(() => {
      const updatedAt = this.now()
      const updated = this.db
        .prepare(
          `UPDATE ai_image_tasks
           SET revision = revision + 1,
               progress = COALESCE(?, progress),
               updated_at = ?
           WHERE task_id = ?`
        )
        .run(input.progress ?? null, updatedAt, taskId)
      if (Number(updated.changes || 0) !== 1) return false
      const task = this.get(taskId)
      if (!task) throw new Error(`Image task not found: ${taskId}`)
      const eventId = randomUUID()
      const payload = {
        state: task.state,
        ...(input.progress !== undefined
          ? { progress: input.progress }
          : {}),
        ...(input.preview
          ? {
              preview: {
                index: input.preview.index,
                mimeType: input.preview.mimeType,
                available: Boolean(input.preview.image)
              }
            }
          : {}),
        ...(input.error ? { error: input.error } : {})
      }
      this.db
        .prepare(
          `INSERT INTO ai_image_task_events (
            event_id, task_id, revision, type, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          eventId,
          taskId,
          task.revision,
          input.type,
          JSON.stringify(payload),
          updatedAt
        )
      published = {
        ownerPluginId: task.ownerPluginId,
        clientTag: task.clientTag,
        event: {
          eventId,
          taskId,
          revision: task.revision,
          type: input.type,
          state: task.state,
          progress: input.progress ?? task.progress,
          preview: input.preview,
          error: input.error,
          timestamp: updatedAt
        }
      }
      return true
    })
    if (changed && published && this.eventListener) {
      this.eventListener(
        published.ownerPluginId,
        published.event,
        published.clientTag
      )
    }
    return changed
  }

  addArtifact(
    record: ImageArtifactRecord,
    expectedDownloadLeaseId?: string
  ): boolean {
    let published:
      | {
          ownerPluginId: string
          clientTag?: string
          event: AiImageTaskEvent
        }
      | undefined
    const added = this.atomic(() => {
      const updatedAt = this.now()
      if (expectedDownloadLeaseId) {
        const claimed = this.db
          .prepare(
            `UPDATE ai_image_tasks
             SET revision = revision + 1, updated_at = ?
             WHERE task_id = ?
               AND state = 'downloading'
               AND download_lease_id = ?`
          )
          .run(updatedAt, record.taskId, expectedDownloadLeaseId)
        if (Number(claimed.changes || 0) !== 1) return false
      }
      this.db
        .prepare(
          `INSERT INTO ai_image_artifacts (
            artifact_id, task_id, attachment_id, relative_path, mime_type,
            size, width, height, sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.artifactId,
          record.taskId,
          record.attachmentId,
          record.relativePath,
          record.mimeType,
          record.size,
          record.width ?? null,
          record.height ?? null,
          record.sha256,
          Date.parse(record.createdAt)
        )
      if (!expectedDownloadLeaseId) {
        const updated = this.db
          .prepare(
            `UPDATE ai_image_tasks
             SET revision = revision + 1, updated_at = ?
             WHERE task_id = ?`
          )
          .run(updatedAt, record.taskId)
        if (Number(updated.changes || 0) !== 1) {
          throw new Error(`Image task not found: ${record.taskId}`)
        }
      }
      const task = this.get(record.taskId)
      if (!task) throw new Error(`Image task not found: ${record.taskId}`)
      const eventId = randomUUID()
      const artifact: AiImageArtifact = {
        artifactId: record.artifactId,
        attachmentId: record.attachmentId,
        mimeType: record.mimeType,
        size: record.size,
        width: record.width,
        height: record.height,
        sha256: record.sha256,
        createdAt: record.createdAt
      }
      this.db
        .prepare(
          `INSERT INTO ai_image_task_events (
            event_id, task_id, revision, type, payload_json, created_at
          ) VALUES (?, ?, ?, 'artifact_ready', ?, ?)`
        )
        .run(
          eventId,
          record.taskId,
          task.revision,
          JSON.stringify({ state: task.state, artifact }),
          updatedAt
        )
      published = {
        ownerPluginId: task.ownerPluginId,
        clientTag: task.clientTag,
        event: {
          eventId,
          taskId: record.taskId,
          revision: task.revision,
          type: 'artifact_ready',
          state: task.state,
          progress: task.progress,
          artifact,
          timestamp: updatedAt
        }
      }
      return true
    })
    if (published && this.eventListener) {
      this.eventListener(
        published.ownerPluginId,
        published.event,
        published.clientTag
      )
    }
    return added
  }

  listArtifacts(taskId: string): ImageArtifactRecord[] {
    return this.db
      .prepare(
        'SELECT * FROM ai_image_artifacts WHERE task_id = ? ORDER BY created_at ASC'
      )
      .all(taskId)
      .map((value) => {
        const row = value as Record<string, unknown>
        return {
          artifactId: String(row.artifact_id),
          taskId: String(row.task_id),
          attachmentId: String(row.attachment_id),
          relativePath: String(row.relative_path),
          mimeType: String(row.mime_type),
          size: Number(row.size),
          width: optionalNumber(row.width),
          height: optionalNumber(row.height),
          sha256: String(row.sha256),
          createdAt: new Date(Number(row.created_at)).toISOString()
        }
      })
  }

  getArtifact(taskId: string, artifactId: string): ImageArtifactRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM ai_image_artifacts
         WHERE task_id = ? AND artifact_id = ?`
      )
      .get(taskId, artifactId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      artifactId: String(row.artifact_id),
      taskId: String(row.task_id),
      attachmentId: String(row.attachment_id),
      relativePath: String(row.relative_path),
      mimeType: String(row.mime_type),
      size: Number(row.size),
      width: optionalNumber(row.width),
      height: optionalNumber(row.height),
      sha256: String(row.sha256),
      createdAt: new Date(Number(row.created_at)).toISOString()
    }
  }

  listRecoverable(): ImageTaskRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM ai_image_tasks
         WHERE state NOT IN ('completed', 'failed', 'cancelled')
         ORDER BY updated_at ASC`
      )
      .all()
      .map(taskFromRow)
      .filter((task): task is ImageTaskRecord => Boolean(task))
  }

  cleanupTerminal(beforeUpdatedAt: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM ai_image_tasks
         WHERE state IN ('completed', 'failed', 'cancelled')
           AND updated_at < ?`
      )
      .run(beforeUpdatedAt)
    return Number(result.changes || 0)
  }
}
