// Apply the same limits when staging packages and reading them at runtime.
export const limits = {
  plugins: 256,
  files: 4096,
  index: 2 * 1024 * 1024,
  manifest: 256 * 1024,
  asset: 32 * 1024 * 1024,
  package: 128 * 1024 * 1024,
} as const;

export function fileLimit(name: string) {
  return name === 'affine-plugin.json' ? limits.manifest : limits.asset;
}
