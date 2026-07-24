import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { ImageProfileCatalogService } from '../images/catalog-service'
import { getImageProfile } from '../images/profile-registry'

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
