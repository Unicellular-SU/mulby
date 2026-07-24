import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { ElectronImageSecretCodec } from '../images/secret-codec'
import { ImageTaskStore } from '../images/task-store'

describe('ImageTaskStore', () => {
  it('persists transient preview events with a monotonic task revision', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 50 })
    const seen: unknown[] = []
    store.setEventListener((_owner, event) => seen.push(event))
    store.insert({
      taskId: 'preview-task',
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

  it('idempotently sanitizes historical preview payload plaintext on startup', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 60 })
    store.insert({
      taskId: 'legacy-preview-task',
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
    db.prepare(
      `INSERT INTO ai_image_task_events (
        event_id, task_id, revision, type, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'legacy-preview-event',
      'legacy-preview-task',
      1,
      'preview',
      JSON.stringify({
        state: 'running',
        preview: {
          image: 'data:image/png;base64,c2VjcmV0LXByZXZpZXc=',
          index: 2,
          mimeType: 'image/png'
        }
      }),
      60
    )

    const migrated = new ImageTaskStore(db)
    const firstPayload =
      migrated.listEvents('legacy-preview-task')[0].payloadJson
    assert.doesNotMatch(
      firstPayload,
      /data:image|c2VjcmV0LXByZXZpZXc=/
    )
    assert.deepEqual(JSON.parse(firstPayload), {
      preview: {
        index: 2,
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

  it('sets the submit sentinel once and rejects a second submit claim', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 100 })
    store.insert({
      taskId: 't1',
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
