import assert from 'node:assert/strict'
import {
  existsSync,
  readFileSync,
  readdirSync
} from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

function productionTypeScriptFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(
    (entry) => {
      const path = join(root, entry.name)
      if (entry.isDirectory()) return productionTypeScriptFiles(path)
      return entry.isFile() && entry.name.endsWith('.ts')
        ? [path]
        : []
    }
  )
}

describe('image architecture invariants', () => {
  it('routes legacy calls through the image task facade without strategy probing', () => {
    const service = readFileSync(
      join(process.cwd(), 'src/main/ai/service.ts'),
      'utf8'
    )
    assert.match(service, /legacyImageFacade/)
    assert.doesNotMatch(
      service,
      /getImageStrategyOrder|markImageStrategyUnsupported|executeImageWithRetry/
    )
  })

  it('removes the obsolete heuristic strategy runtime', () => {
    for (const file of [
      'image-strategy-store.ts',
      'image-strategy-persistence.ts',
      'image-helpers.ts',
      'image-pipeline.ts',
      'image-orchestration.ts'
    ]) {
      assert.equal(
        existsSync(
          join(process.cwd(), 'src/main/ai/service', file)
        ),
        false,
        `${file} must not remain in the production image runtime`
      )
    }
  })

  it('contains no video model or task surface in the image module', () => {
    const types = readFileSync(
      join(process.cwd(), 'src/shared/types/ai.ts'),
      'utf8'
    )
    assert.doesNotMatch(
      types,
      /AiImageVideo|images\.video|videoGeneration/
    )
  })

  it('keeps provider brands out of the declarative image adapter runtime', () => {
    const source = productionTypeScriptFiles(
      join(process.cwd(), 'src/main/ai/images')
    )
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    assert.doesNotMatch(
      source,
      /toapis|pixel[-_ ]?relay|vibelearning/i
    )
  })

  it('exposes owner-scoped image tasks to backend plugins', () => {
    const pluginApi = readFileSync(
      join(process.cwd(), 'src/main/plugin/api.ts'),
      'utf8'
    )
    assert.match(pluginApi, /getImagePlatform/)
    assert.match(pluginApi, /validateInput:/)
    assert.match(pluginApi, /getImagePlatform\(\)\.tasks/)
    assert.match(pluginApi, /ownerPluginId: pluginName/)
  })

  it('cleans up only backend-host image subscriptions', () => {
    const pluginApi = readFileSync(
      join(process.cwd(), 'src/main/plugin/api.ts'),
      'utf8'
    )
    const hostManager = readFileSync(
      join(process.cwd(), 'src/main/plugin/host-manager.ts'),
      'utf8'
    )
    assert.match(
      pluginApi,
      /cleanupPluginImageTaskSubscriptions/
    )
    assert.match(
      hostManager,
      /cleanupPluginImageTaskSubscriptions\(pluginName\)/
    )
    assert.doesNotMatch(hostManager, /unsubscribeOwner/)
  })
})
