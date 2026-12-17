self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data?.text() || 'A product is nearing its expiry date.' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'ExpiryWise reminder', {
    body: data.body || 'Check your product list.',
    icon: '/icon.svg',
    badge: '/icon.svg',
    data: { url: data.url || '/' }
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    for (const client of windows) if ('focus' in client) return client.focus();
    return clients.openWindow(event.notification.data?.url || '/');
  }));
});
