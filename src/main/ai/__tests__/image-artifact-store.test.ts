import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'
import {
  downloadImageArtifact,
  persistInlineImageArtifact
} from '../images/artifact-store'
import {
  ImageTaskService,
  type ResolvedImageExecution
} from '../images/task-service'
import { ImageTaskStore } from '../images/task-store'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const SVG_1X1 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
)
const GIF_1X1 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  'base64'
)

function insertTask(store: ImageTaskStore): void {
  store.insert({
    taskId: 'task-1',
    correlationId: 'task-1',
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
}

async function artifactDependencies(label: string): Promise<{
  root: string
  db: DatabaseSync
  tasks: ImageTaskStore
  attachments: AttachmentStore
}> {
  const root = await mkdtemp(join(tmpdir(), `mulby-artifact-${label}-`))
  const db = new DatabaseSync(':memory:')
  const tasks = new ImageTaskStore(db)
  insertTask(tasks)
  return {
    root,
    db,
    tasks,
    attachments: new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      randomId: () => `attachment-${label}`
    })
  }
}

describe('image artifact storage', () => {
  it('trusts actual PNG bytes instead of result response content types', async () => {
    for (const declaredContentType of [
      undefined,
      'application/octet-stream',
      'text/plain',
      'image/jpeg'
    ]) {
      const { root, tasks, attachments } = await artifactDependencies(
        declaredContentType?.replace(/[^a-z]/g, '') || 'missing'
      )
      const requestedUrls: string[] = []
      const result = await downloadImageArtifact({
        taskId: 'task-1',
        ownerPluginId: 'plugin-a',
        url: 'http://198.18.0.49/result?signature=secret',
        attachmentStore: attachments,
        taskStore: tasks,
        tempDir: join(root, 'temp'),
        resultFetcher: async ({ url }) => {
          requestedUrls.push(url)
          return new Response(PNG_1X1, {
            headers: declaredContentType
              ? { 'content-type': declaredContentType }
              : undefined
          })
        },
        randomId: () => 'artifact-1'
      })

      assert.deepEqual(requestedUrls, [
        'http://198.18.0.49/result?signature=secret'
      ])
      assert.equal(result.mimeType, 'image/png')
      assert.equal(result.sha256, createHash('sha256').update(PNG_1X1).digest('hex'))
    }
  })

  it('rejects corrupt downloaded image data permanently', async () => {
    const { root, tasks, attachments } = await artifactDependencies('corrupt')
    await assert.rejects(
      () =>
        downloadImageArtifact({
          taskId: 'task-1',
          ownerPluginId: 'plugin-a',
          url: 'https://images.example/result',
          attachmentStore: attachments,
          taskStore: tasks,
          tempDir: join(root, 'temp'),
          resultFetcher: async () => new Response('not an image')
        }),
      /Image artifact content is not a valid supported image/
    )
  })

  it('rejects valid but unsupported SVG and GIF image formats permanently', async () => {
    for (const body of [SVG_1X1, GIF_1X1]) {
      const { root, tasks, attachments } = await artifactDependencies('unsupported')
      await assert.rejects(
        () =>
          downloadImageArtifact({
            taskId: 'task-1',
            ownerPluginId: 'plugin-a',
            url: 'https://images.example/result',
            attachmentStore: attachments,
            taskStore: tasks,
            tempDir: join(root, 'temp'),
            resultFetcher: async () => new Response(body)
          }),
        /Image artifact must be PNG, JPEG, or WebP/
      )
    }
  })

  it('rejects declared and streamed downloads beyond the byte limit', async () => {
    const declared = await artifactDependencies('declared-limit')
    await assert.rejects(
      () =>
        downloadImageArtifact({
          taskId: 'task-1', ownerPluginId: 'plugin-a',
          url: 'https://images.example/result', attachmentStore: declared.attachments,
          taskStore: declared.tasks, tempDir: join(declared.root, 'temp'),
          resultFetcher: async () => new Response(PNG_1X1, {
            headers: { 'content-length': String(51 * 1024 * 1024) }
          })
        }),
      /maximum allowed size/
    )

    const streamed = await artifactDependencies('streamed-limit')
    const body = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(50 * 1024 * 1024)
        yield Buffer.alloc(1)
      }
    }
    await assert.rejects(
      () =>
        downloadImageArtifact({
          taskId: 'task-1', ownerPluginId: 'plugin-a',
          url: 'https://images.example/result', attachmentStore: streamed.attachments,
          taskStore: streamed.tasks, tempDir: join(streamed.root, 'temp'),
          resultFetcher: async () => ({ ok: true, status: 200, headers: new Headers(), body }) as unknown as Response
        }),
      /maximum allowed size/
    )
  })

  it('removes partial downloads after abort', async () => {
    const { root, tasks, attachments } = await artifactDependencies('abort')
    const controller = new AbortController()
    const body = {
      async *[Symbol.asyncIterator]() {
        yield PNG_1X1.subarray(0, 8)
        controller.abort()
        yield PNG_1X1.subarray(8)
      }
    }
    await assert.rejects(
      () =>
        downloadImageArtifact({
          taskId: 'task-1', ownerPluginId: 'plugin-a',
          url: 'https://images.example/result', attachmentStore: attachments,
          taskStore: tasks, tempDir: join(root, 'temp'), signal: controller.signal,
          resultFetcher: async () => ({ ok: true, status: 200, headers: new Headers(), body }) as unknown as Response
        }),
      /abort/i
    )
    assert.deepEqual(await readdir(join(root, 'temp')), [])
  })

  it('deletes a late uploaded artifact when its download lease was cancelled', async () => {
    const { root, db, tasks, attachments } = await artifactDependencies('lease-fence')
    assert.equal(tasks.transition('task-1', ['queued'], { state: 'downloading' }), true)
    assert.deepEqual(
      tasks.claimDownloadPass('task-1', 'download-lease', 60_000),
      { kind: 'claimed', downloadAttempt: 1 }
    )
    const originalGetPath = attachments.getPath.bind(attachments)
    let cancelled = false
    const lateCancellingStore = new Proxy(attachments, {
      get(target, property, receiver) {
        if (property !== 'getPath') return Reflect.get(target, property, receiver)
        return (attachmentId: string, owner?: { ownerPluginId: string }) => {
          if (!cancelled) {
            cancelled = true
            new ImageTaskStore(db).cancelDownloadLease('task-1', {
              state: 'cancelled', billed: 'yes', completedAt: Date.now()
            })
          }
          return originalGetPath(attachmentId, owner)
        }
      }
    })
    await assert.rejects(
      () => downloadImageArtifact({
        taskId: 'task-1', ownerPluginId: 'plugin-a',
        url: 'https://images.example/result', attachmentStore: lateCancellingStore,
        taskStore: tasks, tempDir: join(root, 'temp'), expectedDownloadLeaseId: 'download-lease',
        resultFetcher: async () => new Response(PNG_1X1)
      }),
      /lease/i
    )
    assert.equal(tasks.listArtifacts('task-1').length, 0)
    assert.equal(attachments.get('attachment-lease-fence', { ownerPluginId: 'plugin-a' }), null)
    assert.equal(
      tasks.listEvents('task-1').filter((event) => event.type === 'artifact_ready').length,
      0
    )
  })

  it('fences default service inline persistence after its manual lease is cancelled', async () => {
    const { root, db, tasks, attachments } = await artifactDependencies('inline-lease-fence')
    assert.equal(tasks.transition('task-1', ['queued'], {
      state: 'downloading', manualDownloadResume: true
    }), true)
    assert.deepEqual(
      tasks.claimDownloadPass('task-1', 'inline-download-lease', 60_000),
      { kind: 'claimed', downloadAttempt: 0 }
    )
    const originalGetPath = attachments.getPath.bind(attachments)
    let cancelled = false
    const lateCancellingStore = new Proxy(attachments, {
      get(target, property, receiver) {
        if (property !== 'getPath') return Reflect.get(target, property, receiver)
        return (attachmentId: string, owner?: { ownerPluginId: string }) => {
          if (!cancelled) {
            cancelled = true
            new ImageTaskStore(db).cancelDownloadLease('task-1', {
              state: 'cancelled', billed: 'yes', completedAt: Date.now(),
              manualDownloadResume: false
            })
          }
          return originalGetPath(attachmentId, owner)
        }
      }
    })
    const service = new ImageTaskService({
      store: tasks,
      codec: {
        isAvailable: () => true,
        encrypt: (value: string) => Buffer.from(value),
        decrypt: (value: Buffer) => value.toString()
      },
      attachmentStore: lateCancellingStore,
      artifactTempDir: join(root, 'temp'),
      resolveExecution: () => {
        throw new Error('not used by direct persistence')
      },
      executeSubmit: () => {
        throw new Error('not used by direct persistence')
      }
    })
    const persistOutput = (service as unknown as {
      persistOutput(input: {
        taskId: string
        ownerPluginId: string
        output: { base64: string; mimeType: string }
        execution: ResolvedImageExecution
        expectedDownloadLeaseId: string
      }): Promise<unknown>
    }).persistOutput.bind(service)

    await assert.rejects(
      () => persistOutput({
        taskId: 'task-1',
        ownerPluginId: 'plugin-a',
        output: { base64: PNG_1X1.toString('base64'), mimeType: 'image/png' },
        execution: {} as ResolvedImageExecution,
        expectedDownloadLeaseId: 'inline-download-lease'
      }),
      /lease/i
    )
    assert.equal(tasks.listArtifacts('task-1').length, 0)
    assert.equal(attachments.get('attachment-inline-lease-fence', {
      ownerPluginId: 'plugin-a'
    }), null)
  })

  it('derives inline Base64 MIME type from image bytes instead of the caller declaration', async () => {
    const { tasks, attachments } = await artifactDependencies('inline')
    const result = await persistInlineImageArtifact({
      taskId: 'task-1', ownerPluginId: 'plugin-a',
      base64: PNG_1X1.toString('base64'), mimeType: 'text/plain',
      attachmentStore: attachments, taskStore: tasks
    })
    assert.equal(result.mimeType, 'image/png')
  })
})
