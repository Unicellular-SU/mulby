import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiImageTaskState } from '../../../shared/types/ai'
import { ElectronImageSecretCodec } from '../images/secret-codec'
import {
  IMAGE_TASK_SCHEMA_SQL,
  ImageTaskStore,
  type ImageSqliteLike
} from '../images/task-store'

function createLegacyTaskSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE ai_image_tasks (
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
      request_encrypted BLOB NOT NULL,
      request_summary_json TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      progress REAL,
      submit_started_at INTEGER,
      provider_task_id_encrypted BLOB,
      status_url_encrypted BLOB,
      result_url_encrypted BLOB,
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
  `)
  db.prepare(
    `INSERT INTO ai_image_tasks (
      task_id, owner_plugin_id, operation, model, provider_id,
      profile_id, profile_version, profile_snapshot_encrypted,
      adapter_id, adapter_version, request_encrypted,
      request_summary_json, state, billed, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'legacy-task',
    'plugin-a',
    'generate',
    'm',
    'p',
    'openai-images',
    '1',
    Buffer.from('profile'),
    'openai-images',
    '1',
    Buffer.from('request'),
    '{}',
    'unknown',
    'unknown',
    1,
    1
  )
}

function insertLegacyPreviewFixture(
  db: DatabaseSync,
  count = 1
): void {
  db.exec(IMAGE_TASK_SCHEMA_SQL)
  db.prepare(
    `INSERT INTO ai_image_tasks (
      task_id, owner_plugin_id, operation, model, provider_id,
      profile_id, profile_version, profile_snapshot_encrypted,
      adapter_id, adapter_version, correlation_id, request_encrypted,
      request_summary_json, state, billed, created_at, updated_at
    ) VALUES (
      'legacy-preview-task', 'plugin-a', 'generate', 'm', 'p',
      'openai-images', '1', ?, 'openai-images', '1',
      'legacy-preview-task', ?,
      '{}', 'running', 'unknown', 60, 60
    )`
  ).run(Buffer.from('profile'), Buffer.from('request'))
  const insertEvent = db.prepare(
    `INSERT INTO ai_image_task_events (
      event_id, task_id, revision, type, payload_json, created_at
    ) VALUES (?, 'legacy-preview-task', ?, 'preview', ?, ?)`
  )
  for (let index = 0; index < count; index += 1) {
    insertEvent.run(
      `legacy-preview-event-${index}`,
      index + 1,
      JSON.stringify({
        state: 'running',
        preview: {
          image: `data:image/png;base64,${'A'.repeat(4096)}`,
          base64: 'unsafe-base64',
          data: 'unsafe-data',
          index,
          mimeType: 'image/png'
        }
      }),
      60 + index
    )
  }
}

function trackPreviewMigrationReads(db: DatabaseSync): {
  db: ImageSqliteLike
  previewAllCalls: () => number
  previewRowReads: () => number
} {
  let previewAllCalls = 0
  let previewRowReads = 0
  const isPreviewMigrationRead = (sql: string) =>
    sql.includes('FROM ai_image_task_events') &&
    sql.includes("type = 'preview'")
  const tracked = {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => {
      const statement = db.prepare(sql)
      return {
        run: (...args: unknown[]) =>
          statement.run(...(args as never[])),
        get: (...args: unknown[]) => {
          if (isPreviewMigrationRead(sql)) {
            previewRowReads += 1
          }
          return statement.get(...(args as never[]))
        },
        all: (...args: unknown[]) => {
          if (isPreviewMigrationRead(sql)) {
            previewAllCalls += 1
          }
          return statement.all(...(args as never[]))
        }
      }
    }
  } as unknown as ImageSqliteLike
  return {
    db: tracked,
    previewAllCalls: () => previewAllCalls,
    previewRowReads: () => previewRowReads
  }
}

function insertTask(
  store: ImageTaskStore,
  input: {
    taskId: string
    ownerPluginId: string
    state: AiImageTaskState
    providerId: string
    model?: string
    clientTag?: string
    billed?: 'yes' | 'no' | 'unknown'
  }
): void {
  store.insert({
    taskId: input.taskId,
    correlationId: input.taskId,
    ownerPluginId: input.ownerPluginId,
    clientTag: input.clientTag,
    operation: 'generate',
    model: input.model || 'image-model',
    providerId: input.providerId,
    profileId: 'openai-images',
    profileVersion: '1',
    profileSnapshotEncrypted: Buffer.from('profile'),
    adapterId: 'openai-images',
    adapterVersion: '1',
    requestEncrypted: Buffer.from('request'),
    requestSummaryJson: '{}',
    billed: input.billed || 'no'
  })
  if (input.state !== 'queued') {
    assert.equal(
      store.transition(input.taskId, ['queued'], {
        state: input.state,
        billed: input.billed || 'no'
      }),
      true
    )
  }
}

describe('ImageTaskStore', () => {
  it('filters and searches global image tasks in stable keyset order', () => {
    const db = new DatabaseSync(':memory:')
    let now = 1_000
    const store = new ImageTaskStore(db, { now: () => now })
    insertTask(store, {
      taskId: 'run-b',
      ownerPluginId: 'manga',
      state: 'running',
      providerId: 'vibe',
      clientTag: 'campaign-alpha'
    })
    insertTask(store, {
      taskId: 'run-a',
      ownerPluginId: 'other',
      state: 'running',
      providerId: 'toapis'
    })
    now = 2_000
    insertTask(store, {
      taskId: 'risk',
      ownerPluginId: 'manga',
      state: 'failed',
      billed: 'unknown',
      model: 'gemini-image',
      providerId: 'risk-provider'
    })

    assert.deepEqual(
      store.listSystem({ group: 'active', limit: 10 }).map((task) => task.taskId),
      ['run-b', 'run-a']
    )
    assert.deepEqual(
      store
        .listSystem({ group: 'billing_risk', query: 'GEMINI', limit: 10 })
        .map((task) => task.taskId),
      ['risk']
    )
    assert.deepEqual(
      store
        .listSystem({
          group: 'active',
          limit: 10,
          beforeCreatedAt: 1_000,
          beforeTaskId: 'run-b'
        })
        .map((task) => task.taskId),
      ['run-a']
    )

    assert.deepEqual(
      store.listSystem({ group: 'all', query: 'RUN-B', limit: 10 }).map((task) => task.taskId),
      ['run-b']
    )
    assert.deepEqual(
      store.listSystem({ group: 'all', query: 'MANGA', limit: 10 }).map((task) => task.taskId),
      ['risk', 'run-b']
    )
    assert.deepEqual(
      store.listSystem({ group: 'all', query: 'VIBE', limit: 10 }).map((task) => task.taskId),
      ['run-b']
    )
    assert.deepEqual(
      store
        .listSystem({ group: 'all', query: 'CAMPAIGN-ALPHA', limit: 10 })
        .map((task) => task.taskId),
      ['run-b']
    )
    assert.deepEqual(
      store.list({ ownerPluginId: 'manga', limit: 10 }).map((task) => task.taskId),
      ['risk', 'run-b']
    )
  })

  it('groups completed, failed, blocked, cancelled, and state-risk tasks', () => {
    const db = new DatabaseSync(':memory:')
    let now = 1_000
    const store = new ImageTaskStore(db, { now: () => now })
    insertTask(store, {
      taskId: 'completed-task',
      ownerPluginId: 'manga',
      state: 'completed',
      providerId: 'vibe'
    })
    now += 1
    insertTask(store, {
      taskId: 'failed-task',
      ownerPluginId: 'manga',
      state: 'failed',
      providerId: 'vibe'
    })
    now += 1
    insertTask(store, {
      taskId: 'blocked-task',
      ownerPluginId: 'manga',
      state: 'blocked',
      providerId: 'vibe'
    })
    now += 1
    insertTask(store, {
      taskId: 'cancelled-task',
      ownerPluginId: 'manga',
      state: 'cancelled',
      providerId: 'vibe'
    })
    now += 1
    insertTask(store, {
      taskId: 'unknown-risk-task',
      ownerPluginId: 'manga',
      state: 'unknown',
      providerId: 'vibe',
      billed: 'no'
    })
    now += 1
    insertTask(store, {
      taskId: 'safe-to-retry-risk-task',
      ownerPluginId: 'manga',
      state: 'safe_to_retry',
      providerId: 'vibe',
      billed: 'yes'
    })

    assert.deepEqual(
      store.listSystem({ group: 'completed', limit: 10 }).map((task) => task.taskId),
      ['completed-task']
    )
    assert.deepEqual(
      store
        .listSystem({ group: 'failed_or_blocked', limit: 10 })
        .map((task) => task.taskId),
      ['cancelled-task', 'blocked-task', 'failed-task']
    )
    assert.deepEqual(
      store
        .listSystem({ group: 'billing_risk', limit: 10 })
        .map((task) => task.taskId),
      ['safe-to-retry-risk-task', 'unknown-risk-task']
    )
  })

  it('migrates an existing task table with reconciliation columns', () => {
    const db = new DatabaseSync(':memory:')
    createLegacyTaskSchema(db)

    const store = new ImageTaskStore(db)
    const columns = db
      .prepare('PRAGMA table_info(ai_image_tasks)')
      .all()
      .map((row) => String((row as { name: string }).name))

    for (const column of [
      'binding_id',
      'correlation_id',
      'submit_attempt',
      'reconcile_started_at',
      'resolution_diagnostic_json',
      'output_sources_encrypted',
      'download_attempt',
      'manual_download_resume',
      'download_lease_id',
      'download_lease_expires_at'
    ]) {
      assert.equal(columns.includes(column), true, column)
    }
    const record = store.get('legacy-task')
    assert.equal(record?.state, 'unknown')
    assert.equal(record?.correlationId, 'legacy-task')
    assert.equal(record?.submitAttempt, 0)
    assert.equal(record?.downloadAttempt, 0)
    assert.equal(record?.manualDownloadResume, false)
    assert.equal(record?.reconcileStartedAt, undefined)
    assert.equal(record?.outputSourcesEncrypted, undefined)

    assert.equal(
      store.transition('legacy-task', ['unknown'], { state: 'downloading' }),
      true
    )
    assert.equal(store.incrementDownloadAttempt('legacy-task', 0), true)
    assert.equal(store.incrementDownloadAttempt('legacy-task', 0), false)
    assert.equal(store.get('legacy-task')?.downloadAttempt, 1)

    store.publishEvent('legacy-task', { type: 'output_refreshed' })
    assert.equal(store.hasEventType('legacy-task', 'output_refreshed'), true)

    store.setOutputSources('legacy-task', Buffer.from('encrypted-urls'))
    assert.equal(
      store.get('legacy-task')?.outputSourcesEncrypted?.toString(),
      'encrypted-urls'
    )
  })

  it('allows one store instance to atomically refresh a claimed output URL', async () => {
    const db = new DatabaseSync(':memory:')
    const first = new ImageTaskStore(db, { now: () => 100 })
    const second = new ImageTaskStore(db, { now: () => 200 })
    insertTask(first, {
      taskId: 'refresh-race',
      ownerPluginId: 'plugin-a',
      state: 'downloading',
      providerId: 'provider-a',
      billed: 'yes'
    })
    assert.equal(
      first.transition('refresh-race', ['downloading'], {
        state: 'downloading',
        providerTaskIdEncrypted: Buffer.from('provider-task'),
        statusUrlEncrypted: Buffer.from('https://gateway.example/status')
      }),
      true
    )
    const claim = first.claimDownloadPass('refresh-race', 'lease-a')
    assert.deepEqual(claim, { kind: 'claimed', downloadAttempt: 1 })

    const refreshed = await Promise.all([
      Promise.resolve(first.refreshExpiredOutput('refresh-race', 'lease-a')),
      Promise.resolve(second.refreshExpiredOutput('refresh-race', 'lease-a'))
    ])

    assert.deepEqual(refreshed, [true, false])
    assert.equal(first.get('refresh-race')?.state, 'submitted')
    assert.equal(first.get('refresh-race')?.nextPollAt, 100)
    assert.equal(
      first
        .listEvents('refresh-race')
        .filter((event) => event.type === 'output_refreshed').length,
      1
    )
  })

  it('keeps an active third download pass busy instead of stealing its lease', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 100 })
    insertTask(store, {
      taskId: 'third-pass', ownerPluginId: 'plugin-a', state: 'downloading',
      providerId: 'provider-a', billed: 'yes'
    })
    db.prepare('UPDATE ai_image_tasks SET download_attempt = 2 WHERE task_id = ?')
      .run('third-pass')
    assert.deepEqual(
      store.claimDownloadPass('third-pass', 'owner-lease', 1_000),
      { kind: 'claimed', downloadAttempt: 3 }
    )
    assert.deepEqual(
      store.claimDownloadPass('third-pass', 'contender-lease', 1_000),
      { kind: 'busy' }
    )
  })

  it('reclaims a stale lease without resetting its bounded attempt count', () => {
    const db = new DatabaseSync(':memory:')
    let now = 100
    const store = new ImageTaskStore(db, { now: () => now })
    insertTask(store, {
      taskId: 'stale-lease', ownerPluginId: 'plugin-a', state: 'downloading',
      providerId: 'provider-a', billed: 'yes'
    })
    assert.deepEqual(
      store.claimDownloadPass('stale-lease', 'crashed-owner', 10),
      { kind: 'claimed', downloadAttempt: 1 }
    )
    now = 111
    assert.deepEqual(
      store.claimDownloadPass('stale-lease', 'restarted-owner', 10),
      { kind: 'claimed', downloadAttempt: 2 }
    )
  })

  it('reclaims a manual retained-output lease without consuming its authority', () => {
    const db = new DatabaseSync(':memory:')
    let now = 100
    const first = new ImageTaskStore(db, { now: () => now })
    const second = new ImageTaskStore(db, { now: () => now })
    insertTask(first, {
      taskId: 'manual-reclaim', ownerPluginId: 'plugin-a', state: 'downloading',
      providerId: 'provider-a', billed: 'yes'
    })
    db.prepare(
      `UPDATE ai_image_tasks
       SET download_attempt = 3, manual_download_resume = 1
       WHERE task_id = ?`
    ).run('manual-reclaim')

    assert.deepEqual(
      first.claimDownloadPass('manual-reclaim', 'manual-owner', 10),
      { kind: 'claimed', downloadAttempt: 3 }
    )
    assert.deepEqual(
      second.claimDownloadPass('manual-reclaim', 'manual-contender', 10),
      { kind: 'busy' }
    )
    assert.equal(first.get('manual-reclaim')?.manualDownloadResume, true)
    now = 111
    assert.deepEqual(
      second.claimDownloadPass('manual-reclaim', 'manual-restarted', 10),
      { kind: 'claimed', downloadAttempt: 3 }
    )
    assert.equal(second.get('manual-reclaim')?.manualDownloadResume, true)
    assert.equal(
      second.transitionDownloadLease('manual-reclaim', 'manual-restarted', {
        state: 'failed',
        billed: 'yes',
        manualDownloadResume: false
      }),
      true
    )
    assert.equal(second.get('manual-reclaim')?.manualDownloadResume, false)
  })

  it('completes existing artifacts only after an active lease is stale', () => {
    const db = new DatabaseSync(':memory:')
    let now = 100
    const store = new ImageTaskStore(db, { now: () => now })
    insertTask(store, {
      taskId: 'existing-artifact', ownerPluginId: 'plugin-a', state: 'downloading',
      providerId: 'provider-a', billed: 'yes'
    })
    store.addArtifact({
      taskId: 'existing-artifact', artifactId: 'artifact-existing',
      attachmentId: 'attachment-existing', relativePath: 'attachment-existing',
      mimeType: 'image/png', size: 1, sha256: 'hash', createdAt: new Date(now).toISOString()
    })
    assert.deepEqual(store.claimDownloadPass('existing-artifact', 'owner', 10), {
      kind: 'claimed', downloadAttempt: 1
    })
    assert.equal(store.completeExistingArtifacts('existing-artifact', {
      state: 'completed', billed: 'yes', completedAt: now
    }), false)
    now = 111
    assert.equal(store.completeExistingArtifacts('existing-artifact', {
      state: 'completed', billed: 'yes', completedAt: now
    }), true)
    assert.equal(store.get('existing-artifact')?.downloadLeaseId, undefined)
  })

  it('round-trips pinned image protocol reconciliation metadata', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 25 })
    const record = store.insert({
      taskId: 'metadata-task',
      correlationId: 'metadata-task',
      bindingId: 'gateway-async-image',
      resolutionDiagnosticJson: JSON.stringify({
        matchedBindingId: 'gateway-async-image'
      }),
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })

    assert.equal(record.bindingId, 'gateway-async-image')
    assert.equal(record.correlationId, record.taskId)
    assert.equal(record.submitAttempt, 0)
    assert.equal(record.reconcileStartedAt, undefined)
    assert.deepEqual(JSON.parse(record.resolutionDiagnosticJson || '{}'), {
      matchedBindingId: 'gateway-async-image'
    })
  })

  it('persists transient preview events with a monotonic task revision', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 50 })
    const seen: unknown[] = []
    store.setEventListener((_owner, event) => seen.push(event))
    store.insert({
      taskId: 'preview-task',
      correlationId: 'preview-task',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })

    assert.equal(
      store.publishEvent('preview-task', {
        type: 'preview',
        preview: {
          image: 'data:image/png;base64,cHJldmlldw=='
        }
      }),
      true
    )
    assert.equal(store.get('preview-task')?.revision, 1)
    assert.equal(store.listEvents('preview-task').length, 1)
    assert.doesNotMatch(
      store.listEvents('preview-task')[0].payloadJson,
      /data:image|cHJldmlldw==/
    )
    assert.equal(
      (seen[0] as { type: string }).type,
      'preview'
    )
    assert.equal(
      (seen[0] as { preview: { image: string } }).preview.image,
      'data:image/png;base64,cHJldmlldw=='
    )
  })

  it('preserves safe replay state while sanitizing historical preview plaintext', () => {
    const db = new DatabaseSync(':memory:')
    insertLegacyPreviewFixture(db)

    const migrated = new ImageTaskStore(db)
    const firstPayload =
      migrated.listEvents('legacy-preview-task')[0].payloadJson
    assert.doesNotMatch(
      firstPayload,
      /data:image|unsafe-base64|unsafe-data/
    )
    assert.deepEqual(JSON.parse(firstPayload), {
      state: 'running',
      preview: {
        index: 0,
        mimeType: 'image/png',
        available: true
      }
    })

    const migratedAgain = new ImageTaskStore(db)
    assert.equal(
      migratedAgain.listEvents('legacy-preview-task')[0].payloadJson,
      firstPayload
    )
  })

  it('migrates historical preview payloads one row at a time and never rescans after completion', () => {
    const db = new DatabaseSync(':memory:')
    insertLegacyPreviewFixture(db, 3)
    const tracked = trackPreviewMigrationReads(db)

    new ImageTaskStore(tracked.db)

    assert.equal(tracked.previewAllCalls(), 0)
    assert.equal(tracked.previewRowReads(), 4)
    const readsAfterMigration = tracked.previewRowReads()

    new ImageTaskStore(tracked.db)

    assert.equal(
      tracked.previewRowReads(),
      readsAfterMigration
    )
  })

  it('sets the submit sentinel once and rejects a second submit claim', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 100 })
    store.insert({
      taskId: 't1',
      correlationId: 't1',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    assert.equal(store.markSubmitStarted('t1'), true)
    assert.equal(store.markSubmitStarted('t1'), false)
    assert.equal(store.get('t1')?.submitStartedAt, 100)
  })

  it('uses CAS state transitions and monotonic revisions', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 200 })
    store.insert({
      taskId: 't2',
      correlationId: 't2',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    assert.equal(
      store.transition('t2', ['queued'], { state: 'preparing' }),
      true
    )
    assert.equal(
      store.transition('t2', ['queued'], { state: 'failed' }),
      false
    )
    assert.equal(store.get('t2')?.revision, 1)
  })

  it('never cleans unknown tasks as terminal history', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 10_000 })
    const base = {
      taskId: 't3',
      correlationId: 't3',
      ownerPluginId: 'plugin-a',
      operation: 'generate' as const,
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    }
    store.insert(base)
    store.transition('t3', ['queued'], { state: 'unknown' })
    store.cleanupTerminal(1)
    assert.equal(store.get('t3')?.state, 'unknown')
  })

  it('increments revision and persists an artifact-ready event atomically', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 300 })
    store.insert({
      taskId: 't4',
      correlationId: 't4',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    store.addArtifact({
      artifactId: 'artifact-1',
      taskId: 't4',
      attachmentId: 'attachment-1',
      relativePath: 'attachment-1',
      mimeType: 'image/png',
      size: 3,
      sha256: 'hash',
      createdAt: new Date(300).toISOString()
    })
    assert.equal(store.get('t4')?.revision, 1)
    assert.equal(store.listEvents('t4')[0]?.type, 'artifact_ready')
  })

  it('rejects a task input attachment owned by another plugin', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 400 })
    db.prepare(
      `INSERT INTO ai_attachments (
        attachment_id, owner_plugin_id, relative_path, mime_type, size,
        sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'foreign-input',
      'plugin-b',
      'foreign-input',
      'image/png',
      3,
      'hash',
      400
    )

    assert.throws(
      () =>
        store.insert({
          taskId: 't5',
          correlationId: 't5',
          ownerPluginId: 'plugin-a',
          operation: 'edit',
          model: 'm',
          providerId: 'p',
          profileId: 'openai-images',
          profileVersion: '1',
          adapterId: 'openai-images',
          adapterVersion: '1',
          profileSnapshotEncrypted: Buffer.from('profile'),
          requestEncrypted: Buffer.from('request'),
          requestSummaryJson: '{}',
          attachmentIds: ['foreign-input']
        }),
      /owned by the image task owner/
    )
    assert.equal(store.get('t5'), null)
  })

  it('fails closed when Electron secure storage is unavailable', () => {
    const codec = new ElectronImageSecretCodec({
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ''
    })
    assert.throws(
      () => codec.encrypt('private prompt'),
      /secure storage unavailable/
    )
  })
})
