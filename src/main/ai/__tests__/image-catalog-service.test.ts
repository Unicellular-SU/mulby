import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { ImageProfileCatalogService } from '../images/catalog-service'
import {
  getImageProfile,
  getImageProtocolBindings,
  replaceImageCatalogBindings,
  replaceImageCatalogProfiles
} from '../images/profile-registry'

function signed(
  payload: string,
  privateKey: ReturnType<
    typeof generateKeyPairSync
  >['privateKey']
) {
  return {
    payload,
    signature: sign(
      null,
      Buffer.from(payload),
      privateKey
    ).toString('base64')
  }
}

describe('signed image profile catalog', () => {
  it('accepts a valid declarative update and rejects executable fields', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const payload = JSON.stringify({
      version: '2',
      minMulbyVersion: '0.9.10',
      profiles: [
        {
          id: 'gateway-v2',
          version: '2',
          adapter: 'openai-images',
          endpoints: {
            generate: '/images/generations'
          }
        }
      ]
    })
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    const installed = await service.installSignedUpdate(
      signed(payload, privateKey)
    )
    assert.equal(installed.version, '2')
    assert.equal(getImageProfile('gateway-v2').version, '2')

    const badPayload = JSON.stringify({
      version: '3',
      minMulbyVersion: '0.9.10',
      profiles: [
        {
          id: 'bad',
          version: '1',
          adapter: 'openai-images',
          code: 'process.exit()'
        }
      ]
    })
    await assert.rejects(
      () =>
        service.installSignedUpdate(
          signed(badPayload, privateKey)
        ),
      /unknown profile field: code/
    )
  })

  it('keeps the last-known-good catalog after an invalid signature', async () => {
    const trusted = generateKeyPairSync('ed25519')
    const untrusted = generateKeyPairSync('ed25519')
    const service = new ImageProfileCatalogService({
      publicKey: trusted.publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    const firstPayload = JSON.stringify({
      version: '2',
      minMulbyVersion: '0.9.0',
      profiles: [
        {
          id: 'stable-gateway',
          version: '2',
          adapter: 'openai-images'
        }
      ]
    })
    await service.installSignedUpdate(
      signed(firstPayload, trusted.privateKey)
    )
    const replacement = JSON.stringify({
      version: '3',
      minMulbyVersion: '0.9.0',
      profiles: [
        {
          id: 'stable-gateway',
          version: '3',
          adapter: 'openai-images'
        }
      ]
    })

    await assert.rejects(
      () =>
        service.installSignedUpdate(
          signed(replacement, untrusted.privateKey)
        ),
      /signature/i
    )
    assert.equal(service.getLastKnownGood()?.version, '2')
    assert.equal(getImageProfile('stable-gateway').version, '2')
  })

  it('enforces minimum and maximum Mulby versions', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    for (const range of [
      { minMulbyVersion: '0.9.11' },
      {
        minMulbyVersion: '0.8.0',
        maxMulbyVersion: '0.9.9'
      }
    ]) {
      const payload = JSON.stringify({
        version: 'range',
        ...range,
        profiles: []
      })
      await assert.rejects(
        () =>
          service.installSignedUpdate(
            signed(payload, privateKey)
          ),
        /Mulby version/
      )
    }
  })

  it('atomically caches and reloads a verified catalog', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-catalog-')
    )
    const cachePath = join(root, 'catalog.json')
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      cachePath
    })
    const payload = JSON.stringify({
      version: 'disk-1',
      minMulbyVersion: '0.9.10',
      profiles: []
    })
    await service.installSignedUpdate(
      signed(payload, privateKey)
    )
    const cached = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(cached.payload, payload)

    const reloaded = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      cachePath
    })
    assert.equal((await reloaded.load())?.version, 'disk-1')
  })
})

describe('signed image profile catalog atomic activation', () => {
  const profile = (id: string) => ({
    id,
    version: '1',
    adapter: 'openai-images'
  })
  const binding = (id: string, profileId: string) => ({
    id,
    profileId,
    profileVersion: '1',
    match: {}
  })

  it('activates profiles and bindings atomically', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    const signedCatalog = (catalog: object) =>
      signed(
        JSON.stringify({ minMulbyVersion: '0.9.10', ...catalog }),
        privateKey
      )

    try {
      await service.installSignedUpdate(
        signedCatalog({
          version: 'catalog-1',
          profiles: [profile('profile-1')],
          bindings: [binding('binding-1', 'profile-1')]
        })
      )
      assert.equal(getImageProtocolBindings()[0]?.id, 'binding-1')

      const leaked = getImageProtocolBindings()
      leaked[0]!.id = 'mutated-by-caller'
      assert.equal(getImageProtocolBindings()[0]?.id, 'binding-1')

      await assert.rejects(
        () =>
          service.installSignedUpdate(
            signedCatalog({
              version: 'catalog-2',
              profiles: [profile('profile-2')],
              bindings: [binding('broken', 'missing-profile')]
            })
          ),
        /missing-profile/
      )
      assert.equal(getImageProtocolBindings()[0]?.id, 'binding-1')
      assert.equal(getImageProfile('profile-1').id, 'profile-1')
    } finally {
      replaceImageCatalogProfiles([])
      replaceImageCatalogBindings([])
    }
  })

  it('does not activate a verified catalog when the cache write fails', async () => {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => {
        throw new Error('disk full')
      }
    })
    try {
      await assert.rejects(
        () =>
          service.installSignedUpdate(
            signed(JSON.stringify({
              version: 'catalog-write-fail',
              minMulbyVersion: '0.9.10',
              profiles: [profile('write-fail-profile')],
              bindings: [
                binding('write-fail-binding', 'write-fail-profile')
              ]
            }), privateKey)
          ),
        /disk full/
      )
      assert.equal(getImageProtocolBindings().length, 0)
      assert.throws(() => getImageProfile('write-fail-profile'))
      assert.equal(service.getLastKnownGood(), undefined)
    } finally {
      replaceImageCatalogProfiles([])
      replaceImageCatalogBindings([])
    }
  })
})

describe('image protocol catalog v2', () => {
  function createInstaller() {
    const { publicKey, privateKey } =
      generateKeyPairSync('ed25519')
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    return {
      installCatalog: (catalog: unknown) =>
        service.installSignedUpdate(
          signed(JSON.stringify(catalog), privateKey)
        )
    }
  }

  interface CatalogProfileJson {
    id: string
    version: string
    adapter: string
    capabilities: Record<string, unknown>
    endpoints: Record<string, string>
    request: Record<string, unknown>
    response: Record<string, unknown>
    submissionSafety: Record<string, unknown>
  }

  function asyncJsonProfile(): CatalogProfileJson {
    return {
      id: 'async-json-image-task-v1',
      version: '1',
      adapter: 'declarative-http-images',
      capabilities: {
        operations: ['generate'],
        input: {
          maxSourceImages: 0,
          maxReferenceImages: 4,
          supportsMask: false,
          acceptedMimeTypes: ['image/png', 'image/jpeg']
        },
        output: {
          sizeMode: 'ratio',
          aspectRatios: ['1:1', '3:4'],
          maxCount: 4
        },
        lifecycle: {
          mode: 'async',
          nativePreview: false,
          cancellable: true
        }
      },
      endpoints: {
        generate: '/images/generations',
        poll: '/images/generations/{providerTaskId}'
      },
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' },
          {
            source: 'task.id',
            target: 'client_business_id',
            transport: 'json'
          }
        ]
      },
      response: {
        lifecycle: 'async',
        taskIdPath: 'id',
        statusPath: 'status',
        outputsPaths: ['result.data']
      },
      submissionSafety: {
        mode: 'lookup',
        requestTarget: 'client_business_id',
        recoverEndpoint: '/images/generations/{recoveryId}',
        recoverIdSource: 'task.id',
        consistencyWindowMs: 30000,
        authoritativeNotFound: true
      }
    }
  }

  function catalogWithRequest(
    mutation: Record<string, unknown>
  ) {
    const profile = asyncJsonProfile()
    return {
      version: 'v2-mutation',
      minMulbyVersion: '0.9.10',
      profiles: [
        {
          ...profile,
          request: { ...profile.request, ...mutation }
        }
      ]
    }
  }

  function catalogWithSafety(
    submissionSafety: Record<string, unknown>
  ) {
    return {
      version: 'v2-safety',
      minMulbyVersion: '0.9.10',
      profiles: [{ ...asyncJsonProfile(), submissionSafety }]
    }
  }

  it('rejects unsafe field mappings and protected idempotency headers', async () => {
    const { installCatalog } = createInstaller()
    for (const mutation of [
      {
        fieldMappings: [
          { source: 'process.env', target: 'prompt', transport: 'json' }
        ]
      },
      {
        fieldMappings: [
          {
            source: 'prompt',
            target: '__proto__.polluted',
            transport: 'json'
          }
        ]
      },
      {
        fieldMappings: [
          {
            source: 'prompt',
            target: 'prompt',
            transport: 'json',
            transform: 'eval'
          }
        ]
      }
    ]) {
      await assert.rejects(
        () => installCatalog(catalogWithRequest(mutation)),
        /mapping|source|target|transform/i
      )
    }

    await assert.rejects(
      () =>
        installCatalog(
          catalogWithSafety({
            mode: 'idempotency',
            location: 'header',
            target: 'Authorization'
          })
        ),
      /protected header/i
    )
  })

  it('installs a signed async profile with a resolvable binding', async () => {
    const { installCatalog } = createInstaller()
    const installed = await installCatalog({
      version: 'v2-test',
      minMulbyVersion: '0.9.10',
      profiles: [asyncJsonProfile()],
      bindings: [
        {
          id: 'gateway-image',
          profileId: 'async-json-image-task-v1',
          profileVersion: '1',
          match: {
            origins: ['https://gateway.example'],
            providerModelIds: ['image-model'],
            requiresOutputModalities: ['image']
          }
        }
      ]
    })
    assert.equal(installed.bindings[0]?.id, 'gateway-image')
  })

  it('accepts binding response error paths and rejects unsafe paths', async () => {
    const { installCatalog } = createInstaller()
    const installed = await installCatalog({
      version: 'v2-response-overrides',
      minMulbyVersion: '0.9.10',
      profiles: [asyncJsonProfile()],
      bindings: [
        {
          id: 'gateway-response-errors',
          profileId: 'async-json-image-task-v1',
          profileVersion: '1',
          match: {
            origins: ['https://gateway.example'],
            providerModelIds: ['image-model']
          },
          responseOverrides: {
            errorCodePath: 'error.code',
            errorMessagePath: 'error.message'
          }
        }
      ]
    })
    assert.deepEqual(installed.bindings[0]?.responseOverrides, {
      errorCodePath: 'error.code',
      errorMessagePath: 'error.message'
    })

    await assert.rejects(
      () =>
        installCatalog({
          version: 'v2-unsafe-response-overrides',
          minMulbyVersion: '0.9.10',
          profiles: [asyncJsonProfile()],
          bindings: [
            {
              id: 'gateway-unsafe-response-errors',
              profileId: 'async-json-image-task-v1',
              profileVersion: '1',
              match: {
                origins: ['https://gateway.example'],
                providerModelIds: ['image-model']
              },
              responseOverrides: {
                errorMessagePath: '__proto__.message'
              }
            }
          ]
        }),
      /binding response override errorMessagePath must be a safe dot path/
    )
  })

  it('accepts whitelisted idempotency headers', async () => {
    const { installCatalog } = createInstaller()
    const installed = await installCatalog(
      catalogWithSafety({
        mode: 'idempotency',
        location: 'header',
        target: 'Idempotency-Key'
      })
    )
    assert.equal(
      installed.protocolProfiles[0]?.submissionSafety?.mode,
      'idempotency'
    )
  })

  it('enforces async, upload and binding invariants fail-closed', async () => {
    const { installCatalog } = createInstaller()

    const asyncWithoutPoll = asyncJsonProfile()
    asyncWithoutPoll.endpoints = {
      generate: '/images/generations'
    }
    await assert.rejects(
      () =>
        installCatalog({
          version: 'v2-async',
          minMulbyVersion: '0.9.10',
          profiles: [asyncWithoutPoll]
        }),
      /statusUrlPath|providerTaskId|poll/i
    )

    await assert.rejects(
      () =>
        installCatalog(
          catalogWithSafety({
            mode: 'lookup',
            requestTarget: 'client_business_id',
            recoverEndpoint: '/images/generations',
            recoverIdSource: 'task.id',
            consistencyWindowMs: 30000,
            authoritativeNotFound: true
          })
        ),
      /recoverEndpoint|recoveryId/i
    )

    const uploadReferenceProfile = asyncJsonProfile()
    uploadReferenceProfile.request = {
      ...uploadReferenceProfile.request,
      referenceImages: {
        mode: 'uploaded-urls',
        target: 'image_urls'
      }
    }
    await assert.rejects(
      () =>
        installCatalog({
          version: 'v2-upload',
          minMulbyVersion: '0.9.10',
          profiles: [uploadReferenceProfile]
        }),
      /upload/i
    )

    await assert.rejects(
      () =>
        installCatalog({
          version: 'v2-binding',
          minMulbyVersion: '0.9.10',
          profiles: [asyncJsonProfile()],
          bindings: [
            {
              id: 'dangling',
              profileId: 'missing-profile',
              profileVersion: '1',
              match: {}
            }
          ]
        }),
      /binding|profile/i
    )
  })
})
