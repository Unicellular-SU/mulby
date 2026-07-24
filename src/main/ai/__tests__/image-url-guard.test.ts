import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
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
})
