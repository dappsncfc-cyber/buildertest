/* eslint-disable no-undef */
// SW version: 2026-12-24e — bump on change so phones pick it up promptly.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

// Replace with your Firebase Web App config for production,
// OR the web app will send its config to the service worker automatically via postMessage.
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
  try {
    if (!firebase.apps.length) {
      firebase.initializeApp(cfg);
    }
    messagingInstance = firebase.messaging();
    messagingInstance.onBackgroundMessage(function (payload) {
      var notif = payload.notification || {};
      var data = payload.data || {};
      // Function sends data-only payloads; display manually so a killed
      // SW wakes and shows it with the app fully closed. If a legacy
      // notification payload arrives, the SDK auto-displays it — skip
      // manual display to avoid duplicates.
      if (notif.title) return; // auto-displayed; manual show duplicates
      var title = data.title || 'Olive Tree Interiors Update';
      var options = {
        body: data.body || 'There is a new update on your build portal.',
        icon: data.icon || './icon-192.png',
        badge: './icon-192.png',
        tag: data.tag || ('oti-' + Date.now()),
        renotify: true,
        data: {
          url: data.url || './client.html',
          projectId: data.projectId || ''
        }
      };
      return self.registration.showNotification(title, options);
    });
  } catch (err) {
    console.warn('[SW] Firebase messaging init error:', err);
  }
}

initSwMessaging(SW_FIREBASE_CONFIG);

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'INIT_FIREBASE_CONFIG' && event.data.config) {
    initSwMessaging(event.data.config);
  }
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var targetUrl = (event.notification.data && event.notification.data.url) || './client.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      for (var i = 0; i < clientList.length; i++) {
        var client = clientList[i];
        if ('focus' in client) {
          // Bring the existing portal tab to the page the push points at.
          if ('navigate' in client) {
            return client.navigate(targetUrl).then(function (c) {
              return (c || client).focus();
            }).catch(function () { return client.focus(); });
          }
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
