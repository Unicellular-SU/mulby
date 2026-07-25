export function providerImageModelId(model: string): string {
  const separator = model.includes(':')
    ? ':'
    : model.includes('/')
      ? '/'
      : undefined
  return separator ? model.split(separator, 2)[1] || model : model
}
