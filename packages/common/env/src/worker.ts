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

/**
 * Whether the tabs of this browser may share one worker.
 *
 * They may not in WebKit, that is Safari and every browser on an iPhone or
 * iPad. There a SharedWorker loses notes in two ways:
 * - Bug 318873: when a tab is closed, the other tabs can get a new, empty
 *   worker without being told. What is written in them is not stored.
 * - Bug 324094: a page that is left in the middle of a database transaction can
 *   block that database until the browser quits. This is much rarer with a
 *   worker for each tab.
 *
 * This rule can go when the oldest Safari we support has both fixes. In
 * December 2026 no released Safari had either. https://bugs.webkit.org
 */
export function canShareWorker() {
  // Chrome on an iPhone also names Apple here, and says it is a Mac on an iPad.
  const isWebKit = navigator.vendor === 'Apple Computer, Inc.';
  return typeof SharedWorker !== 'undefined' && !isWebKit;
}
