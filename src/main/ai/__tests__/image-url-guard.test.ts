import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as urlGuard from '../images/url-guard'
import { assertImageUrlAllowed } from '../images/url-guard'

describe('image URL guard', () => {
  it('rejects loopback and private destinations by default', async () => {
    await assert.rejects(
      () => assertImageUrlAllowed('http://127.0.0.1/image.png'),
      /private network/
    )
    await assert.rejects(
      () => assertImageUrlAllowed('http://10.0.0.1/image.png'),
      /private network/
    )
  })

  it('trusts the configured provider host across HTTP, private addresses, and ports', async () => {
    await assert.doesNotReject(() =>
      assertImageUrlAllowed('http://127.0.0.1:8080/image.png', {
        providerOrigin: 'http://127.0.0.1:8080'
      })
    )
    await assert.doesNotReject(() =>
      assertImageUrlAllowed('http://192.168.1.20:9000/image.png', {
        providerOrigin: 'http://192.168.1.20:8000/v1'
      })
    )
    await assert.rejects(
      () =>
        assertImageUrlAllowed('http://10.0.0.1:8081/image.png', {
          providerOrigin: 'http://127.0.0.1:8080'
        }),
      /private network/
    )
  })

  it('connects to the exact address that passed validation and rejects private rebinding', async () => {
    const fetchImageUrl = (
      urlGuard as unknown as {
        fetchImageUrl?: (
          url: string,
          init: RequestInit,
          options: {
            providerOrigin?: string
            lookup: () => Promise<Array<{ address: string; family: number }>>
            request: (input: {
              address: string
              family: number
              url: URL
              init: RequestInit
            }) => Promise<Response>
          }
        ) => Promise<Response>
      }
    ).fetchImageUrl
    assert.equal(typeof fetchImageUrl, 'function')
    const connected: string[] = []
    await fetchImageUrl?.(
      'https://images.example/final.png',
      { method: 'GET' },
      {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 }
        ],
        request: async ({ address }) => {
          connected.push(address)
          return new Response('ok')
        }
      }
    )
    assert.deepEqual(connected, ['93.184.216.34'])

    await fetchImageUrl?.(
      'https://cdn.example/final.png',
      { method: 'GET' },
      {
        providerOrigin: 'https://provider.example/v1',
        lookup: async () => [
          { address: '198.18.0.29', family: 4 }
        ],
        request: async ({ address }) => {
          connected.push(address)
          return new Response('ok')
        }
      }
    )
    assert.deepEqual(connected, [
      '93.184.216.34',
      '198.18.0.29'
    ])

    await assert.rejects(
      () =>
        fetchImageUrl?.(
          'https://images.example/final.png',
          { method: 'GET' },
          {
            lookup: async () => [
              { address: '127.0.0.1', family: 4 }
            ],
            request: async () => new Response('must not connect')
          }
        ) as Promise<Response>,
      /private network/
    )
  })

  it('keeps fake-IP literals and mixed private DNS answers blocked across origins', async () => {
    await assert.rejects(
      () =>
        assertImageUrlAllowed(
          'https://198.18.0.29/final.png',
          {
            providerOrigin: 'https://provider.example/v1'
          }
        ),
      /private network/
    )
    await assert.rejects(
      () =>
        assertImageUrlAllowed(
          'https://cdn.example/final.png',
          {
            providerOrigin: 'https://provider.example/v1',
            lookup: async () => [
              { address: '93.184.216.34', family: 4 },
              { address: '10.0.0.8', family: 4 }
            ]
          }
        ),
      /private network/
    )
  })
})
