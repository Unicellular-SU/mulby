#!/usr/bin/env node
/**
 * Sync the full models.dev catalog (identity + capabilities + limits + cost)
 * into a bundled v2 snapshot at `src/shared/ai/data/model-specs.json`.
 *
 * Reads BOTH official endpoints:
 *   - https://models.dev/api.json    (provider → models tree)
 *   - https://models.dev/models.json (canonical model table)
 * and normalizes them via the shared normalizer
 * (`src/shared/ai/modelsDevCatalog.ts`, schemaVersion 2). The runtime loader
 * (`src/main/ai/modelSpecs.ts`) reads this snapshot, an on-disk cache, and an
 * optional background refresh — mirroring opencode's models.dev pipeline.
 *
 * models.dev only provides model identity/capability metadata; it never
 * decides sync/async, edit transport, or retry policy in the host.
 *
 * Usage:
 *   node scripts/sync-modelsdev.mjs                          # fetch from models.dev
 *   node scripts/sync-modelsdev.mjs --input a.json --models-input m.json
 *   node scripts/sync-modelsdev.mjs --dry-run
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { tsImport } from 'tsx/esm/api'

const ROOT = process.cwd()
const OUT = join(ROOT, 'src/shared/ai/data/model-specs.json')
const API_SOURCE_URL =
  process.env.MODELS_DEV_API_URL || 'https://models.dev/api.json'
const MODELS_SOURCE_URL =
  process.env.MODELS_DEV_MODELS_URL || 'https://models.dev/models.json'

const catalogModule = await tsImport(
  join(ROOT, 'src/shared/ai/modelsDevCatalog.ts'),
  import.meta.url
)
// tsImport 以 CJS 形态加载 TS：命名导出位于 default（ESM 形态则直接在命名空间上）。
const normalizeModelsDevCatalog =
  catalogModule.normalizeModelsDevCatalog ??
  catalogModule.default?.normalizeModelsDevCatalog
if (typeof normalizeModelsDevCatalog !== 'function') {
  throw new Error('无法加载 src/shared/ai/modelsDevCatalog.ts 的 normalizeModelsDevCatalog')
}

function parseArgs(argv) {
  const args = { input: '', modelsInput: '', dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--input') args.input = argv[++i] || ''
    else if (item === '--models-input') args.modelsInput = argv[++i] || ''
    else if (item === '--dry-run') args.dryRun = true
    else if (item === '--help' || item === '-h') {
      console.log(
        'Usage: node scripts/sync-modelsdev.mjs [--input api.json] [--models-input models.json] [--dry-run]'
      )
      process.exit(0)
    }
  }
  return args
}

async function loadJson(input, url) {
  if (input) {
    const path = resolve(ROOT, input)
    if (!existsSync(path)) throw new Error(`input file not found: ${path}`)
    return JSON.parse(readFileSync(path, 'utf8'))
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Fetch ${url} failed: ${res.status} ${res.statusText}`)
  return await res.json()
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const [api, models] = await Promise.all([
    loadJson(args.input, API_SOURCE_URL),
    loadJson(args.modelsInput, MODELS_SOURCE_URL)
  ])
  const snapshot = normalizeModelsDevCatalog({
    api,
    models,
    generatedAt: new Date().toISOString(),
    source: {
      api: API_SOURCE_URL,
      models: MODELS_SOURCE_URL
    }
  })
  const json = JSON.stringify(snapshot)
  const imageOutputCount = Object.values(snapshot.models).filter((model) =>
    model?.modalities?.output?.includes('image')
  ).length
  console.log(
    `[sync-modelsdev] providers=${Object.keys(snapshot.providers).length} ` +
      `models=${Object.keys(snapshot.models).length} ` +
      `imageOutput=${imageOutputCount} ` +
      `aliases=${Object.keys(snapshot.aliases).length} ` +
      `size=${(json.length / 1024).toFixed(0)}KB`
  )
  if (args.dryRun) {
    console.log('[sync-modelsdev] dry-run, not writing')
    return
  }
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, json + '\n', 'utf8')
  console.log(`[sync-modelsdev] wrote ${OUT}`)
}

main().catch((error) => {
  console.error('[sync-modelsdev] failed:', error?.message || error)
  process.exit(1)
})
