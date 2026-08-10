#!/usr/bin/env node
/**
 * Verify the bundled models.dev v2 snapshot + the id-resolution logic used by
 * `src/main/ai/modelSpecs.ts`, WITHOUT booting Electron.
 *
 * - Structural checks: schema v2, non-empty catalog, no dangling aliases,
 *   no duplicate alias candidates, no illegal modalities, ≥1 image-output model.
 * - Compat queries: resolve every system-default model id with the same rules
 *   as the runtime (exact / unique-alias → descriptor; ambiguous → max-context
 *   aggregate for context specs only) and report coverage.
 * - Spot-checks any extra ids passed on the CLI.
 *
 * Usage:
 *   node scripts/check-modelsdev.mjs
 *   node scripts/check-modelsdev.mjs "openai:gpt-5.4" "anthropic:claude-sonnet-4-6"
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { tsImport } from 'tsx/esm/api'

const ROOT = process.cwd()
const snapshot = JSON.parse(
  readFileSync(join(ROOT, 'src/shared/ai/data/model-specs.json'), 'utf8')
)

const catalogModule = await tsImport(
  join(ROOT, 'src/shared/ai/modelsDevCatalog.ts'),
  import.meta.url
)
// tsImport 以 CJS 形态加载 TS：命名导出位于 default（ESM 形态则直接在命名空间上）。
const resolveModelsDevIdentity =
  catalogModule.resolveModelsDevIdentity ?? catalogModule.default?.resolveModelsDevIdentity
if (typeof resolveModelsDevIdentity !== 'function') {
  console.error('[check-modelsdev] 无法加载 src/shared/ai/modelsDevCatalog.ts 的 resolveModelsDevIdentity')
  process.exit(1)
}

const KNOWN_MODALITIES = new Set(['text', 'image', 'audio', 'video', 'pdf'])
const failures = []
const fail = (message) => failures.push(message)

if (snapshot.schemaVersion !== 2) {
  fail(`schemaVersion=${snapshot.schemaVersion}（期望 2，请先运行 pnpm run sync:models-dev）`)
}

const models = snapshot.models && typeof snapshot.models === 'object' ? snapshot.models : {}
const aliases = snapshot.aliases && typeof snapshot.aliases === 'object' ? snapshot.aliases : {}
const providers =
  snapshot.providers && typeof snapshot.providers === 'object' ? snapshot.providers : {}
const modelKeys = Object.keys(models)

if (!modelKeys.length) fail('快照不含任何模型')

// 结构校验：精确键唯一（JSON 对象键天然唯一，这里校验 alias 候选表无重复、无悬空）、
// descriptor 的 provider 存在、模态全部合法。
let imageOutputCount = 0
const capsCount = { reasoning: 0, toolCall: 0, vision: 0 }
for (const [key, model] of Object.entries(models)) {
  if (!providers[model?.providerId]) fail(`模型 ${key} 引用了不存在的 provider ${model?.providerId}`)
  for (const side of ['input', 'output']) {
    for (const modality of model?.modalities?.[side] ?? []) {
      if (!KNOWN_MODALITIES.has(modality)) fail(`模型 ${key} 含非法模态 ${side}:${modality}`)
    }
  }
  if (model?.modalities?.output?.includes('image')) imageOutputCount += 1
  if (model?.capabilities?.reasoning === true) capsCount.reasoning += 1
  if (model?.capabilities?.toolCall === true) capsCount.toolCall += 1
  if (model?.modalities?.input?.includes('image')) capsCount.vision += 1
}
if (imageOutputCount === 0) fail('快照不含任何图片输出模型')

for (const [alias, candidates] of Object.entries(aliases)) {
  if (!Array.isArray(candidates) || !candidates.length) {
    fail(`alias ${alias} 候选列表为空`)
    continue
  }
  if (new Set(candidates).size !== candidates.length) fail(`alias ${alias} 含重复精确键`)
  for (const key of candidates) {
    if (!models[key]) fail(`alias ${alias} 悬空指向不存在的模型键 ${key}`)
  }
}

console.log(
  `[check-modelsdev] snapshot: schema=v${snapshot.schemaVersion} providers=${Object.keys(providers).length} ` +
    `models=${modelKeys.length} aliases=${Object.keys(aliases).length} imageOutput=${imageOutputCount} ` +
    `generatedAt=${snapshot.generatedAt}`
)
console.log(
  `[check-modelsdev] capabilities: reasoning=${capsCount.reasoning} toolCall=${capsCount.toolCall} ` +
    `vision=${capsCount.vision} imageOutput=${imageOutputCount}`
)

// --- 兼容查询（镜像 modelSpecs.ts：exact/unique-alias 直接命中；ambiguous 仅上下文取最大） ---
function resolveDescriptor(identity) {
  if (identity.match === 'exact-provider-model' || identity.match === 'unique-alias') {
    return models[identity.candidates[0]]
  }
  if (identity.match === 'ambiguous') {
    let best
    for (const key of identity.candidates) {
      const descriptor = models[key]
      const context = descriptor?.limits?.context
      if (context && context > (best?.limits?.context ?? 0)) best = descriptor
    }
    return best
  }
  return undefined
}

function resolveSpec(modelId) {
  const identity = resolveModelsDevIdentity(snapshot, { mulbyModelId: modelId })
  const descriptor = resolveDescriptor(identity)
  if (!descriptor?.limits?.context) return null
  return {
    match: identity.match,
    context: descriptor.limits.context,
    output: descriptor.limits.output || 0
  }
}

function resolveCaps(modelId) {
  const identity = resolveModelsDevIdentity(snapshot, { mulbyModelId: modelId })
  if (identity.match !== 'exact-provider-model' && identity.match !== 'unique-alias') return null
  const descriptor = models[identity.candidates[0]]
  if (!descriptor) return null
  return {
    reasoning: descriptor.capabilities?.reasoning === true,
    toolCall: descriptor.capabilities?.toolCall === true,
    vision: (descriptor.modalities?.input ?? []).includes('image'),
    imageOutput: (descriptor.modalities?.output ?? []).includes('image')
  }
}

function extractSystemModelIds() {
  try {
    const src = readFileSync(join(ROOT, 'src/shared/ai/systemModels.ts'), 'utf8')
    const ids = []
    const re = /id:\s*'([^']+)'/g
    let m
    while ((m = re.exec(src))) ids.push(m[1])
    return ids
  } catch {
    return []
  }
}

const sysIds = extractSystemModelIds()
if (sysIds.length) {
  let ok = 0
  const misses = []
  for (const id of sysIds) {
    if (resolveSpec(id)) ok += 1
    else misses.push(id)
  }
  const pct = ((ok / sysIds.length) * 100).toFixed(1)
  console.log(
    `[check-modelsdev] system-default coverage: ${ok}/${sysIds.length} (${pct}%) resolved a context window`
  )
  if (misses.length) {
    console.log(`[check-modelsdev] unresolved (will use conservative default): ${misses.length}`)
    for (const id of misses.slice(0, 40)) console.log('   MISS  ' + id)
    if (misses.length > 40) console.log(`   ... and ${misses.length - 40} more`)
  }
}

const extra = process.argv.slice(2)
if (extra.length) {
  console.log('[check-modelsdev] spot-checks:')
  for (const id of extra) {
    const spec = resolveSpec(id)
    const caps = resolveCaps(id)
    const specText = spec ? `context=${spec.context} output=${spec.output} (${spec.match})` : 'MISS'
    const capsText = caps
      ? `reasoning=${caps.reasoning} toolCall=${caps.toolCall} vision=${caps.vision} imageOutput=${caps.imageOutput}`
      : 'caps=unknown'
    console.log('   ' + `${specText} ${capsText}`.padEnd(64) + id)
  }
}

if (failures.length) {
  console.error(`[check-modelsdev] FAILED (${failures.length}):`)
  for (const message of failures.slice(0, 40)) console.error('   ' + message)
  if (failures.length > 40) console.error(`   ... and ${failures.length - 40} more`)
  process.exit(1)
}
console.log('[check-modelsdev] OK')
