import assert from 'node:assert/strict'
import {
  generateKeyPairSync,
  sign
} from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiSettings } from '../../../shared/types/ai'
import { AttachmentStore } from '../attachments'
import { createImagePlatform } from '../images/bootstrap'
import {
  createSystemImageProfileCatalogService,
  imageProfileCatalogCachePath
} from '../images/catalog-runtime'
import {
  getBuiltinImageProfile,
  getImageProfile,
  getImageProtocolBindings,
  replaceImageCatalogBindings,
  replaceImageCatalogProfiles
} from '../images/profile-registry'

describe('system image profile catalog runtime', () => {
  it('keeps the active last-known-good catalog when the production cache is corrupt', async () => {
    const { publicKey } = generateKeyPairSync('ed25519')
    const userDataPath = await mkdtemp(
      join(tmpdir(), 'mulby-corrupt-image-catalog-')
    )
    const cachePath = imageProfileCatalogCachePath(userDataPath)
    await mkdir(resolve(cachePath, '..'), { recursive: true })
    await writeFile(cachePath, '{not-a-signed-catalog', 'utf8')
    replaceImageCatalogProfiles([
      {
        ...getBuiltinImageProfile('openai-compatible-images'),
        id: 'last-known-good-profile'
      }
    ])

    try {
      const service = createSystemImageProfileCatalogService({
        userDataPath,
        appVersion: '0.9.10',
        publicKey
      })
      assert.equal(await service.load(), undefined)
      assert.equal(
        getImageProfile('last-known-good-profile').id,
        'last-known-good-profile'
      )
    } finally {
      replaceImageCatalogProfiles([])
      replaceImageCatalogBindings([])
    }
  })

  it('loads a verified cache from the production path and is wired into main startup', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const userDataPath = await mkdtemp(
      join(tmpdir(), 'mulby-system-image-catalog-')
    )
    const cachePath = imageProfileCatalogCachePath(userDataPath)
    await mkdir(resolve(cachePath, '..'), { recursive: true })
    const payload = JSON.stringify({
      version: 'system-cache-1',
      minMulbyVersion: '0.9.10',
      profiles: [
        {
          id: 'system-cache-profile',
          version: '2',
          adapter: 'openai-images',
          endpoints: {
            generate: '/images/generations'
          }
        },
        {
          id: 'system-cache-v2-profile',
          version: '1',
          adapter: 'declarative-http-images',
          capabilities: {
            operations: ['generate'],
            input: {
              maxSourceImages: 0,
              maxReferenceImages: 0,
              supportsMask: false,
              acceptedMimeTypes: ['image/png']
            },
            output: {
              sizeMode: 'omit',
              maxCount: 1
            },
            lifecycle: {
              mode: 'sync',
              nativePreview: false,
              cancellable: false
            }
          },
          endpoints: {
            generate: '/images/generations'
          },
          request: {
            encoding: 'json',
            responseMode: 'json',
            fieldMappings: [
              {
                source: 'prompt',
                target: 'prompt',
                transport: 'json'
              }
            ]
          },
          response: {
            lifecycle: 'sync',
            outputsPaths: ['data']
          }
        }
      ],
      bindings: [
        {
          id: 'system-cache-binding',
          profileId: 'system-cache-v2-profile',
          profileVersion: '1',
          match: {
            origins: ['https://gateway.example']
          }
        }
      ]
    })
    await writeFile(
      cachePath,
      JSON.stringify({
        payload,
        signature: sign(
          null,
          Buffer.from(payload),
          privateKey
        ).toString('base64')
      }),
      'utf8'
    )

    try {
      const service = createSystemImageProfileCatalogService({
        userDataPath,
        appVersion: '0.9.10',
        publicKey
      })
      const db = new DatabaseSync(':memory:')
      const codec = {
        isAvailable: () => true,
        encrypt: (value: string) => Buffer.from(value),
        decrypt: (value: Buffer) => value.toString()
      }
      const platform = createImagePlatform({
        db,
        attachmentStore: new AttachmentStore({
          db,
          rootDir: join(userDataPath, 'attachments'),
          secretCodec: codec
        }),
        getSettings: () =>
          ({ providers: [], models: [] }) as AiSettings,
        resolveProviderRuntime: () => ({
          providerType: 'unused'
        }),
        secretCodec: codec,
        artifactRoot: () => join(userDataPath, 'artifacts'),
        catalogService: service
      })

      await platform.start()
      assert.equal(getImageProfile('system-cache-profile').version, '2')
      assert.equal(
        getImageProfile('system-cache-v2-profile').adapter,
        'declarative-http-images'
      )
      assert.equal(
        getImageProtocolBindings()[0]?.id,
        'system-cache-binding'
      )
      platform.worker.stop()
      const mainSource = await readFile(
        resolve(process.cwd(), 'src/main/index.ts'),
        'utf8'
      )
      assert.match(
        mainSource,
        /catalogService:\s*createSystemImageProfileCatalogService/
      )
    } finally {
      replaceImageCatalogProfiles([])
      replaceImageCatalogBindings([])
    }
  })
})
