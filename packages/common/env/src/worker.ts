export function getWorkerUrl(name: string) {
  // Workers must stay on the page's origin even when publicPath is a CDN.
  const url = `${environment.subPath || '/'}js/${name}-${BUILD_CONFIG.appVersion}.worker.js`;
  // Multiple self-hosted releases can share an upstream app version.
  const revision =
    (BUILD_CONFIG.isWeb || BUILD_CONFIG.isMobileWeb) &&
    typeof document !== 'undefined' &&
    document.getElementById('app')?.dataset.version;
  return revision ? `${url}?build=${encodeURIComponent(revision)}` : url;
}
