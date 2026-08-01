import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'
import { downloadImageArtifact } from '../images/artifact-store'
import { ImageTaskStore } from '../images/task-store'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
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

describe('image artifact storage', () => {
  it('guards every redirect and persists the final image hash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-artifact-'))
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    insertTask(tasks)
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      randomId: () => 'attachment-1'
    })
    const responses = [
      new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.example/second' }
      }),
      new Response(null, {
        status: 307,
        headers: { location: 'https://images.example/final.png' }
      }),
      new Response(PNG_1X1, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    ]
    const guarded: string[] = []
    const result = await downloadImageArtifact({
      taskId: 'task-1',
      ownerPluginId: 'plugin-a',
      url: 'https://provider.example/start',
      attachmentStore: attachments,
      taskStore: tasks,
      tempDir: join(root, 'temp'),
      fetchImpl: async () => responses.shift() as Response,
      guard: async (url) => {
        guarded.push(url)
      },
      randomId: () => 'artifact-1'
    })

    assert.deepEqual(guarded, [
      'https://provider.example/start',
      'https://cdn.example/second',
      'https://images.example/final.png'
    ])
    assert.equal(
      result.sha256,
      createHash('sha256').update(PNG_1X1).digest('hex')
    )
    assert.deepEqual(
      await attachments.read('attachment-1', {
        ownerPluginId: 'plugin-a'
      }),
      PNG_1X1
    )
  })

  it('downloads a trusted local result redirected through a cross-origin fake-IP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-artifact-fake-ip-'))
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    insertTask(tasks)
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      randomId: () => 'attachment-fake-ip'
    })
    const responses = [
      new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.example/final.png' }
      }),
      new Response(PNG_1X1, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    ]
    const authorizationHeaders: Array<string | null> = []

    const result = await downloadImageArtifact({
      taskId: 'task-1',
      ownerPluginId: 'plugin-a',
      url: 'http://127.0.0.1:9000/start',
      attachmentStore: attachments,
      taskStore: tasks,
      tempDir: join(root, 'temp'),
      guardOptions: {
        providerOrigin: 'http://127.0.0.1:8000/v1',
        lookup: async (host) =>
          host === 'cdn.example'
            ? [{ address: '198.18.0.29', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }]
      },
      fetchImpl: async (_url, init) => {
        authorizationHeaders.push(
          new Headers(init.headers).get('authorization')
        )
        return responses.shift() as Response
      },
      randomId: () => 'artifact-fake-ip'
    })

    assert.equal(result.mimeType, 'image/png')
    assert.equal(result.size, PNG_1X1.length)
    assert.deepEqual(authorizationHeaders, [null, null])
    assert.deepEqual(
      await attachments.read('attachment-fake-ip', {
        ownerPluginId: 'plugin-a'
      }),
      PNG_1X1
    )
  })

  it('blocks a redirect to a cross-origin private address before fetching it', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-artifact-private-redirect-')
    )
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    insertTask(tasks)
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments')
    })
    let fetchCalls = 0

    await assert.rejects(
      () =>
        downloadImageArtifact({
          taskId: 'task-1',
          ownerPluginId: 'plugin-a',
          url: 'https://provider.example/start',
          attachmentStore: attachments,
          taskStore: tasks,
          tempDir: join(root, 'temp'),
          guardOptions: {
            providerOrigin: 'https://provider.example/v1',
            lookup: async (host) =>
              host === 'internal.example'
                ? [{ address: '10.0.0.8', family: 4 }]
                : [{ address: '93.184.216.34', family: 4 }]
          },
          fetchImpl: async () => {
            fetchCalls += 1
            return new Response(null, {
              status: 302,
              headers: {
                location: 'https://internal.example/final.png'
              }
            })
          }
        }),
      /private network/
    )
    assert.equal(fetchCalls, 1)
  })

  it('removes partial downloads after abort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-artifact-abort-'))
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    insertTask(tasks)
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments')
    })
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
          taskId: 'task-1',
          ownerPluginId: 'plugin-a',
          url: 'https://images.example/final.png',
          attachmentStore: attachments,
          taskStore: tasks,
          tempDir: join(root, 'temp'),
          signal: controller.signal,
          guard: async () => undefined,
          fetchImpl: async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'image/png' }),
              body
            }) as unknown as Response
        }),
      /abort/i
    )
    assert.deepEqual(await readdir(join(root, 'temp')), [])
  })

  it('marks HTTP 404, MIME, size, and invalid content failures permanent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-artifact-permanent-'))
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    insertTask(tasks)
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments')
    })
    const responses = [
      new Response(null, { status: 404 }),
      new Response('not an image', {
        headers: { 'content-type': 'text/plain' }
      }),
      new Response(PNG_1X1, {
        headers: {
          'content-type': 'image/png',
          'content-length': String(PNG_1X1.length)
        }
      }),
      new Response('not an image', {
        headers: { 'content-type': 'image/png' }
      })
    ]
    const errors: Array<Record<string, unknown>> = []
    for (const maxBytes of [undefined, undefined, 1, undefined]) {
      try {
        await downloadImageArtifact({
          taskId: 'task-1',
          ownerPluginId: 'plugin-a',
          url: 'https://images.example/final.png',
          attachmentStore: attachments,
          taskStore: tasks,
          tempDir: join(root, 'temp'),
          maxBytes,
          guard: async () => undefined,
          fetchImpl: async () => responses.shift() as Response
        })
      } catch (error) {
        errors.push(error as Record<string, unknown>)
      }
    }

    assert.equal(errors.length, 4)
    assert.equal(errors[0].statusCode, 404)
    for (const error of errors.slice(1)) {
      assert.equal(error.imageErrorCode, 'download_failed')
      assert.equal(error.imageErrorRetryable, false)
    }
  })
})
