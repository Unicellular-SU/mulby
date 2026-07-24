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

  it('only permits localhost when it matches an explicitly allowed provider origin', async () => {
    await assert.doesNotReject(() =>
      assertImageUrlAllowed('http://127.0.0.1:8080/image.png', {
        allowInsecureLocalhost: true,
        providerOrigin: 'http://127.0.0.1:8080'
      })
    )
    await assert.rejects(
      () =>
        assertImageUrlAllowed('http://127.0.0.1:8081/image.png', {
          allowInsecureLocalhost: true,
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
})
