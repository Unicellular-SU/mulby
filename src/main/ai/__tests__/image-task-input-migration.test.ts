import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiImageRequest } from '../../../shared/types/ai'
import {
  AttachmentStore,
  type AttachmentOwnerContext,
  type AttachmentStoreLike
} from '../attachments'
import { ImageTaskService } from '../images/task-service'
import { ImageTaskStore } from '../images/task-store'

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

function createLegacySchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE ai_image_tasks (
      task_id TEXT PRIMARY KEY,
      owner_plugin_id TEXT NOT NULL,
      client_tag TEXT,
      operation TEXT NOT NULL,
      model TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      profile_version TEXT NOT NULL,
      profile_snapshot_encrypted BLOB NOT NULL,
      adapter_id TEXT NOT NULL,
      adapter_version TEXT NOT NULL,
      request_encrypted BLOB NOT NULL,
      request_summary_json TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      progress REAL,
      submit_started_at INTEGER,
      provider_task_id_encrypted BLOB,
      status_url_encrypted BLOB,
      result_url_encrypted BLOB,
      cancel_url_encrypted BLOB,
      next_poll_at INTEGER,
      poll_attempt INTEGER NOT NULL DEFAULT 0,
      billed TEXT NOT NULL DEFAULT 'no',
      retry_of TEXT,
      cancellation_json TEXT,
      error_json TEXT,
      usage_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE TABLE ai_attachments (
      attachment_id TEXT PRIMARY KEY,
      owner_plugin_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      filename TEXT,
      purpose TEXT,
      sha256 TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );
  `)
}

function insertAttachment(
  db: DatabaseSync,
  attachmentId: string,
  ownerPluginId: string
): void {
  db.prepare(
    `INSERT INTO ai_attachments (
      attachment_id, owner_plugin_id, relative_path, mime_type, size,
      sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    attachmentId,
    ownerPluginId,
    attachmentId,
    'image/png',
    3,
    `hash-${attachmentId}`,
    1
  )
}

function insertLegacyTask(
  db: DatabaseSync,
  input: {
    taskId: string
    ownerPluginId: string
    requestEncrypted: Buffer
  }
): void {
  db.prepare(
    `INSERT INTO ai_image_tasks (
      task_id, owner_plugin_id, operation, model, provider_id,
      profile_id, profile_version, profile_snapshot_encrypted,
      adapter_id, adapter_version, request_encrypted,
      request_summary_json, state, billed, created_at, updated_at
    ) VALUES (?, ?, 'edit', 'm', 'p', 'openai-images', '1', ?,
      'openai-images', '1', ?, '{"operation":"edit","model":"m","inputCount":1}',
      'running', 'unknown', 1, 1)`
  ).run(
    input.taskId,
    input.ownerPluginId,
    Buffer.from('{}'),
    input.requestEncrypted
  )
}

function migrationAttachmentStore(db: DatabaseSync): AttachmentStoreLike {
  const get = (
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ) => {
    const row =
      owner.ownerPluginId === '__app__'
        ? db
            .prepare(
              'SELECT * FROM ai_attachments WHERE attachment_id = ?'
            )
            .get(attachmentId)
        : db
            .prepare(
              `SELECT * FROM ai_attachments
               WHERE attachment_id = ? AND owner_plugin_id = ?`
            )
            .get(attachmentId, owner.ownerPluginId)
    return row
      ? {
          attachmentId,
          mimeType: 'image/png',
          size: 3
        }
      : null
  }
  return {
    upload: async () => {
      throw new Error('not used')
    },
    get,
    getPath: () => null,
    read: async () => Buffer.alloc(0),
    delete: async () => undefined,
    getRemote: () => null,
    setRemote: () => undefined
  }
}

function createMigrationService(
  db: DatabaseSync,
  store: ImageTaskStore
): ImageTaskService {
  return new ImageTaskService({
    store,
    codec,
    attachmentStore: migrationAttachmentStore(db),
    resolveExecution: async () => {
      throw new Error('not used')
    },
    executeSubmit: async () => {
      throw new Error('not used')
    }
  })
}

function requestWithInput(attachmentId: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      operation: 'edit',
      model: 'm',
      prompt: 'edit',
      inputs: [{ attachmentId, role: 'source' }]
    } satisfies AiImageRequest)
  )
}

describe('legacy image task input relation migration', () => {
  it('backfills an owned active-task input from the encrypted request', async () => {
    const db = new DatabaseSync(':memory:')
    createLegacySchema(db)
    insertAttachment(db, 'legacy-input', 'plugin-a')
    insertLegacyTask(db, {
      taskId: 'legacy-task',
      ownerPluginId: 'plugin-a',
      requestEncrypted: requestWithInput('legacy-input')
    })
    const store = new ImageTaskStore(db)
    const service = createMigrationService(db, store)

    await service.restore()

    assert.equal(
      Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count
               FROM ai_image_task_inputs
               WHERE task_id = ? AND attachment_id = ?`
            )
            .get('legacy-task', 'legacy-input') as { count: number }
        ).count
      ),
      1
    )
    assert.equal(
      (
        db
          .prepare(
            `SELECT input_links_migrated
             FROM ai_image_tasks WHERE task_id = ?`
          )
          .get('legacy-task') as { input_links_migrated: number }
      ).input_links_migrated,
      1
    )
  })

  it('blocks invalid legacy requests and defers deletion while input links are unknown', async () => {
    const db = new DatabaseSync(':memory:')
    createLegacySchema(db)
    insertAttachment(db, 'foreign-input', 'plugin-b')
    insertAttachment(db, 'unrelated-input', 'plugin-a')
    insertLegacyTask(db, {
      taskId: 'corrupt-task',
      ownerPluginId: 'plugin-a',
      requestEncrypted: Buffer.from('not-json')
    })
    insertLegacyTask(db, {
      taskId: 'foreign-task',
      ownerPluginId: 'plugin-a',
      requestEncrypted: requestWithInput('foreign-input')
    })
    const store = new ImageTaskStore(db)
    const service = createMigrationService(db, store)

    await service.restore()

    assert.equal(store.get('corrupt-task')?.state, 'blocked')
    assert.equal(store.get('foreign-task')?.state, 'blocked')
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-input-migration-')
    )
    const attachments = new AttachmentStore({
      db,
      rootDir: root,
      secretCodec: codec
    })
    await assert.rejects(
      () =>
        attachments.delete('unrelated-input', {
          ownerPluginId: 'plugin-a'
        }),
      /input relations are not yet safely migrated/
    )
    assert.ok(
      db
        .prepare(
          `SELECT attachment_id FROM ai_attachments
           WHERE attachment_id = 'unrelated-input'`
        )
        .get()
    )
  })
})
