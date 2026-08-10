export interface ImageSecretCodec {
  isAvailable(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const SECURE_STORAGE_ERROR = 'Image secure storage unavailable'

export class ElectronImageSecretCodec implements ImageSecretCodec {
  constructor(private readonly safeStorage: ElectronSafeStorageLike) {}

  isAvailable(): boolean {
    try {
      return this.safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  encrypt(value: string): Buffer {
    if (!this.isAvailable()) throw new Error(SECURE_STORAGE_ERROR)
    return Buffer.from(this.safeStorage.encryptString(value))
  }

  decrypt(value: Buffer): string {
    if (!this.isAvailable()) throw new Error(SECURE_STORAGE_ERROR)
    return this.safeStorage.decryptString(value)
  }
}
