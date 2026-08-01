import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'
import { downloadImageArtifact } from '../images/artifact-store'
import { ImageTaskStore } from '../images/task-store'
import { validateImageUrl } from '../images/url-guard'
import { createImageTaskHarness } from './helpers/image-task-harness'

async function rejectedBy(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('Expected operation to reject')
}

async function assertPermanentTaskFailure(error: Error): Promise<void> {
  const harness = createImageTaskHarness()
  harness.persistOutputErrors.push(error)
  const task = await harness.service.submit(harness.request, {
    ownerPluginId: 'plugin-a'
  })
  const record = harness.store.get(task.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error?.code, 'download_failed')
  assert.equal(task.error?.retryable, false)
  assert.equal(record?.nextPollAt, undefined)
}

async function redirectFailure(
  responses: Response[]
): Promise<Error> {
  const root = await mkdtemp(join(tmpdir(), 'mulby-download-url-'))
  const db = new DatabaseSync(':memory:')
  const tasks = new ImageTaskStore(db)
  tasks.insert({
    taskId: 'download-task',
    correlationId: 'download-task',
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
  const attachments = new AttachmentStore({
    db,
    rootDir: join(root, 'attachments')
  })
  return await rejectedBy(() =>
    downloadImageArtifact({
      taskId: 'download-task',
      ownerPluginId: 'plugin-a',
      url: 'https://images.example/start',
      attachmentStore: attachments,
      taskStore: tasks,
      tempDir: join(root, 'temp'),
      guard: async () => undefined,
      fetchImpl: async () => responses.shift() as Response
    })
  )
}

describe('image download URL failures', () => {
  it('terminates unsafe URLs without retry scheduling', async () => {
    const invalidScheme = await rejectedBy(() =>
      validateImageUrl('file:///etc/passwd')
    )
    const credentialUrl = await rejectedBy(() =>
      validateImageUrl('https://user:secret@images.example/final.png')
    )
    const privateTarget = await rejectedBy(() =>
      validateImageUrl('https://images.example/final.png', {
        lookup: async () => [{ address: '127.0.0.1', family: 4 }]
      })
    )
    const insecureRemote = await rejectedBy(() =>
      validateImageUrl('http://images.example/final.png', {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }]
      })
    )

    await assertPermanentTaskFailure(invalidScheme)
    await assertPermanentTaskFailure(credentialUrl)
    await assertPermanentTaskFailure(privateTarget)
    await assertPermanentTaskFailure(insecureRemote)
  })

  it('terminates missing-location and redirect-limit failures', async () => {
    const missingLocation = await redirectFailure([
      new Response(null, { status: 302 })
    ])
    const redirectLimit = await redirectFailure(
      Array.from(
        { length: 6 },
        () =>
          new Response(null, {
            status: 302,
            headers: { location: '/again' }
          })
      )
    )

    await assertPermanentTaskFailure(missingLocation)
    await assertPermanentTaskFailure(redirectLimit)
  })

  it('keeps transient DNS failures retryable', async () => {
    const transientDns = await rejectedBy(() =>
      validateImageUrl('https://images.example/final.png', {
        lookup: async () => {
          throw Object.assign(new Error('temporary DNS failure'), {
            code: 'EAI_AGAIN'
          })
        }
      })
    )
    const harness = createImageTaskHarness()
    harness.persistOutputErrors.push(transientDns)

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const record = harness.store.get(task.taskId)

    assert.equal(task.state, 'downloading')
    assert.equal(task.error?.code, 'download_failed')
    assert.equal(task.error?.retryable, true)
    assert.equal(typeof record?.nextPollAt, 'number')
  })
})
