import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiAttachmentRef } from '../../../shared/types/ai'
import type {
  AttachmentStoreLike,
  CompatibleRemoteInput,
  CompatibleRemoteScope,
  RemoteAttachmentRef
} from '../attachments'
import { ImageTaskService } from '../images/task-service'
import { ImageSystemTaskService } from '../images/system-task-service'
import type { ImageSecretCodec } from '../images/secret-codec'
import { ImageTaskStore } from '../images/task-store'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR42mNk+M/wHwAF/gL+9vM3nQAAAABJRU5ErkJggg==',
  'base64'
)

class TestCodec implements ImageSecretCodec {
  decryptCalls = 0
  failOnDecrypt = false

  isAvailable(): boolean {
    return true
  }

  encrypt(value: string): Buffer {
    return Buffer.from(value, 'utf8')
  }

  decrypt(value: Buffer): string {
    this.decryptCalls += 1
    if (this.failOnDecrypt) throw new Error('test decrypt failure')
    return value.toString('utf8')
  }
}

class TestAttachmentStore implements AttachmentStoreLike {
  lastReadOwner?: string

  async upload(): Promise<AiAttachmentRef> {
    throw new Error('not used')
  }

  get(): AiAttachmentRef | null {
    return null
  }

  getPath(): string | null {
    return null
  }

  async read(_attachmentId: string, owner?: { ownerPluginId: string }): Promise<Buffer> {
    this.lastReadOwner = owner?.ownerPluginId
    return ONE_PIXEL_PNG
  }

  async delete(): Promise<void> {}

  getRemote(
    _attachmentId: string,
    _input: CompatibleRemoteScope
  ): RemoteAttachmentRef | null {
    return null
  }

  setRemote(
    _attachmentId: string,
    _input: CompatibleRemoteInput
  ): void {}
}

function createSystemTaskFixture(): {
  codec: TestCodec
  attachments: TestAttachmentStore
  db: DatabaseSync
  systemTasks: ImageSystemTaskService
  store: ImageTaskStore
} {
  const db = new DatabaseSync(':memory:')
  let now = 1_000
  const store = new ImageTaskStore(db, { now: () => ++now })
  const codec = new TestCodec()
  const attachments = new TestAttachmentStore()
  const tasks = new ImageTaskService({
    store,
    codec,
    attachmentStore: attachments,
    resolveExecution: () => {
      throw new Error('not used')
    },
    executeSubmit: () => {
      throw new Error('not used')
    }
  })

  const insertTask = (input: {
    taskId: string
    ownerPluginId: string
    state: 'queued' | 'running' | 'completed'
    createdAt: number
  }) => {
    store.insert({
      taskId: input.taskId,
      correlationId: input.taskId,
      ownerPluginId: input.ownerPluginId,
      operation: 'generate',
      model: 'test-image-model',
      providerId: 'test-provider',
      profileId: 'test-profile',
      profileVersion: '1',
      profileSnapshotEncrypted: codec.encrypt(JSON.stringify({
        capabilities: {
          lifecycle: {
            mode: 'async',
            nativePreview: true,
            cancellable: true
          }
        },
        endpoint: 'https://secret.example/images',
        headers: { authorization: 'secret' }
      })),
      adapterId: 'test-adapter',
      adapterVersion: '1',
      requestEncrypted: codec.encrypt(JSON.stringify({
        operation: 'generate',
        model: 'test-image-model',
        prompt: input.taskId === 'task-a' ? 'draw secret prompt' : 'other prompt'
      })),
      requestSummaryJson: JSON.stringify({
        operation: 'generate',
        model: 'test-image-model',
        inputCount: 0
      })
    })
    if (input.state === 'running') {
      assert.equal(store.transition(input.taskId, ['queued'], {
        state: 'running', billed: 'yes'
      }), true)
    } else if (input.state === 'completed') {
      assert.equal(store.transition(input.taskId, ['queued'], {
        state: 'completed',
        billed: 'yes',
        completedAt: input.createdAt + 1
      }), true)
    }
  }

  insertTask({
    taskId: 'task-a',
    ownerPluginId: 'plugin-a',
    state: 'queued',
    createdAt: 1_000
  })
  insertTask({
    taskId: 'task-b',
    ownerPluginId: 'plugin-b',
    state: 'running',
    createdAt: 2_000
  })
  store.setOutputSources('task-a', codec.encrypt(JSON.stringify([
    'https://cdn.example/result.png?token=private'
  ])))
  assert.equal(store.transition('task-a', ['queued'], {
    state: 'completed',
    billed: 'yes',
    completedAt: 3_000
  }), true)
  store.addArtifact({
    taskId: 'task-a',
    artifactId: 'artifact-a',
    attachmentId: 'attachment-a',
    relativePath: 'never-expose-this-path.png',
    mimeType: 'image/png',
    size: ONE_PIXEL_PNG.length,
    width: 1,
    height: 1,
    sha256: 'fixture-hash',
    createdAt: new Date(3_000).toISOString()
  })
  store.addArtifact({
    taskId: 'task-b',
    artifactId: 'artifact-b',
    attachmentId: 'attachment-b',
    relativePath: 'another-private-path.png',
    mimeType: 'image/png',
    size: ONE_PIXEL_PNG.length,
    width: 1,
    height: 1,
    sha256: 'fixture-hash-b',
    createdAt: new Date(4_000).toISOString()
  })
  db.prepare(
    `INSERT INTO ai_image_task_events (
      event_id, task_id, revision, type, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    'legacy-unsafe-preview',
    'task-a',
    3,
    'preview',
    JSON.stringify({
      state: 'completed',
      preview: {
        image: 'data:image/png;base64,private-image-data',
        index: 0,
        mimeType: 'image/png'
      }
    }),
    5_000
  )

  return {
    codec,
    attachments,
    db,
    store,
    systemTasks: new ImageSystemTaskService({
      store,
      tasks,
      codec,
      attachmentStore: attachments
    })
  }
}

describe('ImageSystemTaskService', () => {
  it('lists cross-owner summaries without decrypting requests', () => {
    const fixture = createSystemTaskFixture()
    fixture.codec.failOnDecrypt = true

    const page = fixture.systemTasks.list({ group: 'all', limit: 20 })

    assert.deepEqual(
      page.tasks.map((task) => task.ownerPluginId),
      ['plugin-b', 'plugin-a']
    )
    assert.equal(fixture.codec.decryptCalls, 0)
  })

  it('decrypts details lazily and paginates sanitized events', async () => {
    const fixture = createSystemTaskFixture()

    const detail = await fixture.systemTasks.getDetail({ taskId: 'task-a' })
    assert.equal(detail?.fullRequest?.prompt, 'draw secret prompt')
    assert.equal(detail?.ownerPluginId, 'plugin-a')
    assert.deepEqual(detail?.lifecycle, {
      mode: 'async', nativePreview: true, cancellable: true
    })
    assert.equal(detail?.lifecycleUnavailableReason, undefined)
    assert.doesNotMatch(JSON.stringify(detail), /secret\.example|authorization/)

    const first = fixture.systemTasks.listEvents({ taskId: 'task-a', limit: 1 })
    assert.equal(first.events.length, 1)
    assert.ok(first.nextCursor)
    const events = fixture.systemTasks.listEvents({ taskId: 'task-a' })
    assert.equal(events.events.at(-1)?.revision, 3)
    assert.deepEqual(events.events.at(-1)?.preview, {
      available: true, index: 0, mimeType: 'image/png'
    })
    assert.doesNotMatch(
      JSON.stringify(events),
      /data:image|base64|private-image-data/
    )
  })

  it('reports a fail-closed current cancellation expectation instead of trusting profile capability', async () => {
    const fixture = createSystemTaskFixture()

    const detail = await fixture.systemTasks.getDetail({ taskId: 'task-b' })

    assert.equal(detail?.lifecycle?.cancellable, true)
    assert.deepEqual(detail?.cancelExpectation, {
      scope: 'local',
      remoteMayContinue: true
    })
    assert.doesNotMatch(JSON.stringify(detail), /cancelUrl|secret\.example/)
  })

  it('returns only a bounded system thumbnail for a task artifact', async () => {
    const fixture = createSystemTaskFixture()

    const preview = await fixture.systemTasks.getArtifactPreview({
      taskId: 'task-a', artifactId: 'artifact-a'
    })

    assert.equal(preview.mimeType, 'image/webp')
    assert.match(preview.dataUrl, /^data:image\/webp;base64,/)
    assert.equal(fixture.attachments.lastReadOwner, 'plugin-a')
    await assert.rejects(
      fixture.systemTasks.getArtifactPreview({
        taskId: 'task-a', artifactId: 'missing-artifact'
      }),
      /Image artifact preview unavailable: task-a\/missing-artifact/
    )
    await assert.rejects(
      fixture.systemTasks.getArtifactPreview({
        taskId: 'task-a',
        artifactId: 'artifact-b'
      }),
      /Image artifact preview unavailable: task-a\/artifact-b/
    )
  })

  it('keeps the public summary when detail decryption fails', async () => {
    const fixture = createSystemTaskFixture()
    fixture.codec.failOnDecrypt = true

    const detail = await fixture.systemTasks.getDetail({ taskId: 'task-a' })

    assert.equal(detail?.ownerPluginId, 'plugin-a')
    assert.equal(detail?.fullRequest, undefined)
    assert.equal(detail?.fullRequestUnavailableReason, 'decrypt_failed')
    assert.equal(detail?.lifecycle, undefined)
    assert.equal(detail?.lifecycleUnavailableReason, 'decrypt_failed')
    assert.equal(detail?.profileId, 'test-profile')
    assert.equal(detail?.profileVersion, '1')
    assert.equal(detail?.sourceExport.available, false)
    assert.equal(detail?.sourceExport.unavailableReason, 'decrypt_failed')
    assert.doesNotMatch(
      JSON.stringify(detail),
      /secret\.example|authorization|endpoint|headers/
    )
  })

  it('fails closed when a retained profile lifecycle is invalid', async () => {
    const fixture = createSystemTaskFixture()
    fixture.db.prepare(
      'UPDATE ai_image_tasks SET profile_snapshot_encrypted = ? WHERE task_id = ?'
    ).run(
      fixture.codec.encrypt(JSON.stringify({
        capabilities: {
          lifecycle: {
            mode: 'async',
            nativePreview: true,
            cancellable: 'yes'
          }
        },
        endpoint: 'https://secret-profile.example/images',
        headers: { authorization: 'private-profile-token' }
      })),
      'task-a'
    )

    const detail = await fixture.systemTasks.getDetail({ taskId: 'task-a' })

    assert.equal(detail?.lifecycle, undefined)
    assert.equal(detail?.lifecycleUnavailableReason, 'decrypt_failed')
    assert.equal(detail?.profileId, 'test-profile')
    assert.equal(detail?.profileVersion, '1')
    assert.doesNotMatch(
      JSON.stringify(detail),
      /secret-profile|private-profile-token|endpoint|headers/
    )
  })

  it('distinguishes a historical task with no retained profile snapshot', async () => {
    const fixture = createSystemTaskFixture()
    fixture.db.prepare(
      'UPDATE ai_image_tasks SET profile_snapshot_encrypted = ? WHERE task_id = ?'
    ).run(Buffer.alloc(0), 'task-a')

    const detail = await fixture.systemTasks.getDetail({ taskId: 'task-a' })

    assert.equal(detail?.lifecycle, undefined)
    assert.equal(
      detail?.lifecycleUnavailableReason,
      'historical_profile_not_retained'
    )
    assert.equal(detail?.profileId, 'test-profile')
    assert.equal(detail?.profileVersion, '1')
  })

  it('reports retained-source availability without exposing source URLs', async () => {
    const fixture = createSystemTaskFixture()
    fixture.store.setOutputSources('task-a', fixture.codec.encrypt('[]'))

    const base64Only = await fixture.systemTasks.getDetail({ taskId: 'task-a' })
    assert.deepEqual(base64Only?.sourceExport, {
      available: false,
      urlCount: 0,
      unavailableReason: 'provider_returned_no_urls'
    })

    fixture.db.prepare(
      'UPDATE ai_image_tasks SET output_sources_encrypted = NULL WHERE task_id = ?'
    ).run('task-a')
    const historical = await fixture.systemTasks.getDetail({ taskId: 'task-a' })
    assert.deepEqual(historical?.sourceExport, {
      available: false,
      urlCount: 0,
      unavailableReason: 'historical_source_not_retained'
    })
  })

  it('fails closed for mixed or oversized retained-source snapshots', async () => {
    const fixture = createSystemTaskFixture()

    fixture.store.setOutputSources(
      'task-a',
      fixture.codec.encrypt(JSON.stringify([
        'https://cdn.example/result.png',
        7
      ]))
    )
    assert.deepEqual(
      (await fixture.systemTasks.getDetail({ taskId: 'task-a' }))?.sourceExport,
      {
        available: false,
        urlCount: 0,
        unavailableReason: 'decrypt_failed'
      }
    )

    fixture.store.setOutputSources(
      'task-a',
      fixture.codec.encrypt(JSON.stringify(
        Array.from({ length: 101 }, (_, index) =>
          `https://cdn.example/${index}.png`
        )
      ))
    )
    assert.deepEqual(
      (await fixture.systemTasks.getDetail({ taskId: 'task-a' }))?.sourceExport,
      {
        available: false,
        urlCount: 0,
        unavailableReason: 'decrypt_failed'
      }
    )
  })

  it('omits data URLs masquerading as preview MIME types', () => {
    const fixture = createSystemTaskFixture()
    fixture.db.prepare(
      `INSERT INTO ai_image_task_events (
        event_id, task_id, revision, type, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'unsafe-preview-mime',
      'task-a',
      4,
      'preview',
      JSON.stringify({
        state: 'completed',
        preview: {
          available: true,
          index: 1,
          mimeType: 'data:image/png;base64,private-image-data'
        }
      }),
      6_000
    )

    const events = fixture.systemTasks.listEvents({ taskId: 'task-a' })

    assert.deepEqual(events.events.at(-1)?.preview, {
      available: true,
      index: 1
    })
    assert.doesNotMatch(
      JSON.stringify(events),
      /data:image|base64|private-image-data/
    )
  })
})
