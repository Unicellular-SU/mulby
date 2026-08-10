import type { KeyObject } from 'node:crypto'
import { join } from 'node:path'
import { ImageProfileCatalogService } from './catalog-service'

declare const __MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM__:
  | string
  | undefined

export interface SystemImageProfileCatalogOptions {
  userDataPath: string
  appVersion: string
  publicKey?: KeyObject | string | Buffer
}

export function imageProfileCatalogCachePath(
  userDataPath: string
): string {
  return join(
    userDataPath,
    'ai',
    'image-profile-catalog.signed.json'
  )
}

export function resolveSystemImageProfileCatalogPublicKey():
  | string
  | undefined {
  const fromEnvironment = String(
    process.env['MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM'] || ''
  )
    .trim()
    .replace(/\\n/g, '\n')
  if (fromEnvironment) return fromEnvironment
  const fromBuild =
    typeof __MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM__ ===
      'string'
      ? __MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM__
          .trim()
          .replace(/\\n/g, '\n')
      : ''
  return fromBuild || undefined
}

export function createSystemImageProfileCatalogService(
  options: SystemImageProfileCatalogOptions
): ImageProfileCatalogService {
  return new ImageProfileCatalogService({
    publicKey:
      options.publicKey ||
      resolveSystemImageProfileCatalogPublicKey() ||
      '',
    appVersion: options.appVersion,
    cachePath: imageProfileCatalogCachePath(options.userDataPath)
  })
}
