const { existsSync } = require('fs')
const path = require('path')
const { listPackage } = require('@electron/asar')

const REQUIRED_RUNTIME_PACKAGES = [
  'archiver',
  'events-universal',
  'streamx',
  'tar-stream',
  'text-decoder'
]

function normalizeAsarEntry(entry) {
  return entry.replace(/^[/\\]+/, '').replaceAll('\\', '/')
}

function verifyPackagedRuntimeDependencies(asarPath) {
  if (!existsSync(asarPath)) {
    throw new Error(`Packaged app archive not found: ${asarPath}`)
  }

  const entries = new Set(listPackage(asarPath).map(normalizeAsarEntry))
  const missingPackages = REQUIRED_RUNTIME_PACKAGES.filter(
    (packageName) => !entries.has(`node_modules/${packageName}/package.json`)
  )

  if (missingPackages.length > 0) {
    throw new Error(
      `Packaged app is missing runtime dependencies: ${missingPackages.join(', ')} (${asarPath})`
    )
  }

  console.log(
    `[packaged-runtime] Verified runtime dependencies: ${REQUIRED_RUNTIME_PACKAGES.join(', ')}`
  )
}

if (require.main === module) {
  const asarPath = process.argv[2]
  if (!asarPath) {
    console.error('Usage: node scripts/verify-packaged-runtime-dependencies.cjs <path-to-app.asar>')
    process.exit(1)
  }

  try {
    verifyPackagedRuntimeDependencies(path.resolve(asarPath))
  } catch (error) {
    console.error(`[packaged-runtime] ${error.message}`)
    process.exit(1)
  }
}

module.exports = {
  REQUIRED_RUNTIME_PACKAGES,
  verifyPackagedRuntimeDependencies
}
