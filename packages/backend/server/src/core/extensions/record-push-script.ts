// Serve from a dedicated subpath of the authenticated origin. This worker
// owns no application pages and does not intercept requests. Its only input
// from the transport is the fact that a wake occurred.
export const recordPushWorker = `
async function post(message) {
  const response = await fetch('/api/extension-push/device', {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect:'error',
    cache: 'no-store', headers: { 'content-type': 'application/json', 'x-affine-record-push': '1' },
    body: JSON.stringify(message)
  });
  return response.ok ? response.json() : null;
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    if (Notification.permission !== 'granted') return;
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return;
    const result = await post({ action:'claim', endpoint:sub.endpoint });
    if (result?.show === true && Notification.permission === 'granted') {
      await self.registration.showNotification('Hashieh', {
        tag: 'hashieh-record-activity', renotify: false
      });
    }
  })());
});
self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    const previous = event.oldSubscription?.endpoint;
    if (!previous) return;
    const next = event.newSubscription;
    const key = next?.options?.applicationServerKey;
    if (!key || Notification.permission !== 'granted') {
      await post({ action:'expire', previous });
      return;
    }
    const value = btoa(String.fromCharCode(...new Uint8Array(key)))
      .replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    await post({ action:'rotate', previous, endpoint:next.endpoint, key:value });
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    const page = pages.find(c => new URL(c.url).origin === self.location.origin);
    if (page) await page.focus();
    else await self.clients.openWindow('/');
  })());
});
`;
