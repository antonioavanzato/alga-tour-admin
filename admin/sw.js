// версия: обновлено для бейджа на иконке
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch (e) {}
  event.waitUntil((async () => {
    const strip = (x) => String(x || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').replace(/\s{2,}/g, ' ').trim();
    await self.registration.showNotification(strip(data.title) || 'Новая заявка ALGA', {
      body: strip(data.body), tag: data.tag || ('alga-' + Date.now()),
      icon: '../icons/alga-white-logo.png', badge: '../icons/alga-white-logo.png',
    });
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    clients.forEach((c) => c.postMessage({ type: 'alga-push' }));
    // цифра на иконке: последнее известное число новых + 1 (точное число поставит админка при открытии)
    try {
      if (self.navigator.setAppBadge) {
        const c = await caches.open('alga-badge');
        const r = await c.match('n'); const n = (r ? parseInt(await r.text(), 10) || 0 : 0) + 1;
        await c.put('n', new Response(String(n)));
        await self.navigator.setAppBadge(n);
      }
    } catch (e) {}
  })());
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    if (cs[0]) return cs[0].focus();
    return self.clients.openWindow('./');
  }));
});
