import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { ZipArchive, type EntryData } from 'archiver'
import extractZip from 'extract-zip'
import type { AiAttachmentRef } from '../../../shared/types/ai'
import type {
  AttachmentStoreLike,
  CompatibleRemoteInput,
  CompatibleRemoteScope,
  RemoteAttachmentRef
} from '../attachments'
import type { ImageSecretCodec } from '../images/secret-codec'
import {
  ImageTaskExportService,
  resolveSelection
} from '../images/system-task-export'
import { ImageSystemTaskService } from '../images/system-task-service'
import { ImageTaskService } from '../images/task-service'
import { ImageTaskStore } from '../images/task-store'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR42mNk+M/wHwAF/gL+9vM3nQAAAABJRU5ErkJggg==',
  'base64'
)

const METADATA_ONLY = {
  prompt: false,
  base64: false,
  sourceUrls: false,
  imageBinary: false
} as const

interface ExportArtifactManifest {
  artifactId: string
  archivePath?: string
  base64?: string
  errors?: Array<{ code: string }>
}

interface ExportTaskManifest {
  taskId: string
  request: { prompt?: string }
  sourceUrls?: {
    values?: string[]
    unavailableReason?: string
  }
  events: Array<{ eventId: string; revision: number }>
  artifacts: ExportArtifactManifest[]
}

interface ExportManifest {
  formatVersion: number
  missingTaskIds: string[]
  tasks: ExportTaskManifest[]
}

class TestCodec implements ImageSecretCodec {
  isAvailable(): boolean {
    return true
  }

  encrypt(value: string): Buffer {
    return Buffer.from(value, 'utf8')
  }

  decrypt(value: Buffer): string {
    return value.toString('utf8')
  }
}

class ExportAttachmentStore implements AttachmentStoreLike {
  readonly contents = new Map<string, Buffer>()
  readonly failures = new Set<string>()
  readonly readOwners: Array<{ attachmentId: string; ownerPluginId?: string }> = []
  activeReads = 0
  maxActiveReads = 0
  readDelayMs = 0
  readCount = 0
  onFirstRead?: () => void

  async upload(): Promise<AiAttachmentRef> {
    throw new Error('not used')
  }

  get(): AiAttachmentRef | null {
    return null
  }

  getPath(): string | null {
    return null
  }

  async read(
    attachmentId: string,
    owner?: { ownerPluginId: string }
  ): Promise<Buffer> {
    this.readCount += 1
    this.activeReads += 1
    this.maxActiveReads = Math.max(this.maxActiveReads, this.activeReads)
    this.readOwners.push({
      attachmentId,
      ownerPluginId: owner?.ownerPluginId
    })
    try {
      if (this.readCount === 1) this.onFirstRead?.()
      if (this.readDelayMs > 0) {
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, this.readDelayMs)
        })
      }
      if (this.failures.has(attachmentId)) {
        throw new Error('/secret/root/provider-result.png?api-key=do-not-export')
      }
      const content = this.contents.get(attachmentId)
      if (!content) throw new Error('missing test attachment')
      return Buffer.from(content)
    } finally {
      this.activeReads -= 1
    }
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

interface ExportFixture {
  attachments: ExportAttachmentStore
  codec: TestCodec
  db: DatabaseSync
  tempDir: string
  store: ImageTaskStore
  systemTasks: ImageSystemTaskService
  tasks: ImageTaskService
  addTask(input: {
    taskId: string
    state?: 'queued' | 'running' | 'completed'
    ownerPluginId?: string
    prompt?: string
  }): void
  extract(archivePath: string): Promise<{
    directory: string
    names: string[]
    manifest: ExportManifest
  }>
  cleanup(): Promise<void>
}

async function rejectionOf(
  promise: Promise<unknown>
): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof Error)
    return error as Error & { code?: string }
  }
  assert.fail('Expected promise to reject')
}

function assertStableInfrastructureError(
  error: Error & { code?: string },
  forbiddenValues: string[] = []
): void {
  assert.equal(error.message, 'Image task export failed')
  assert.equal(error.code, 'image_task_export_failed')
  assert.equal(error.stack, undefined)
  assert.equal('cause' in error, false)
  const serialized = JSON.stringify({
    name: error.name,
    message: error.message,
    code: error.code,
    stack: error.stack,
    ...('cause' in error ? { cause: error.cause } : {})
  })
  for (const forbidden of forbiddenValues) {
    assert.equal(serialized.includes(forbidden), false)
  }
  assert.doesNotMatch(
    serialized,
    /\/Users\/|\/var\/folders\/|\.tmp-|EISDIR|EEXIST|rename|Invalid time value|system-task-export\.ts/i
  )
}

async function waitForCondition(
  condition: () => boolean,
  label: string
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 5)
    })
  }
  throw new Error(`Timed out waiting for ${label}`)
}

class ControlledZipArchive extends EventEmitter {
  private readonly archive = new ZipArchive({ zlib: { level: 6 } })
  readonly pendingEntries: EntryData[] = []
  abortCalled = false
  abortFailure?: Error

  constructor() {
    super()
    this.archive.on('entry', (entry) => {
      this.pendingEntries.push(entry)
    })
    this.archive.on('warning', (error) => this.emit('warning', error))
    this.archive.on('error', (error) => this.emit('error', error))
  }

  append(
    source: Parameters<ZipArchive['append']>[0],
    data: Parameters<ZipArchive['append']>[1]
  ): this {
    this.archive.append(source, data)
    return this
  }

  pipe(destination: Writable): Writable {
    return this.archive.pipe(destination)
  }

  finalize(): Promise<void> {
    return this.archive.finalize()
  }

  abort(): this {
    this.abortCalled = true
    this.archive.abort()
    if (this.abortFailure) throw this.abortFailure
    return this
  }

  emitWrongEntry(name: string): void {
    this.emit('entry', { name } satisfies Partial<EntryData>)
  }

  releaseEntry(name: string): void {
    const index = this.pendingEntries.findIndex((entry) => entry.name === name)
    assert.notEqual(index, -1, `No pending archive entry named ${name}`)
    const [entry] = this.pendingEntries.splice(index, 1)
    this.emit('entry', entry)
  }
}

async function createExportFixture(): Promise<ExportFixture> {
  const tempDir = await mkdtemp(join(tmpdir(), 'mulby-image-export-'))
  const db = new DatabaseSync(':memory:')
  let clock = 10_000
  const store = new ImageTaskStore(db, { now: () => ++clock })
  const codec = new TestCodec()
  const attachments = new ExportAttachmentStore()
  attachments.contents.set('attachment-a', ONE_PIXEL_PNG)
  attachments.contents.set('attachment-b', ONE_PIXEL_PNG)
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

  const addTask: ExportFixture['addTask'] = (input) => {
    const state = input.state || 'completed'
    store.insert({
      taskId: input.taskId,
      correlationId: input.taskId,
      ownerPluginId: input.ownerPluginId || 'plugin-a',
      operation: 'generate',
      model: 'test-image-model',
      providerId: 'test-provider',
      profileId: 'test-profile',
      profileVersion: '1',
      profileSnapshotEncrypted: codec.encrypt(JSON.stringify({
        endpoint: 'https://secret-root.example/images',
        headers: { authorization: 'api-key' }
      })),
      adapterId: 'test-adapter',
      adapterVersion: '1',
      requestEncrypted: codec.encrypt(JSON.stringify({
        operation: 'generate',
        model: 'test-image-model',
        prompt: input.prompt || `prompt for ${input.taskId}`
      })),
      requestSummaryJson: JSON.stringify({
        operation: 'generate',
        model: 'test-image-model',
        inputCount: 0
      })
    })
    if (state === 'running') {
      assert.equal(store.transition(input.taskId, ['queued'], {
        state: 'running', billed: 'yes'
      }), true)
    } else if (state === 'completed') {
      assert.equal(store.transition(input.taskId, ['queued'], {
        state: 'completed', billed: 'yes', completedAt: ++clock
      }), true)
    }
  }

  addTask({ taskId: 'task-a', prompt: 'draw secret prompt' })
  addTask({ taskId: 'task-b', ownerPluginId: 'plugin-b' })
  store.setOutputSources('task-a', codec.encrypt(JSON.stringify([
    'https://cdn.example/result.png?token=private'
  ])))
  store.addArtifact({
    taskId: 'task-a',
    artifactId: 'artifact-a',
    attachmentId: 'attachment-a',
    relativePath: '../../../../secret-root/provider-file.png',
    mimeType: 'image/png',
    size: ONE_PIXEL_PNG.length,
    width: 1,
    height: 1,
    sha256: 'fixture-hash-a',
    createdAt: new Date(++clock).toISOString()
  })
  store.addArtifact({
    taskId: 'task-b',
    artifactId: 'artifact-b',
    attachmentId: 'attachment-b',
    relativePath: '/absolute/provider-name.png',
    mimeType: 'image/png',
    size: ONE_PIXEL_PNG.length,
    width: 1,
    height: 1,
    sha256: 'fixture-hash-b',
    createdAt: new Date(++clock).toISOString()
  })
  db.prepare(
    `INSERT INTO ai_image_task_events (
      event_id, task_id, revision, type, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    'unsafe-preview-event',
    'task-a',
    20,
    'preview',
    JSON.stringify({
      state: 'completed',
      preview: {
        image: 'data:image/png;base64,private-image-data',
        index: 0,
        mimeType: 'image/png'
      }
    }),
    ++clock
  )

  return {
    attachments,
    codec,
    db,
    tempDir,
    store,
    tasks,
    systemTasks: new ImageSystemTaskService({
      store,
      tasks,
      codec,
      attachmentStore: attachments
    }),
    addTask,
    async extract(archivePath) {
      const directory = await mkdtemp(join(tempDir, 'extracted-'))
      await extractZip(archivePath, { dir: directory })
      const names = (await readdir(directory, {
        recursive: true,
        withFileTypes: true
      }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name)
          .slice(directory.length + 1)
          .replaceAll('\\', '/'))
        .sort()
      const manifest = JSON.parse(
        await readFile(join(directory, 'manifest.json'), 'utf8')
      ) as ExportManifest
      return { directory, names, manifest }
    },
    async cleanup() {
      db.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  }
}

describe('ImageSystemTaskService export', () => {
  it('exports a safe metadata-only manifest by default', async () => {
    const fixture = await createExportFixture()
    try {
      const target = join(fixture.tempDir, 'metadata.zip')
      const result = await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.equal(result.taskCount, 1)
      assert.equal(manifest.formatVersion, 1)
      assert.equal(manifest.tasks[0]?.request.prompt, undefined)
      assert.equal(manifest.tasks[0]?.sourceUrls, undefined)
      assert.equal(manifest.tasks[0]?.artifacts[0]?.base64, undefined)
      assert.deepEqual(names, ['manifest.json'])
      assert.doesNotMatch(
        JSON.stringify(manifest),
        /api-key|authorization|secret-root|private-image-data/i
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('exports explicitly selected sensitive fields and binary entries', async () => {
    const fixture = await createExportFixture()
    try {
      const target = join(fixture.tempDir, 'full.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'selected', taskIds: ['task-a', 'missing', 'task-b', 'task-a'] },
        contents: {
          prompt: true,
          base64: true,
          sourceUrls: true,
          imageBinary: true
        },
        confirmSensitive: true
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.deepEqual(
        manifest.tasks.map((task) => task.taskId),
        ['task-a', 'task-b']
      )
      assert.deepEqual(manifest.missingTaskIds, ['missing'])
      assert.equal(manifest.tasks[0]?.request.prompt, 'draw secret prompt')
      assert.match(
        manifest.tasks[0]?.artifacts[0]?.base64 || '',
        /^[A-Za-z0-9+/]+=*$/
      )
      assert.match(
        manifest.tasks[0]?.sourceUrls?.values?.[0] || '',
        /^https:\/\/cdn\.example/
      )
      assert.ok(names.includes('images/task-a/artifact-a.png'))
      assert.ok(names.includes('images/task-b/artifact-b.png'))
      assert.deepEqual(fixture.attachments.readOwners, [
        { attachmentId: 'attachment-a', ownerPluginId: 'plugin-a' },
        { attachmentId: 'attachment-b', ownerPluginId: 'plugin-b' },
        { attachmentId: 'attachment-a', ownerPluginId: 'plugin-a' },
        { attachmentId: 'attachment-b', ownerPluginId: 'plugin-b' }
      ])
    } finally {
      await fixture.cleanup()
    }
  })

  it('reports only the first 10000 selected ids in stable input order', async () => {
    const fixture = await createExportFixture()
    try {
      const taskIds = Array.from(
        { length: 10_001 },
        (_, index) => `missing-${String(index).padStart(5, '0')}`
      )

      const preview = fixture.systemTasks.previewExport({
        scope: { kind: 'selected', taskIds },
        contents: METADATA_ONLY
      })

      assert.equal(preview.taskCount, 0)
      assert.equal(preview.missingTaskIds.length, 10_000)
      assert.equal(preview.missingTaskIds[0], 'missing-00000')
      assert.equal(preview.missingTaskIds[9_999], 'missing-09999')
      assert.equal(preview.missingTaskIds.includes('missing-10000'), false)
    } finally {
      await fixture.cleanup()
    }
  })

  it('rejects every unconfirmed sensitive content option', async () => {
    const fixture = await createExportFixture()
    try {
      for (const kind of ['prompt', 'base64', 'sourceUrls', 'imageBinary'] as const) {
        const contents = { ...METADATA_ONLY, [kind]: true }
        await assert.rejects(
          fixture.systemTasks.exportArchiveTo({
            scope: { kind: 'current', taskId: 'task-a' },
            contents,
            confirmSensitive: false
          }, join(fixture.tempDir, `${kind}.zip`)),
          /sensitive/i
        )
      }
    } finally {
      await fixture.cleanup()
    }
  })

  it('previews counts and sensitive kinds without reading attachment bytes', async () => {
    const fixture = await createExportFixture()
    try {
      const preview = fixture.systemTasks.previewExport({
        scope: { kind: 'selected', taskIds: ['task-a', 'task-b', 'missing'] },
        contents: {
          prompt: true,
          base64: false,
          sourceUrls: true,
          imageBinary: false
        }
      })

      assert.deepEqual(preview, {
        taskCount: 2,
        artifactCount: 2,
        sourceUrlCount: 1,
        unavailableSourceTaskCount: 1,
        missingTaskIds: ['missing'],
        sensitiveKinds: ['prompt', 'sourceUrls']
      })
      assert.equal(fixture.attachments.readCount, 0)
      assert.doesNotMatch(JSON.stringify(preview), /draw secret|cdn\.example/)
    } finally {
      await fixture.cleanup()
    }
  })

  it('exports every filtered database page', async () => {
    const fixture = await createExportFixture()
    try {
      for (let index = 0; index < 205; index += 1) {
        fixture.addTask({
          taskId: `filtered-${String(index).padStart(3, '0')}`,
          state: index % 2 === 0 ? 'completed' : 'running'
        })
      }
      const target = join(fixture.tempDir, 'filtered.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'filtered', group: 'completed', query: 'filtered-' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target)

      const { manifest } = await fixture.extract(target)
      assert.equal(manifest.tasks.length, 103)
      assert.ok(manifest.tasks.some((task) => task.taskId === 'filtered-000'))
      assert.ok(manifest.tasks.some((task) => task.taskId === 'filtered-204'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps the all-scope task snapshot fixed after export starts', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.attachments.onFirstRead = () => {
        fixture.addTask({ taskId: 'late-task' })
      }
      const target = join(fixture.tempDir, 'snapshot.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'all' },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      const { manifest } = await fixture.extract(target)
      assert.deepEqual(
        manifest.tasks.map((task) => task.taskId).sort(),
        ['task-a', 'task-b']
      )
      assert.ok(fixture.store.get('late-task'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('keeps each task event snapshot fixed while binary entries are written', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.attachments.onFirstRead = () => {
        fixture.db.prepare(
          `INSERT INTO ai_image_task_events (
            event_id, task_id, revision, type, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          'late-event-after-export-start',
          'task-a',
          999,
          'warning',
          JSON.stringify({ state: 'completed' }),
          99_999
        )
      }
      const target = join(fixture.tempDir, 'event-snapshot.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      const { manifest } = await fixture.extract(target)
      const events = manifest.tasks[0]?.events || []
      assert.deepEqual(
        events.map((event) => event.revision),
        [1, 2]
      )
      assert.equal(
        events.some((event) => event.eventId === 'late-event-after-export-start'),
        false
      )
      assert.ok(fixture.store.listEvents('task-a').some(
        (event) => event.eventId === 'late-event-after-export-start'
      ))
    } finally {
      await fixture.cleanup()
    }
  })

  it('exports every all-scope database page beyond the first 100 tasks', async () => {
    const fixture = await createExportFixture()
    try {
      for (let index = 0; index < 125; index += 1) {
        fixture.addTask({
          taskId: `all-page-${String(index).padStart(3, '0')}`,
          state: 'completed'
        })
      }
      const target = join(fixture.tempDir, 'all-pages.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'all' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target)

      const { manifest } = await fixture.extract(target)
      assert.equal(manifest.tasks.length, 127)
      assert.ok(manifest.tasks.some((task) => task.taskId === 'all-page-000'))
      assert.ok(manifest.tasks.some((task) => task.taskId === 'all-page-124'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('exports all sanitized event pages without retained preview data', async () => {
    const fixture = await createExportFixture()
    try {
      const insertEvent = fixture.db.prepare(
        `INSERT INTO ai_image_task_events (
          event_id, task_id, revision, type, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      for (let revision = 21; revision <= 125; revision += 1) {
        insertEvent.run(
          `event-${revision}`,
          'task-a',
          revision,
          'progress',
          JSON.stringify({ state: 'completed', progress: revision / 200 }),
          20_000 + revision
        )
      }
      fixture.db.prepare(
        'UPDATE ai_image_tasks SET revision = ? WHERE task_id = ?'
      ).run(125, 'task-a')
      const target = join(fixture.tempDir, 'events.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target)

      const { manifest } = await fixture.extract(target)
      assert.equal(manifest.tasks[0]?.events.length, 108)
      assert.doesNotMatch(
        JSON.stringify(manifest.tasks[0]?.events),
        /data:image|private-image-data|base64/i
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('projects historical task and event errors without secret extension fields', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.db.prepare(
        'UPDATE ai_image_tasks SET error_json = ? WHERE task_id = ?'
      ).run(JSON.stringify({
        code: 'download_failed',
        phase: 'download',
        message: 'failed at /secret/root?api-key=private',
        retryable: false,
        billed: 'yes',
        providerCode: 'https://provider.example/private?token=value',
        details: {
          authorization: 'Bearer secret',
          stack: '/secret/root/provider.ts:10'
        }
      }), 'task-a')
      fixture.db.prepare(
        `INSERT INTO ai_image_task_events (
          event_id, task_id, revision, type, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        'legacy-unsafe-error',
        'task-a',
        21,
        'warning',
        JSON.stringify({
          state: 'completed',
          error: {
            code: 'download_failed',
            phase: 'download',
            message: 'https://provider.example/file?api-key=private',
            retryable: false,
            billed: 'yes',
            details: { prompt: 'secret prompt', stack: '/secret/root/file.ts' }
          },
          artifact: {
            artifactId: 'artifact-a',
            attachmentId: 'attachment-a',
            mimeType: 'image/png',
            size: ONE_PIXEL_PNG.length,
            sha256: 'fixture-hash-a',
            createdAt: new Date(40_000).toISOString(),
            relativePath: '../../../../secret-root/provider-file.png'
          },
          usage: {
            source: 'provider',
            generatedImages: 1,
            apiKey: 'private'
          }
        }),
        40_000
      )
      const target = join(fixture.tempDir, 'historical-errors.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target)

      const { manifest } = await fixture.extract(target)
      const serialized = JSON.stringify(manifest)
      assert.doesNotMatch(
        serialized,
        /api-key|authorization|secret-root|provider\.example|secret prompt/i
      )
      assert.deepEqual(
        (manifest.tasks[0] as ExportTaskManifest & {
          error?: Record<string, unknown>
        }).error,
        {
          code: 'download_failed',
          phase: 'download',
          message: 'Image task failed',
          retryable: false,
          billed: 'yes'
        }
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('records stable historical-source and missing-artifact reasons', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.attachments.failures.add('attachment-b')
      const target = join(fixture.tempDir, 'partial.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-b' },
        contents: {
          ...METADATA_ONLY,
          base64: true,
          sourceUrls: true,
          imageBinary: true
        },
        confirmSensitive: true
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.equal(
        manifest.tasks[0]?.sourceUrls?.unavailableReason,
        'historical_source_not_retained'
      )
      assert.deepEqual(
        manifest.tasks[0]?.artifacts[0]?.errors,
        [
          { code: 'image_binary_read_failed' },
          { code: 'base64_read_failed' }
        ]
      )
      assert.deepEqual(names, ['manifest.json'])
      assert.doesNotMatch(
        JSON.stringify(manifest),
        /secret\/root|provider-result|api-key/i
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('never creates traversal entries from task, artifact, or provider paths', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.addTask({ taskId: 'task-safe' })
      fixture.store.addArtifact({
        taskId: 'task-safe',
        artifactId: '../escape',
        attachmentId: 'attachment-a',
        relativePath: '../../outside.png',
        mimeType: 'image/png',
        size: ONE_PIXEL_PNG.length,
        sha256: 'unsafe-id-fixture',
        createdAt: new Date(30_000).toISOString()
      })
      const target = join(fixture.tempDir, 'safe-paths.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'task-safe' },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.deepEqual(
        manifest.tasks[0]?.artifacts[0]?.errors,
        [{ code: 'invalid_artifact_identifier' }]
      )
      assert.deepEqual(names, ['manifest.json'])
      for (const name of names) {
        assert.equal(name.includes('..'), false)
        assert.equal(name.startsWith('/'), false)
      }
    } finally {
      await fixture.cleanup()
    }
  })

  it('rejects a traversal task id even when the artifact id is safe', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.addTask({ taskId: '../unsafe-task' })
      fixture.store.addArtifact({
        taskId: '../unsafe-task',
        artifactId: 'safe-artifact',
        attachmentId: 'attachment-a',
        relativePath: 'provider-name.png',
        mimeType: 'image/png',
        size: ONE_PIXEL_PNG.length,
        sha256: 'unsafe-task-fixture',
        createdAt: new Date(31_000).toISOString()
      })
      const target = join(fixture.tempDir, 'unsafe-task.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: '../unsafe-task' },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.deepEqual(
        manifest.tasks[0]?.artifacts[0]?.errors,
        [{ code: 'invalid_artifact_identifier' }]
      )
      assert.deepEqual(names, ['manifest.json'])
    } finally {
      await fixture.cleanup()
    }
  })

  it('records unsupported image MIME types without creating binary entries', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.addTask({ taskId: 'unsupported-mime-task' })
      fixture.store.addArtifact({
        taskId: 'unsupported-mime-task',
        artifactId: 'artifact-gif',
        attachmentId: 'attachment-a',
        relativePath: 'provider-name.gif',
        mimeType: 'image/gif',
        size: ONE_PIXEL_PNG.length,
        sha256: 'unsupported-mime-fixture',
        createdAt: new Date(32_000).toISOString()
      })
      const target = join(fixture.tempDir, 'unsupported-mime.zip')
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'current', taskId: 'unsupported-mime-task' },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      const { manifest, names } = await fixture.extract(target)
      assert.deepEqual(
        manifest.tasks[0]?.artifacts[0]?.errors,
        [{ code: 'unsupported_artifact_mime_type' }]
      )
      assert.deepEqual(names, ['manifest.json'])
      assert.equal(fixture.attachments.readCount, 0)
    } finally {
      await fixture.cleanup()
    }
  })

  it('reads at most one artifact at a time with each task real owner', async () => {
    const fixture = await createExportFixture()
    try {
      fixture.attachments.readDelayMs = 5
      await fixture.systemTasks.exportArchiveTo({
        scope: { kind: 'selected', taskIds: ['task-a', 'task-b'] },
        contents: {
          ...METADATA_ONLY,
          base64: true,
          imageBinary: true
        },
        confirmSensitive: true
      }, join(fixture.tempDir, 'sequential.zip'))

      assert.equal(fixture.attachments.maxActiveReads, 1)
      assert.deepEqual(fixture.attachments.readOwners, [
        { attachmentId: 'attachment-a', ownerPluginId: 'plugin-a' },
        { attachmentId: 'attachment-b', ownerPluginId: 'plugin-b' },
        { attachmentId: 'attachment-a', ownerPluginId: 'plugin-a' },
        { attachmentId: 'attachment-b', ownerPluginId: 'plugin-b' }
      ])
    } finally {
      await fixture.cleanup()
    }
  })

  it('waits for the matching archive entry before reading the next binary', async () => {
    const fixture = await createExportFixture()
    try {
      const archive = new ControlledZipArchive()
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        createArchive: () => archive
      })
      const target = join(fixture.tempDir, 'entry-gate.zip')
      const exporting = exporter.exportTo({
        scope: { kind: 'selected', taskIds: ['task-a', 'task-b'] },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      await waitForCondition(
        () => archive.pendingEntries.some(
          (entry) => entry.name === 'images/task-a/artifact-a.png'
        ),
        'first pending binary entry'
      )
      assert.equal(fixture.attachments.readCount, 1)
      archive.emitWrongEntry('images/task-a/not-the-artifact.png')
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 20)
      })
      assert.equal(fixture.attachments.readCount, 1)

      archive.releaseEntry('images/task-a/artifact-a.png')
      await waitForCondition(
        () => fixture.attachments.readCount === 2 &&
          archive.pendingEntries.some(
            (entry) => entry.name === 'images/task-b/artifact-b.png'
          ),
        'second pending binary entry'
      )
      archive.releaseEntry('images/task-b/artifact-b.png')
      await exporting

      const { names } = await fixture.extract(target)
      assert.deepEqual(names, [
        'images/task-a/artifact-a.png',
        'images/task-b/artifact-b.png',
        'manifest.json'
      ])
    } finally {
      await fixture.cleanup()
    }
  })

  it('aborts and cleans a stable archive error while waiting for entry', async () => {
    const fixture = await createExportFixture()
    try {
      const archive = new ControlledZipArchive()
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        createArchive: () => archive,
        randomId: () => 'archive-failure'
      })
      const target = join(fixture.tempDir, 'archive-failure.zip')
      const exporting = exporter.exportTo({
        scope: { kind: 'selected', taskIds: ['task-a', 'task-b'] },
        contents: { ...METADATA_ONLY, imageBinary: true },
        confirmSensitive: true
      }, target)

      await waitForCondition(
        () => archive.pendingEntries.some(
          (entry) => entry.name === 'images/task-a/artifact-a.png'
        ),
        'archive entry before injected error'
      )
      archive.emit(
        'error',
        new Error(`${target}/.tmp-secret provider-url api-key`)
      )
      const error = await rejectionOf(exporting)

      assert.equal(archive.abortCalled, true)
      assertStableInfrastructureError(error, [
        fixture.tempDir,
        target,
        'archive-failure',
        'tmp-secret',
        'provider-url',
        'api-key'
      ])
      assert.deepEqual(await readdir(fixture.tempDir), [])
    } finally {
      await fixture.cleanup()
    }
  })

  it('maps archive construction failure before creating any temp output', async () => {
    const fixture = await createExportFixture()
    try {
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        createArchive: () => {
          throw new Error('/secret/provider-url?api-key=value')
        },
        randomId: () => 'constructor-failure'
      })
      const target = join(fixture.tempDir, 'constructor-failure.zip')
      const error = await rejectionOf(exporter.exportTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target))
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 25)
      })

      assertStableInfrastructureError(error, [
        fixture.tempDir,
        target,
        'constructor-failure',
        '/secret/provider-url?api-key=value',
        'secret',
        'provider-url',
        'api-key'
      ])
      assert.deepEqual(await readdir(fixture.tempDir), [])
    } finally {
      await fixture.cleanup()
    }
  })

  it('aborts a constructed archive when write stream creation rejects a NUL destination', async () => {
    const fixture = await createExportFixture()
    try {
      const archive = new ControlledZipArchive()
      archive.abortFailure = new Error(`${fixture.tempDir}/abort-secret`)
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        createArchive: () => archive,
        randomId: () => 'nul-destination'
      })
      const target = join(fixture.tempDir, 'secret\0-destination.zip')
      const error = await rejectionOf(exporter.exportTo({
        scope: { kind: 'current', taskId: 'task-a' },
        contents: METADATA_ONLY,
        confirmSensitive: false
      }, target))

      assert.equal(archive.abortCalled, true)
      assertStableInfrastructureError(error, [
        fixture.tempDir,
        target,
        'nul-destination',
        'abort-secret'
      ])
      assert.doesNotMatch(
        JSON.stringify({
          name: error.name,
          message: error.message,
          code: error.code,
          stack: error.stack,
          ...('cause' in error ? { cause: error.cause } : {})
        }),
        /\\u0000|ERR_INVALID_ARG_VALUE|The argument 'path'|must be a string/i
      )
      assert.deepEqual(await readdir(fixture.tempDir), [])
    } finally {
      await fixture.cleanup()
    }
  })

  it('cleans same-directory temporary files when the destination rename fails', async () => {
    const fixture = await createExportFixture()
    try {
      const sensitiveDirectory = join(fixture.tempDir, 'secret-root-provider-url')
      await mkdir(sensitiveDirectory)
      const target = join(sensitiveDirectory, 'blocked.zip')
      await mkdir(target)
      const error = await rejectionOf(
        fixture.systemTasks.exportArchiveTo({
          scope: { kind: 'current', taskId: 'task-a' },
          contents: METADATA_ONLY,
          confirmSensitive: false
        }, target)
      )
      assertStableInfrastructureError(error, [
        fixture.tempDir,
        sensitiveDirectory,
        target,
        'secret-root-provider-url',
        'blocked.zip'
      ])

      const names = await readdir(sensitiveDirectory)
      assert.deepEqual(names, ['blocked.zip'])
    } finally {
      await fixture.cleanup()
    }
  })

  it('does not delete an existing file when wx temporary creation collides', async () => {
    const fixture = await createExportFixture()
    try {
      const target = join(fixture.tempDir, 'collision.zip')
      const existingTemporary = join(
        fixture.tempDir,
        '.collision.zip.tmp-fixed-id'
      )
      await writeFile(existingTemporary, 'owned by another export', 'utf8')
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        randomId: () => 'fixed-id'
      })

      const error = await rejectionOf(
        exporter.exportTo({
          scope: { kind: 'current', taskId: 'task-a' },
          contents: METADATA_ONLY,
          confirmSensitive: false
        }, target)
      )
      assertStableInfrastructureError(error, [
        fixture.tempDir,
        target,
        existingTemporary,
        'collision.zip',
        'fixed-id'
      ])
      assert.equal(
        await readFile(existingTemporary, 'utf8'),
        'owned by another export'
      )
    } finally {
      await fixture.cleanup()
    }
  })

  it('waits for an early output open to settle before cleaning its temp file', async () => {
    const fixture = await createExportFixture()
    try {
      const exporter = new ImageTaskExportService({
        store: fixture.store,
        tasks: fixture.tasks,
        codec: fixture.codec,
        attachmentStore: fixture.attachments,
        resolveSelection: (selection) =>
          resolveSelection(fixture.store, selection),
        now: () => Number.NaN,
        randomId: () => 'early-failure'
      })

      const target = join(fixture.tempDir, 'early.zip')
      const error = await rejectionOf(
        exporter.exportTo({
          scope: { kind: 'current', taskId: 'task-a' },
          contents: METADATA_ONLY,
          confirmSensitive: false
        }, target)
      )
      assertStableInfrastructureError(error, [
        fixture.tempDir,
        target,
        'early.zip',
        'early-failure',
        'Invalid time value'
      ])
      assert.deepEqual(await readdir(fixture.tempDir), [])
    } finally {
      await fixture.cleanup()
    }
  })
})
