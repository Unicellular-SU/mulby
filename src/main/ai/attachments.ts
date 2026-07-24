import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, promises as fs } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { app } from 'electron'
import type { AiAttachmentRef } from '../../shared/types/ai'
import type { ImageSecretCodec } from './images/secret-codec'
import {
  IMAGE_TASK_SCHEMA_SQL,
  type ImageSqliteLike
} from './images/task-store'

export interface AttachmentOwnerContext {
  ownerPluginId: string
}

export interface RemoteAttachmentScope {
  providerId: string
  profileId: string
  profileVersion: string
  uploadEndpoint: string
  credentialGeneration: string
  purpose?: string
}

export interface RemoteAttachmentInput extends RemoteAttachmentScope {
  fileId: string
  uri?: string
  expiresAt: number
}

export interface RemoteAttachmentRef {
  providerId: string
  fileId: string
  purpose?: string
  uri?: string
}

export interface CompatibleRemoteScope {
  providerId: string
  profileId?: string
  profileVersion?: string
  uploadEndpoint?: string
  credentialGeneration?: string
  purpose?: string
}

export interface CompatibleRemoteInput extends CompatibleRemoteScope {
  fileId: string
  uri?: string
  expiresAt?: number
}

interface AttachmentRow {
  attachmentId: string
  ownerPluginId: string
  relativePath: string
  mimeType: string
  size: number
  filename?: string
  purpose?: string
  sha256: string
  width?: number
  height?: number
  createdAt: number
  expiresAt?: number
}

export interface AttachmentStoreLike {
  upload(
    input: {
      filePath?: string
      buffer?: ArrayBuffer
      mimeType: string
      purpose?: string
    },
    owner?: AttachmentOwnerContext
  ): Promise<AiAttachmentRef>
  get(
    attachmentId: string,
    owner?: AttachmentOwnerContext
  ): AiAttachmentRef | null
  getPath(
    attachmentId: string,
    owner?: AttachmentOwnerContext
  ): string | null
  read(
    attachmentId: string,
    owner?: AttachmentOwnerContext
  ): Promise<Buffer>
  delete(
    attachmentId: string,
    owner?: AttachmentOwnerContext
  ): Promise<void>
  getRemote(
    attachmentId: string,
    input: CompatibleRemoteScope,
    owner?: AttachmentOwnerContext
  ): RemoteAttachmentRef | null
  setRemote(
    attachmentId: string,
    input: CompatibleRemoteInput,
    owner?: AttachmentOwnerContext
  ): void
}

function resolveUserDataPath(): string {
  try {
    if (app && typeof app.getPath === 'function') return app.getPath('userData')
  } catch {
    // Unit tests and node-only tools use the same fallback as the main database.
  }
  return (
    process.env['MULBY_USER_DATA_PATH'] ||
    join(process.cwd(), '.mulby-user-data')
  )
}

function optionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}

function rowFrom(value: unknown): AttachmentRow | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  return {
    attachmentId: String(row.attachment_id),
    ownerPluginId: String(row.owner_plugin_id),
    relativePath: String(row.relative_path),
    mimeType: String(row.mime_type),
    size: Number(row.size),
    filename: optionalString(row.filename),
    purpose: optionalString(row.purpose),
    sha256: String(row.sha256),
    width: optionalNumber(row.width),
    height: optionalNumber(row.height),
    createdAt: Number(row.created_at),
    expiresAt: optionalNumber(row.expires_at)
  }
}

function toRef(row: AttachmentRow): AiAttachmentRef {
  return {
    attachmentId: row.attachmentId,
    mimeType: row.mimeType,
    size: row.size,
    filename: row.filename,
    purpose: row.purpose,
    expiresAt: row.expiresAt
      ? new Date(row.expiresAt).toISOString()
      : undefined
  }
}

function normalizeRemoteScope(
  input: CompatibleRemoteScope
): RemoteAttachmentScope {
  return {
    providerId: input.providerId,
    profileId: input.profileId || 'legacy-provider-files',
    profileVersion: input.profileVersion || '1',
    uploadEndpoint: input.uploadEndpoint || '',
    credentialGeneration: input.credentialGeneration || 'legacy',
    purpose: input.purpose
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', resolvePromise)
  })
  return hash.digest('hex')
}

export class AttachmentStore implements AttachmentStoreLike {
  private readonly db: ImageSqliteLike
  private readonly rootDir: string
  private readonly randomId: () => string
  private readonly now: () => number
  private readonly secretCodec?: ImageSecretCodec

  constructor(
    options: {
      db?: ImageSqliteLike
      rootDir?: string
      randomId?: () => string
      now?: () => number
      secretCodec?: ImageSecretCodec
    } = {}
  ) {
    if (!options.db) {
      throw new Error('AttachmentStore requires a database')
    }
    this.db = options.db
    this.rootDir = resolve(
      options.rootDir || join(resolveUserDataPath(), 'ai', 'attachments')
    )
    this.randomId = options.randomId || randomUUID
    this.now = options.now || Date.now
    this.secretCodec = options.secretCodec
    mkdirSync(this.rootDir, { recursive: true })
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(IMAGE_TASK_SCHEMA_SQL)
  }

  private resolveStoredPath(relativePath: string): string {
    if (!relativePath || isAbsolute(relativePath)) {
      throw new Error('Invalid attachment storage path')
    }
    const target = resolve(this.rootDir, relativePath)
    const child = relative(this.rootDir, target)
    if (!child || child === '..' || child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(child)) {
      throw new Error('Attachment path escapes storage root')
    }
    return target
  }

  private atomic<T>(operation: () => T): T {
    if (this.db.transaction) {
      return this.db.transaction(
        operation as (...args: never[]) => T
      )()
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private findRow(
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): AttachmentRow | null {
    const sql =
      owner.ownerPluginId === '__app__'
        ? 'SELECT * FROM ai_attachments WHERE attachment_id = ?'
        : 'SELECT * FROM ai_attachments WHERE attachment_id = ? AND owner_plugin_id = ?'
    const params =
      owner.ownerPluginId === '__app__'
        ? [attachmentId]
        : [attachmentId, owner.ownerPluginId]
    return rowFrom(this.db.prepare(sql).get(...params))
  }

  async upload(
    input: {
      filePath?: string
      buffer?: ArrayBuffer
      mimeType: string
      purpose?: string
    },
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): Promise<AiAttachmentRef> {
    if (!input.filePath && input.buffer === undefined) {
      throw new Error('Attachment upload requires filePath or buffer')
    }
    const id = this.randomId()
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error('Invalid generated attachment ID')
    }
    if (this.findRow(id) || existsSync(this.resolveStoredPath(id))) {
      throw new Error(`Attachment already exists: ${id}`)
    }

    const targetPath = this.resolveStoredPath(id)
    const temporaryPath = this.resolveStoredPath(`.${id}.${randomUUID()}.tmp`)
    let size: number
    let filename: string | undefined
    let sha256: string

    try {
      if (input.filePath) {
        const stat = await fs.stat(input.filePath)
        if (!stat.isFile()) throw new Error('Attachment source must be a file')
        await fs.copyFile(input.filePath, temporaryPath)
        size = stat.size
        filename = basename(input.filePath)
        sha256 = await sha256File(temporaryPath)
      } else {
        const content = Buffer.from(input.buffer as ArrayBuffer)
        await fs.writeFile(temporaryPath, content, { flag: 'wx' })
        size = content.length
        sha256 = createHash('sha256').update(content).digest('hex')
      }
      await fs.link(temporaryPath, targetPath)
      await fs.unlink(temporaryPath).catch(() => undefined)
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined)
      throw error
    }

    const createdAt = this.now()
    try {
      this.db
        .prepare(
          `INSERT INTO ai_attachments (
            attachment_id, owner_plugin_id, relative_path, mime_type, size,
            filename, purpose, sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          owner.ownerPluginId,
          id,
          input.mimeType,
          size,
          filename ?? null,
          input.purpose ?? null,
          sha256,
          createdAt
        )
    } catch (error) {
      await fs.unlink(targetPath).catch(() => undefined)
      throw error
    }

    const stored = this.findRow(id, owner)
    if (!stored) throw new Error(`Failed to persist attachment: ${id}`)
    return toRef(stored)
  }

  get(
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): AiAttachmentRef | null {
    const row = this.findRow(attachmentId, owner)
    return row ? toRef(row) : null
  }

  getPath(
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): string | null {
    const row = this.findRow(attachmentId, owner)
    return row ? this.resolveStoredPath(row.relativePath) : null
  }

  getRemote(
    attachmentId: string,
    input: CompatibleRemoteScope,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): RemoteAttachmentRef | null {
    const attachment = this.findRow(attachmentId, owner)
    if (!attachment) return null
    const scope = normalizeRemoteScope(input)
    const value = this.db
      .prepare(
        `SELECT remote.*
         FROM ai_image_remote_inputs AS remote
         INNER JOIN ai_attachments AS attachment
           ON attachment.attachment_id = remote.attachment_id
         WHERE remote.attachment_id = ?
           AND remote.attachment_sha256 = attachment.sha256
           AND remote.provider_id = ?
           AND remote.profile_id = ?
           AND remote.profile_version = ?
           AND remote.upload_endpoint = ?
           AND remote.credential_generation = ?
           AND remote.purpose = ?
           AND remote.expires_at > ?`
      )
      .get(
        attachmentId,
        scope.providerId,
        scope.profileId,
        scope.profileVersion,
        scope.uploadEndpoint,
        scope.credentialGeneration,
        scope.purpose || '',
        this.now()
      ) as Record<string, unknown> | undefined
    if (!value) return null
    const encryptedUri = value.uri_encrypted
    const uri =
      encryptedUri && this.secretCodec
        ? this.secretCodec.decrypt(Buffer.from(encryptedUri as Uint8Array))
        : undefined
    return {
      providerId: String(value.provider_id),
      fileId: String(value.file_id),
      purpose: optionalString(value.purpose) || undefined,
      uri
    }
  }

  setRemote(
    attachmentId: string,
    input: CompatibleRemoteInput,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): void {
    const attachment = this.findRow(attachmentId, owner)
    if (!attachment) throw new Error(`Attachment not found: ${attachmentId}`)
    const scope = normalizeRemoteScope(input)
    const encryptedUri = input.uri
      ? this.secretCodec?.encrypt(input.uri)
      : undefined
    if (input.uri && !encryptedUri) {
      throw new Error('Image secure storage unavailable')
    }
    this.db
      .prepare(
        `INSERT INTO ai_image_remote_inputs (
          attachment_id, attachment_sha256, provider_id, profile_id,
          profile_version, upload_endpoint, credential_generation, purpose,
          file_id, uri_encrypted, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (
          attachment_id, provider_id, profile_id, profile_version,
          upload_endpoint, credential_generation, purpose
        ) DO UPDATE SET
          attachment_sha256 = excluded.attachment_sha256,
          file_id = excluded.file_id,
          uri_encrypted = excluded.uri_encrypted,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at`
      )
      .run(
        attachmentId,
        attachment.sha256,
        scope.providerId,
        scope.profileId,
        scope.profileVersion,
        scope.uploadEndpoint,
        scope.credentialGeneration,
        scope.purpose || '',
        input.fileId,
        encryptedUri ?? null,
        this.now(),
        input.expiresAt ?? this.now() + 60 * 60 * 1000
      )
  }

  async read(
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): Promise<Buffer> {
    const row = this.findRow(attachmentId, owner)
    if (!row) throw new Error(`Attachment not found: ${attachmentId}`)
    const targetPath = this.resolveStoredPath(row.relativePath)
    const [realRoot, realTarget] = await Promise.all([
      fs.realpath(this.rootDir),
      fs.realpath(targetPath)
    ])
    const child = relative(realRoot, realTarget)
    if (!child || child === '..' || child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(child)) {
      throw new Error('Attachment path escapes storage root')
    }
    const content = await fs.readFile(realTarget)
    const actualSha256 = createHash('sha256').update(content).digest('hex')
    if (actualSha256 !== row.sha256) {
      throw new Error(`Attachment integrity check failed: ${attachmentId}`)
    }
    return content
  }

  async delete(
    attachmentId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): Promise<void> {
    const row = this.findRow(attachmentId, owner)
    if (!row) return
    const targetPath = this.resolveStoredPath(row.relativePath)
    const deleted = this.atomic(() => {
      const unmigratedTask = this.db
        .prepare(
          `SELECT task_id
           FROM ai_image_tasks
           WHERE owner_plugin_id = ?
             AND input_links_migrated = 0
             AND state NOT IN ('completed', 'failed', 'cancelled')
           LIMIT 1`
        )
        .get(row.ownerPluginId)
      if (unmigratedTask) {
        throw new Error(
          'Attachment deletion is deferred because active image task input relations are not yet safely migrated'
        )
      }
      const ownerClause =
        owner.ownerPluginId === '__app__'
          ? ''
          : ' AND attachment.owner_plugin_id = ?'
      const ownerParams =
        owner.ownerPluginId === '__app__'
          ? []
          : [owner.ownerPluginId]
      const artifact = this.db
        .prepare(
          `SELECT artifact.artifact_id
           FROM ai_image_artifacts AS artifact
           INNER JOIN ai_attachments AS attachment
             ON attachment.attachment_id = artifact.attachment_id
           WHERE artifact.attachment_id = ?${ownerClause}
           LIMIT 1`
        )
        .get(attachmentId, ...ownerParams)
      if (artifact) {
        throw new Error(
          'Attachment is referenced by a generated image artifact'
        )
      }
      const activeTask = this.db
        .prepare(
          `SELECT task.task_id
           FROM ai_image_task_inputs AS input
           INNER JOIN ai_image_tasks AS task
             ON task.task_id = input.task_id
           INNER JOIN ai_attachments AS attachment
             ON attachment.attachment_id = input.attachment_id
           WHERE input.attachment_id = ?
             AND task.state NOT IN ('completed', 'failed', 'cancelled')
             ${ownerClause}
           LIMIT 1`
        )
        .get(attachmentId, ...ownerParams)
      if (activeTask) {
        throw new Error(
          'Attachment is referenced by an active image task'
        )
      }
      this.db
        .prepare(
          `DELETE FROM ai_image_task_inputs
           WHERE attachment_id = ?
             AND task_id IN (
               SELECT task.task_id
               FROM ai_image_tasks AS task
               WHERE task.state IN ('completed', 'failed', 'cancelled')
                 ${
                   owner.ownerPluginId === '__app__'
                     ? ''
                     : 'AND task.owner_plugin_id = ?'
                 }
             )`
        )
        .run(
          attachmentId,
          ...(owner.ownerPluginId === '__app__'
            ? []
            : [owner.ownerPluginId])
        )
      const result =
        owner.ownerPluginId === '__app__'
          ? this.db
              .prepare(
                'DELETE FROM ai_attachments WHERE attachment_id = ?'
              )
              .run(attachmentId)
          : this.db
              .prepare(
                'DELETE FROM ai_attachments WHERE attachment_id = ? AND owner_plugin_id = ?'
              )
              .run(attachmentId, owner.ownerPluginId)
      return Number(result.changes || 0) === 1
    })
    if (deleted) {
      await fs.unlink(targetPath).catch(() => undefined)
    }
  }
}

let configuredAttachmentStore: AttachmentStoreLike | undefined

function getConfiguredAttachmentStore(): AttachmentStoreLike {
  if (!configuredAttachmentStore) {
    throw new Error('AI attachment store is not configured')
  }
  return configuredAttachmentStore
}

export function configureAttachmentStore(store: AttachmentStoreLike): void {
  configuredAttachmentStore = store
}

export const attachmentStore: AttachmentStoreLike = {
  upload: async (input, owner) =>
    await getConfiguredAttachmentStore().upload(input, owner),
  get: (attachmentId, owner) =>
    getConfiguredAttachmentStore().get(attachmentId, owner),
  getPath: (attachmentId, owner) =>
    getConfiguredAttachmentStore().getPath(attachmentId, owner),
  read: async (attachmentId, owner) =>
    await getConfiguredAttachmentStore().read(attachmentId, owner),
  delete: async (attachmentId, owner) =>
    await getConfiguredAttachmentStore().delete(attachmentId, owner),
  getRemote: (attachmentId, input, owner) =>
    getConfiguredAttachmentStore().getRemote(attachmentId, input, owner),
  setRemote: (attachmentId, input, owner) =>
    getConfiguredAttachmentStore().setRemote(attachmentId, input, owner)
}
