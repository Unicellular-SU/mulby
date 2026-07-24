import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { ElectronImageSecretCodec } from '../images/secret-codec'
import { ImageTaskStore } from '../images/task-store'

describe('ImageTaskStore', () => {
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
