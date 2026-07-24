import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'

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
})
