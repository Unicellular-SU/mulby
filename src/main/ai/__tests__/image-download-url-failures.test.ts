import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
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

describe('image download result URLs', () => {
  it('does not block private-style result URLs before the injected result fetcher', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-download-url-'))
    const db = new DatabaseSync(':memory:')
    const tasks = new ImageTaskStore(db)
    tasks.insert({
      taskId: 'download-task', correlationId: 'download-task', ownerPluginId: 'plugin-a',
      operation: 'generate', model: 'm', providerId: 'p', profileId: 'openai-images',
      profileVersion: '1', adapterId: 'openai-images', adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'), requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    const attachments = new AttachmentStore({ db, rootDir: join(root, 'attachments') })
    const url = 'http://127.0.0.1:9000/result?signature=secret'
    const received: string[] = []

    const result = await downloadImageArtifact({
      taskId: 'download-task', ownerPluginId: 'plugin-a', url,
      attachmentStore: attachments, taskStore: tasks, tempDir: join(root, 'temp'),
      resultFetcher: async ({ url: fetchedUrl }) => {
        received.push(fetchedUrl)
        return new Response(PNG_1X1)
      }
    })

    assert.deepEqual(received, [url])
    assert.equal(result.mimeType, 'image/png')
  })
})
