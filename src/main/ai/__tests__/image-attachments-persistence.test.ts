import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'
import { ImageTaskStore } from '../images/task-store'

describe('persistent AI attachments', () => {
  it('can read an attachment after reconstructing the store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-'))
    const db = new DatabaseSync(':memory:')
    const first = new AttachmentStore({
      db,
      rootDir: root,
      randomId: () => 'att-1'
    })
    await first.upload(
      {
        buffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/png'
      },
      { ownerPluginId: 'plugin-a' }
    )
    const restored = new AttachmentStore({ db, rootDir: root })
    assert.deepEqual(
      await restored.read('att-1', { ownerPluginId: 'plugin-a' }),
      Buffer.from([1, 2, 3])
    )
    await assert.rejects(
      () => restored.read('att-1', { ownerPluginId: 'plugin-b' }),
      /Attachment not found/
    )
    assert.deepEqual(
      await readFile(join(root, 'att-1')),
      Buffer.from([1, 2, 3])
    )
  })

  it('does not reuse a remote reference across credential generations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-'))
    const db = new DatabaseSync(':memory:')
    const store = new AttachmentStore({
      db,
      rootDir: root,
      randomId: () => 'att-2'
    })
    await store.upload(
      { buffer: new Uint8Array([9]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    store.setRemote('att-2', {
      providerId: 'p',
      profileId: 'uploads',
      profileVersion: '1',
      uploadEndpoint: 'https://upload.example',
      credentialGeneration: 'key-a',
      purpose: 'image-edit',
      fileId: 'file-a',
      expiresAt: Date.now() + 60_000
    })
    assert.equal(
      store.getRemote('att-2', {
        providerId: 'p',
        profileId: 'uploads',
        profileVersion: '1',
        uploadEndpoint: 'https://upload.example',
        credentialGeneration: 'key-b',
        purpose: 'image-edit'
      }),
      null
    )
  })

  it('transactionally rejects deletion while an active image task references the attachment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-active-'))
    const db = new DatabaseSync(':memory:')
    const attachments = new AttachmentStore({
      db,
      rootDir: root,
      randomId: () => 'active-input'
    })
    await attachments.upload(
      { buffer: new Uint8Array([1]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    const tasks = new ImageTaskStore(db)
    tasks.insert({
      taskId: 'active-task',
      correlationId: 'active-task',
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
      attachmentIds: ['active-input']
    } as never)

    await assert.rejects(
      () =>
        attachments.delete('active-input', {
          ownerPluginId: 'plugin-a'
        }),
      /referenced by an active image task/
    )
    assert.ok(
      attachments.get('active-input', {
        ownerPluginId: 'plugin-a'
      })
    )
  })

  it('transactionally rejects deletion of a generated artifact attachment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-artifact-'))
    const db = new DatabaseSync(':memory:')
    const attachments = new AttachmentStore({
      db,
      rootDir: root,
      randomId: () => 'artifact-attachment'
    })
    await attachments.upload(
      { buffer: new Uint8Array([2]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    const tasks = new ImageTaskStore(db)
    tasks.insert({
      taskId: 'artifact-task',
      correlationId: 'artifact-task',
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
    tasks.addArtifact({
      artifactId: 'artifact-1',
      taskId: 'artifact-task',
      attachmentId: 'artifact-attachment',
      relativePath: 'artifact-attachment',
      mimeType: 'image/png',
      size: 1,
      sha256: 'hash',
      createdAt: new Date().toISOString()
    })

    await assert.rejects(
      () =>
        attachments.delete('artifact-attachment', {
          ownerPluginId: 'plugin-a'
        }),
      /generated image artifact/
    )
  })

  it('allows deletion after an input-only task becomes terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-terminal-'))
    const db = new DatabaseSync(':memory:')
    const attachments = new AttachmentStore({
      db,
      rootDir: root,
      randomId: () => 'terminal-input'
    })
    await attachments.upload(
      { buffer: new Uint8Array([3]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    const tasks = new ImageTaskStore(db)
    tasks.insert({
      taskId: 'terminal-task',
      correlationId: 'terminal-task',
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
      attachmentIds: ['terminal-input']
    } as never)
    tasks.transition('terminal-task', ['queued'], {
      state: 'failed',
      completedAt: Date.now()
    })
    await attachments.delete('terminal-input', {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      attachments.get('terminal-input', {
        ownerPluginId: 'plugin-a'
      }),
      null
    )
  })
})
