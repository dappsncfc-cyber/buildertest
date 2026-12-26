/* eslint-disable no-undef */
// SW version: 2026-12-26m — bump on change so phones pick it up promptly.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

// ---------------------------------------------------------------------------
// Native push handler — registered synchronously, before any importScripts.
//
// Closed-app delivery must not depend on the Firebase compat SDK loading
// from gstatic and invoking onBackgroundMessage on a cold-started worker:
// if importScripts fails, the whole script evaluation used to fail and no
// handler existed, so data-only pushes silently vanished. This handler
// parses the FCM payload itself and always shows a notification, with a
// minimal-options retry if rich options (icon/badge/renotify) are rejected.
// ---------------------------------------------------------------------------
var recentlyShownTags = {};

function showPortalNotification(data, notif) {
  data = data || {};
  notif = notif || {};
  var title = data.title || notif.title || 'Olive Tree Interiors Update';
  var tag = data.tag || ('oti-' + Date.now());
  // Dedupe: native handler + Firebase onBackgroundMessage both fire for
  // the same push; only the first displays.
  var now = Date.now();
  if (recentlyShownTags[tag] && now - recentlyShownTags[tag] < 30000) {
    return Promise.resolve();
  }
  recentlyShownTags[tag] = now;
  var options = {
    body: data.body || notif.body || 'There is a new update on your build portal.',
    icon: data.icon || notif.icon || new URL('./icon-192.png', self.registration.scope).href,
    badge: new URL('./icon-192.png', self.registration.scope).href,
    tag: tag,
    renotify: true,
    data: {
      url: data.url || './client.html',
      projectId: data.projectId || '',
      quoteId: data.quoteId || '',
      type: data.type || ''
    }
  };
  return self.registration.showNotification(title, options).catch(function (err) {
    console.warn('[SW] showNotification failed, retrying minimal:', err);
    return self.registration.showNotification(title, {
      body: options.body,
      tag: tag,
      data: options.data
    });
  });
}

self.addEventListener('push', function (event) {
  var payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (err) {
    try {
      payload = { data: { body: event.data ? event.data.text() : '' } };
    } catch (e) { payload = {}; }
  }
  // FCM web payload shape: { data: {...}, notification?: {...}, fcmMessageId }
  event.waitUntil(showPortalNotification(payload.data, payload.notification));
});

// Firebase compat SDK — config is hardcoded (public web config) and init is
// synchronous at script evaluation, so a cold-started worker needs no page
// to postMessage it. Wrapped so an SDK load failure can never kill the
// native handler above. onBackgroundMessage is a fallback only; the tag
// dedupe in showPortalNotification prevents double display.
var SW_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAQv6vTgN1gI1yNMFmFzuUIiSQrPrgE7Q8',
  authDomain: 'olivetreeinteriors-e7d23.firebaseapp.com',
  projectId: 'olivetreeinteriors-e7d23',
  storageBucket: 'olivetreeinteriors-e7d23.firebasestorage.app',
  messagingSenderId: '648076326793',
  appId: '1:648076326793:web:e7dc34b7e6635e750cd358',
  measurementId: 'G-XK2TPC7Z5P'
};

var messagingInstance = null;

function initSwMessaging(cfg) {
  if (messagingInstance) return; // INIT message must not stack handlers
  if (!cfg || !cfg.apiKey || cfg.apiKey === 'YOUR_API_KEY') return;
  if (typeof firebase === 'undefined' || !firebase.messaging) return;
  try {
    if (!firebase.apps.length) {
      firebase.initializeApp(cfg);
    }
    messagingInstance = firebase.messaging();
    messagingInstance.onBackgroundMessage(function (payload) {
      return showPortalNotification(payload.data, payload.notification);
    });
  } catch (err) {
    console.warn('[SW] Firebase messaging init error:', err);
  }
}

try {
  importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
  importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');
  initSwMessaging(SW_FIREBASE_CONFIG);
} catch (err) {
  console.warn('[SW] Firebase SDK load failed; native push handler still active:', err);
}

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'INIT_FIREBASE_CONFIG' && event.data.config) {
    initSwMessaging(event.data.config);
  }
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var nd = event.notification.data || {};
  var targetUrl = nd.url || nd.link || (nd.FCM_MSG && nd.FCM_MSG.data && nd.FCM_MSG.data.url) || './client.html';
  targetUrl = new URL(targetUrl, self.registration.scope).href;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      // Prefer an already-open portal window: focus it and hand it the
      // deep link so it opens the right tab/thread without a reload.
      var targetPath = new URL(targetUrl).pathname;
      var samePage = null, anyPage = null;
      for (var i = 0; i < clientList.length; i++) {
        var c = clientList[i];
        if (!('focus' in c)) continue;
        if (!anyPage) anyPage = c;
        try { if (new URL(c.url).pathname === targetPath) { samePage = c; break; } } catch (e) {}
      }
      if (samePage) {
        return samePage.focus().then(function (c) {
          (c || samePage).postMessage({ type: 'OTI_DEEP_LINK', url: targetUrl });
        }).catch(function () {
          samePage.postMessage({ type: 'OTI_DEEP_LINK', url: targetUrl });
        });
      }
      if (anyPage && 'navigate' in anyPage) {
        return anyPage.navigate(targetUrl).then(function (c) {
          return (c || anyPage).focus();
        }).catch(function () { return anyPage.focus(); });
      }
      if (anyPage) return anyPage.focus();
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
