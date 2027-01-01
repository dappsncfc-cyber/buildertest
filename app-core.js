(function (global) {
  'use strict';

      var STORAGE_KEY = 'whb_client_portal_mvp_v2';

      // Built-in Firebase Web App config. There is no in-portal setup:
      // this is the only config the portals will use.
      var DEFAULT_FIREBASE_CONFIG = {
        apiKey: 'AIzaSyAQv6vTgN1gI1yNMFmFzuUIiSQrPrgE7Q8',
        authDomain: 'olivetreeinteriors-e7d23.firebaseapp.com',
        projectId: 'olivetreeinteriors-e7d23',
        storageBucket: 'olivetreeinteriors-e7d23.firebasestorage.app',
        messagingSenderId: '648076326793',
        appId: '1:648076326793:web:e7dc34b7e6635e750cd358',
        measurementId: 'G-XK2TPC7Z5P'
      };

      // Firebase Web Push VAPID *public* key (Project settings > Cloud
      // Messaging > Web Push certificates). Public by design: it identifies
      // the app server to the push service and is safe in client code.
      var DEFAULT_VAPID_KEY = 'BPG5vS_lsj7k9IoKWe92a_Qf8d16d8AtUGJYFbjFfZ1HJXR0hBR0SUcSlbrtQyK4mX5_CXDIlDWHVKlSBzkBstg';

      var PROFILES_STORAGE_KEY = 'whb_profiles_mvp_v1';
      var OWNER_EMAILS = ['chris@olivetreeinteriors.co.uk', 'info@whitehorsecromer.co.uk'];
      var OWNER_DEMO_PIN = '2026';

      var firebaseState = {
        configured: false,
        connected: false,
        db: null,
        auth: null,
        messaging: null,
        swRegistration: null,
        pushInitPromise: null,
        pushLastError: '',
        fcmToken: null,
        fcmTokenSaved: false,
        notifBusy: false,
        notifBusySince: 0,
        notifToggleSeq: 0,
        user: null,
        userRole: null,
        assignedProjectId: '',
        assignedProjectIds: [],
        profileId: '',
        authMode: 'signin',
        unsubscribeProjects: null,
        unsubscribeProjectListeners: [],
        unsubscribeNotifications: null,
        unsubscribeProfiles: null,
        sessionStartedAt: Date.now(),
        authSlot: '',
        authSeq: 0,
        docRole: null,
        projectBaselines: {}
      };



      // ---- Multiple clients on one project/quote --------------------
      // Backwards-compatible model: the original singular fields stay
      // as the primary client (clientProfileId/clientId, clientEmail,
      // clientName) so existing live records and older code keep
      // working, while parallel arrays hold every assigned client:
      //   project: clientProfileIds[], clientEmails[], clientUids[],
      //            clientNames[]
      //   quote:   clientIds[], clientEmails[], clientUids[],
      //            clientNames[]
      // clientName is the joined display name when several clients
      // are assigned; clientNames keeps each name separately.
      function uniqueClientValues(values, lowerCase) {
        var out = [];
        (Array.isArray(values) ? values : []).forEach(function (v) {
          var value = String(v || '').trim();
          if (lowerCase) value = value.toLowerCase();
          if (value && out.indexOf(value) === -1) out.push(value);
        });
        return out;
      }
      function joinClientNames(names) {
        var list = uniqueClientValues(names, false);
        if (!list.length) return '';
        if (list.length === 1) return list[0];
        return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
      }
      function assignedClientNames(record) {
        if (!record) return [];
        var names = uniqueClientValues(record.clientNames, false);
        if (names.length) return names;
        return record.clientName ? [String(record.clientName).trim()] : [];
      }
      function clientDisplayName(record) {
        if (!record) return '';
        var names = assignedClientNames(record);
        if (names.length > 1) return joinClientNames(names);
        return String(record.clientName || names[0] || '').trim();
      }
      function assignedClientIds(record, isQuote) {
        if (!record) return [];
        return uniqueClientValues(
          (isQuote ? record.clientIds : record.clientProfileIds) || []
        ).concat(uniqueClientValues([
          isQuote ? record.clientId : record.clientProfileId
        ])).filter(function (id, idx, arr) { return arr.indexOf(id) === idx; });
      }
      function assignedClientEmails(record) {
        if (!record) return [];
        return uniqueClientValues(
          (Array.isArray(record.clientEmails) ? record.clientEmails : [])
            .concat([record.clientEmail || '']), true);
      }
      function assignedClientUids(record) {
        if (!record) return [];
        return uniqueClientValues(
          (Array.isArray(record.clientUids) ? record.clientUids : [])
            .concat([record.clientUid || '']), false);
      }
      function currentClientDisplayName(fallback) {
        var email = firebaseState.user && firebaseState.user.email
          ? String(firebaseState.user.email).trim().toLowerCase() : '';
        var uid = firebaseState.user ? firebaseState.user.uid : '';
        var matched = (profiles.clients || []).find(function (c) {
          return (uid && c.authUid === uid) ||
            (email && String(c.email || '').trim().toLowerCase() === email) ||
            (firebaseState.profileId && c.id === firebaseState.profileId);
        });
        if (matched && matched.name) return matched.name;
        if (firebaseState.user && firebaseState.user.displayName) {
          return firebaseState.user.displayName;
        }
        var names = assignedClientNames(fallback && typeof fallback === 'object' ? fallback : null);
        if (names.length === 1) return names[0];
        return typeof fallback === 'string' && fallback ? fallback : 'Client';
      }
      function isOwnClientMessage(message) {
        if (!message || message.sender !== 'client') return false;
        var uid = firebaseState.user ? firebaseState.user.uid : '';
        if (message.senderUid) return !!uid && message.senderUid === uid;
        // Legacy messages have no uid: the sender name is the only
        // identity available, so another client's legacy message is
        // incoming and our own is not.
        return String(message.senderName || '').trim() === currentClientDisplayName();
      }

      // ---- Per-tab auth isolation + Keep me signed in ---------------
      // Every browser tab gets its own slot automatically: its own
      // named Firebase app, so signing in/out in one tab never changes
      // another tab's account (Dan, 26 Dec). Refresh / in-tab
      // navigation keeps that tab's account via the slot in
      // sessionStorage.
      //
      // "Keep me signed in on this device" decides that slot's
      // persistence (previously the checkbox was stored but ignored:
      // slots were always SESSION, the PWA always LOCAL):
      //  - Checked: LOCAL persistence on the slot's named app, and the
      //    slot is recorded in a kept-slots registry in localStorage.
      //    After a browser restart a new tab claims the first kept
      //    slot no live tab is using (heartbeat below), so the kept
      //    account comes back signed in; further tabs claim the next
      //    kept slot or start fresh, so tabs stay isolated.
      //  - Unchecked: SESSION persistence only, slot removed from the
      //    registry; closing the tab/browser ends the sign-in.
      //  - Installed PWA / home-screen app (standalone) and
      //    ?as=default use the shared default app: LOCAL when the box
      //    is checked, SESSION when it is not.
      // ?as=owner / ?as=test-builder etc. still work as named slots,
      // and can be kept like any other slot.
      var AUTH_SLOT_KEY = 'oti_auth_slot_v1';
      var KEEP_SIGNED_IN_KEY = 'oti_keep_signed_in_v1';
      var KEPT_SLOTS_KEY = 'oti_kept_auth_slots_v1';
      var SLOT_HEARTBEAT_KEY = 'oti_auth_slot_heartbeat_v1';
      var SLOT_INSTANCE = Math.random().toString(36).slice(2) + Date.now().toString(36);
      function keepSignedInPreference() {
        // Default checked; only an explicit unchecked choice ('0')
        // turns it off, and that choice now sticks.
        try { return window.localStorage.getItem(KEEP_SIGNED_IN_KEY) !== '0'; }
        catch (e) { return true; }
      }
      function readKeptSlots() {
        try {
          var parsed = JSON.parse(window.localStorage.getItem(KEPT_SLOTS_KEY) || '[]');
          if (!Array.isArray(parsed)) return [];
          var out = [];
          parsed.forEach(function (raw) {
            var slot = sanitiseAuthSlot(raw);
            if (slot && out.indexOf(slot) === -1) out.push(slot);
          });
          return out.slice(0, 8);
        } catch (e) { return []; }
      }
      function writeKeptSlots(slots) {
        try { window.localStorage.setItem(KEPT_SLOTS_KEY, JSON.stringify(slots.slice(0, 8))); } catch (e) {}
      }
      function slotIsKept(slot) {
        return !!slot && readKeptSlots().indexOf(slot) !== -1;
      }
      function setSlotKept(slot, kept) {
        if (!slot) return;
        var slots = readKeptSlots().filter(function (s) { return s !== slot; });
        if (kept) slots.push(slot);
        writeKeptSlots(slots);
      }
      function readSlotHeartbeats() {
        try {
          var parsed = JSON.parse(window.localStorage.getItem(SLOT_HEARTBEAT_KEY) || '{}');
          return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (e) { return {}; }
      }
      function claimSlotHeartbeat(slot) {
        if (!slot) return;
        try {
          var beats = readSlotHeartbeats();
          beats[slot] = { t: Date.now(), instance: SLOT_INSTANCE };
          window.localStorage.setItem(SLOT_HEARTBEAT_KEY, JSON.stringify(beats));
        } catch (e) {}
      }
      function releaseSlotHeartbeat(slot) {
        if (!slot) return;
        try {
          var beats = readSlotHeartbeats();
          if (beats[slot] && beats[slot].instance === SLOT_INSTANCE) {
            delete beats[slot];
            window.localStorage.setItem(SLOT_HEARTBEAT_KEY, JSON.stringify(beats));
          }
        } catch (e) {}
      }
      function claimKeptSlot() {
        // First kept slot no live tab is using. A heartbeat older
        // than 5s (browser restart / closed tab) counts as free;
        // the duplicate-tab guard below still catches a simultaneous
        // claim race and moves the younger tab to a fresh slot.
        var beats = readSlotHeartbeats();
        var now = Date.now();
        var kept = readKeptSlots();
        for (var i = 0; i < kept.length; i++) {
          var beat = beats[kept[i]];
          var t = beat && typeof beat.t === 'number' ? beat.t : 0;
          if (now - t > 5000) return kept[i];
        }
        return '';
      }
      function sanitiseAuthSlot(raw) {
        var slot = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
        if (!slot || slot === 'default' || slot === 'off' || slot === 'none') return '';
        return slot;
      }
      function isStandaloneApp() {
        try {
          return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
            window.navigator.standalone === true;
        } catch (e) { return false; }
      }
      function newAuthSlot() {
        return 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      }
      function resolveAuthSlot() {
        var fromUrl = null;
        try { fromUrl = new URLSearchParams(window.location.search).get('as'); } catch (e) {}
        if (fromUrl !== null) {
          var slot = sanitiseAuthSlot(fromUrl);
          try {
            // Remember explicit default too, otherwise the auto-slot
            // below would immediately re-isolate this tab.
            window.sessionStorage.setItem(AUTH_SLOT_KEY, slot || 'default');
          } catch (e) {}
          return slot;
        }
        var stored = null;
        try { stored = window.sessionStorage.getItem(AUTH_SLOT_KEY); } catch (e) {}
        if (stored === 'default') return '';
        var existing = sanitiseAuthSlot(stored);
        if (existing) return existing;
        if (isStandaloneApp()) return '';
        // Browser restart / new tab: restore a kept signed-in slot
        // first; only start fresh when every kept slot is in use.
        var auto = claimKeptSlot() || newAuthSlot();
        try { window.sessionStorage.setItem(AUTH_SLOT_KEY, auto); } catch (e) {}
        return auto;
      }
      var AUTH_SLOT = resolveAuthSlot();
      firebaseState.authSlot = AUTH_SLOT;
      if (AUTH_SLOT) {
        claimSlotHeartbeat(AUTH_SLOT);
        window.setInterval(function () { claimSlotHeartbeat(AUTH_SLOT); }, 2000);
        window.addEventListener('pagehide', function () { releaseSlotHeartbeat(AUTH_SLOT); });
      }
      // Duplicated tabs clone sessionStorage, so a duplicate would
      // inherit this slot (and its signed-in account) and the two
      // tabs would mirror each other. Detect a second live tab on
      // the same slot via BroadcastChannel and move the younger tab
      // to a fresh slot (signed out) instead. Refresh is unaffected:
      // the old instance is gone, so nobody answers.
      (function guardDuplicateTab() {
        if (!AUTH_SLOT || typeof BroadcastChannel === 'undefined') return;
        try {
          var instance = Math.random().toString(36).slice(2) + Date.now().toString(36);
          var born = Date.now();
          var channel = new BroadcastChannel('oti-tab-presence-v1');
          channel.onmessage = function (e) {
            var d = e.data || {};
            if (d.slot !== AUTH_SLOT || d.instance === instance) return;
            if (d.type === 'hello') {
              channel.postMessage({ type: 'occupied', slot: AUTH_SLOT, instance: instance, born: born, to: d.instance });
            } else if (d.type === 'occupied' && d.to === instance && d.born <= born) {
              var fresh = newAuthSlot();
              try { window.sessionStorage.setItem(AUTH_SLOT_KEY, fresh); } catch (err) {}
              var url = new URL(window.location.href);
              url.searchParams.delete('as');
              window.location.replace(url.toString());
            }
          };
          channel.postMessage({ type: 'hello', slot: AUTH_SLOT, instance: instance, born: born });
        } catch (e) {}
      })();
      function withAuthSlot(url) {
        // Slot is kept in sessionStorage only; URLs stay exactly as
        // they were before per-tab isolation (no ?as= in the bar).
        return url;
      }
      function portalUrl(page) { return withAuthSlot('./' + page); }
      // Apply the right persistence for this tab's auth instance.
      // Login/signup pass the checkbox choice explicitly, before
      // signing in: checked = LOCAL (survives restart, slot kept),
      // unchecked = SESSION only (ends with the tab/browser).
      // With no argument (portal load) the stored choice is
      // re-applied: a kept slot stays LOCAL, any other slot stays
      // SESSION, and the shared default app (PWA / ?as=default)
      // follows the checkbox preference. Forcing LOCAL here would
      // leak a test-tab sign-in into other tabs; forcing SESSION
      // broke "Keep me signed in" on desktop.
      function applyAuthPersistence(remember) {
        var explicit = typeof remember === 'boolean';
        var keep = explicit ? remember
          : (AUTH_SLOT ? slotIsKept(AUTH_SLOT) : keepSignedInPreference());
        if (explicit) {
          try {
            window.localStorage.setItem(KEEP_SIGNED_IN_KEY, keep ? '1' : '0');
          } catch (e) {}
          setSlotKept(AUTH_SLOT, keep);
          if (keep) claimSlotHeartbeat(AUTH_SLOT);
        }
        if (!firebaseState.auth || typeof firebaseState.auth.setPersistence !== 'function' ||
            !window.firebase || !window.firebase.auth || !window.firebase.auth.Auth ||
            !window.firebase.auth.Auth.Persistence) return Promise.resolve();
        var P = window.firebase.auth.Auth.Persistence;
        var applied = firebaseState.auth.setPersistence(keep ? P.LOCAL : P.SESSION);
        // An explicit sign-in choice must not fail silently; the
        // login/signup handlers surface the error. Portal load
        // swallows it so the auth listener still attaches.
        return explicit ? applied : applied.catch(function () {});
      }
      // Cache storage scoped to the tab slot: the shared quotes cache
      // in localStorage let an owner tab's quotes bleed into a client
      // test tab (and vice versa) before Firestore answered.
      function scopedCacheGet(key) {
        try {
          return AUTH_SLOT
            ? window.sessionStorage.getItem(key + ':' + AUTH_SLOT)
            : window.localStorage.getItem(key);
        } catch (e) { return null; }
      }
      function scopedCacheSet(key, value) {
        try {
          if (AUTH_SLOT) window.sessionStorage.setItem(key + ':' + AUTH_SLOT, value);
          else window.localStorage.setItem(key, value);
        } catch (e) {}
      }
      function rewritePortalLinks() {
        try {
          var url = new URL(window.location.href);
          if (url.searchParams.has('as')) {
            url.searchParams.delete('as');
            window.history.replaceState(null, '', url.pathname + url.search + url.hash);
          }
        } catch (e) {}
      }

      function getDefaultProfiles() {
        return {
          builders: [],
          clients: []
        };
      }

      // Directory data may be missing one of the arrays (older docs,
      // partial writes) or contain entries without an id. Normalise
      // instead of discarding the whole directory: discarding it left
      // the owner's client selector empty even though clients existed.
      function normaliseProfiles(data) {
        var out = getDefaultProfiles();
        if (!data || typeof data !== 'object') return out;
        ['builders', 'clients'].forEach(function (kind) {
          var list = Array.isArray(data[kind]) ? data[kind] : [];
          out[kind] = list.filter(function (p) { return p && typeof p === 'object'; }).map(function (p, idx) {
            var copy = Object.assign({}, p);
            if (!copy.id) {
              var seed = String(copy.email || copy.name || (kind + '-' + idx)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
              copy.id = (kind === 'clients' ? 'cli-' : 'bld-') + (seed || idx);
            }
            if (!copy.name) copy.name = copy.email || 'Unnamed';
            if (!copy.status) copy.status = 'Active';
            return copy;
          });
        });
        return out;
      }

      var profiles = getDefaultProfiles();
      var profilesDirectoryLoaded = false;

      // Project progress may be stored as a number, a numeric string
      // ("37") or with a percent sign ("37%") depending on which
      // portal/version saved it. Number("37%") is NaN, which showed
      // as NaN%/0% on the client page. Normalise everywhere progress
      // is read or written: invalid -> 0, clamped 0-100, whole %.
      function normaliseProgress(value) {
        var n;
        if (typeof value === 'number') {
          n = value;
        } else if (typeof value === 'string') {
          n = parseFloat(value.trim().replace(/%$/, '').trim());
        } else {
          n = NaN;
        }
        if (!isFinite(n)) return 0;
        return Math.max(0, Math.min(100, Math.round(n)));
      }

      // Crisp inline SVG fallback so no broken image icon can ever appear
      var FALLBACK_IMAGE_URI = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">' +
          '<rect width="800" height="500" fill="#0F172A"/>' +
          '<rect x="24" y="24" width="752" height="452" rx="16" fill="#1E293B" stroke="#D97706" stroke-width="2"/>' +
          '<text x="400" y="235" fill="#F8FAFC" font-family="sans-serif" font-size="22" font-weight="bold" text-anchor="middle">OLIVE TREE INTERIORS</text>' +
          '<text x="400" y="270" fill="#FBBF24" font-family="sans-serif" font-size="14" text-anchor="middle">Site Progress Photograph</text>' +
        '</svg>'
      );

      var VERIFIED_PHOTOS = {};

      var BUILD_STAGES = [
        { num: 1, label: 'Groundworks & Foundations' },
        { num: 2, label: 'Brickwork & RSJ Steels' },
        { num: 3, label: 'Roof & Weatherproofing' },
        { num: 4, label: 'First Fix Electrics & Plumbing' },
        { num: 5, label: 'Plastering & Second Fix' },
        { num: 6, label: 'Snagging & Handover' }
      ];

      var PHOTO_PRESETS = [];

      var SITE_LEAD_AUTO_REPLIES = [
        'Thanks for the message! I will upload the latest site photos and an update straight after.',
        'All noted on our site log. I have confirmed the measurements with our lead sparky and carpenter on site this morning.',
        'Cheers! I will snap a couple more progress photos before we lock up the site at 16:30 today.'
      ];
      var siteLeadReplyCursor = 0;

      function getDefaultProjects() {
        return {};
      }

      var projects = getDefaultProjects();

      var DEMO_SESSION_KEY = 'oti_demo_session_v1';

      var appState = {
        role: 'client',
        projectId: 'proj-1',
        activeTab: 'photos',
        photoFilter: 'All',
        docFilter: 'All',
        lightboxIndex: 0,
        stagedPhotoUrl: null,
        signingVariationId: null,
        ownerUnlocked: false,
        demoRole: null,
        demoUserEmail: ''
      };

      // Demo session disabled in production mode

      function setDemoSession(role, email) {
        // Production: no demo/default user fallback. A stale demo
        // session must never impersonate or replace the signed-in
        // Firebase user on refresh.
        clearDemoSession();
      }

      function clearDemoSession() {
        appState.demoRole = null;
        appState.demoUserEmail = '';
        appState.ownerUnlocked = false;
        try {
          window.sessionStorage.removeItem(DEMO_SESSION_KEY);
        } catch (err) {}
      }

      function loadPersistedState() {
        if (getActiveFirebaseConfig()) {
          projects = {};
          profiles = getDefaultProfiles();
          try {
            window.localStorage.removeItem(STORAGE_KEY);
            window.localStorage.removeItem(PROFILES_STORAGE_KEY);
          } catch (err) {}
          return;
        }
        try {
          var raw = window.localStorage.getItem(STORAGE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
              Object.keys(parsed).forEach(function (pid) {
                if (parsed[pid] && typeof parsed[pid] === 'object') {
                  parsed[pid].progress = normaliseProgress(parsed[pid].progress);
                }
              });
              projects = parsed;
            }
          }
        } catch (err) {
          projects = getDefaultProjects();
        }
        loadPersistedProfiles();
      }

      function loadPersistedProfiles() {
        if (getActiveFirebaseConfig()) {
          profiles = getDefaultProfiles();
          return;
        }
        try {
          var raw = window.localStorage.getItem(PROFILES_STORAGE_KEY);
          if (raw) {
            profiles = normaliseProfiles(JSON.parse(raw));
          }
        } catch (err) {
          profiles = getDefaultProfiles();
        }
      }

      function savePersistedProfiles() {
        try {
          window.localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
        } catch (err) {}

        if (firebaseState.db && firebaseState.configured && firebaseState.userRole === 'owner' && profilesDirectoryLoaded) {
          var cleanProfiles = JSON.parse(JSON.stringify(profiles));
          firebaseState.db.collection('profiles').doc('directory').set(cleanProfiles, { merge: true }).catch(function (err) {
            console.warn('Firestore profiles write error:', err);
            if (err && err.code === 'permission-denied') {
              showToast(firebaseState.user
                ? 'Firestore permission denied — publish firestore.rules in Firebase Console.'
                : 'Sign in required to save profiles to Firestore.', 'info');
            } else {
              showToast('Profiles sync failed: ' + (err && err.message ? err.message : 'Unknown error'), 'info');
            }
          });
        }
      }

      // ---- Project documents persistence --------------------------------
      // Documents live in the `documents` array on the project doc.
      // Whole-project saves used to rewrite that array from whatever
      // (possibly stale) copy the saving portal held, so a chat/progress
      // save from another portal could silently drop a just-added PDF
      // or resurrect a just-deleted one. Document add/delete/update now
      // go through a Firestore transaction that only touches the
      // documents fields, and whole-project saves no longer write them
      // at all (except initial project creation). Deleted documents
      // leave a tombstone so auto-issued invoices / starter documents
      // are never re-created after deletion.
      function isDocumentTombstoned(tombstones, entry) {
        if (!entry) return false;
        return (Array.isArray(tombstones) ? tombstones : []).some(function (t) {
          if (!t) return false;
          if (t.id && entry.id && t.id === entry.id) return true;
          if (t.invoiceStageKey && entry.invoiceStageKey && t.invoiceStageKey === entry.invoiceStageKey) return true;
          return false;
        });
      }

      function mergeDocumentAdd(documents, tombstones, entry) {
        var docs = Array.isArray(documents) ? documents.slice() : [];
        if (!entry || !entry.id) return { documents: docs, added: false };
        if (isDocumentTombstoned(tombstones, entry)) return { documents: docs, added: false, tombstoned: true };
        if (docs.some(function (d) { return d && d.id === entry.id; })) {
          return { documents: docs, added: false, duplicate: true };
        }
        docs.unshift(entry);
        return { documents: docs, added: true };
      }

      function mergeDocumentDelete(documents, tombstones, docId) {
        var docs = Array.isArray(documents) ? documents.slice() : [];
        var tombs = Array.isArray(tombstones) ? tombstones.slice() : [];
        var removed = null;
        docs = docs.filter(function (d) {
          if (d && d.id === docId) { removed = d; return false; }
          return true;
        });
        if (removed && !tombs.some(function (t) { return t && t.id === docId; })) {
          tombs.push({
            id: docId,
            invoiceStageKey: removed.invoiceStageKey || '',
            ref: removed.ref || '',
            deletedAt: new Date().toISOString()
          });
          if (tombs.length > 200) tombs = tombs.slice(tombs.length - 200);
        }
        return { documents: docs, deletedDocumentIds: tombs, removed: removed };
      }

      // Run a documents mutation against the latest server copy.
      // mutator({documents, deletedDocumentIds, messages}) returns
      // {documents, deletedDocumentIds, messages?, result} or null to abort.
      function mutateProjectDocuments(projectId, mutator) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({ savedToFirestore: false, error: new Error('Sign in required to save documents to Firestore.') });
        }
        var ref = firebaseState.db.collection('projects').doc(projectId);
        var computed = null;
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Project not found in Firestore.');
            var data = snap.data() || {};
            var current = {
              documents: Array.isArray(data.documents) ? data.documents : [],
              deletedDocumentIds: Array.isArray(data.deletedDocumentIds) ? data.deletedDocumentIds : [],
              messages: Array.isArray(data.messages) ? data.messages : []
            };
            var next = mutator(current);
            if (!next) { computed = null; return; }
            computed = next;
            var update = {
              documents: next.documents,
              deletedDocumentIds: next.deletedDocumentIds,
              updatedAt: new Date().toISOString()
            };
            if (next.messages) update.messages = next.messages;
            tx.update(ref, update);
          });
        }).then(function () {
          if (computed && projects[projectId]) {
            projects[projectId].documents = computed.documents;
            projects[projectId].deletedDocumentIds = computed.deletedDocumentIds;
            if (computed.messages) projects[projectId].messages = computed.messages;
          }
          return { savedToFirestore: true, projectId: projectId, result: computed ? computed.result : null };
        }).catch(function (err) {
          console.warn('Firestore document write error:', err);
          return { savedToFirestore: false, projectId: projectId, error: err };
        });
      }



      // Append one chat message transactionally against the latest
      // server copy, so a stale portal cannot resurrect messages the
      // owner has cleared (or drop ones just sent).
      function appendProjectMessage(projectId, messageEntry) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({ savedToFirestore: false });
        }
        var ref = firebaseState.db.collection('projects').doc(projectId);
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Project not found in Firestore.');
            var data = snap.data() || {};
            var messages = Array.isArray(data.messages) ? data.messages.slice() : [];
            if (!messages.some(function (m) { return m && m.id === messageEntry.id; })) {
              messages.push(messageEntry);
            }
            tx.update(ref, { messages: messages, updatedAt: new Date().toISOString() });
          });
        }).then(function () { return { savedToFirestore: true }; })
          .catch(function (err) {
            console.warn('Firestore chat append error:', err);
            return { savedToFirestore: false, error: err };
          });
      }

      // Owner-only: clear a project's chat. Messages live as an array on
      // the project doc, so clearing is one transaction setting it to []
      // (count read from the latest server copy, not a stale local one),
      // stamping an audit trail on the project. Chat notifications for
      // the project are then deleted in batches. Project, quotes and
      // documents are untouched. Rules enforce owner-only: members may
      // not shrink messages, and only owners may delete notifications.
      function clearProjectChat(projectId) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({ cleared: false, error: new Error('Sign in required to clear chat.') });
        }
        if (firebaseState.userRole !== 'owner') {
          return Promise.resolve({ cleared: false, error: new Error('Only the owner can clear project chat.') });
        }
        var ref = firebaseState.db.collection('projects').doc(projectId);
        var deletedCount = 0;
        var clearedAt = new Date().toISOString();
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Project not found in Firestore.');
            var data = snap.data() || {};
            deletedCount = Array.isArray(data.messages) ? data.messages.length : 0;
            tx.update(ref, {
              messages: [],
              chatClearedAt: clearedAt,
              chatClearedBy: firebaseState.user.email || firebaseState.user.uid,
              chatClearedCount: deletedCount,
              updatedAt: clearedAt
            });
          });
        }).then(function () {
          if (projects[projectId]) {
            projects[projectId].messages = [];
            projects[projectId].chatClearedAt = clearedAt;
            projects[projectId].chatClearedCount = deletedCount;
          }
          // Delete this project's chat notifications, 400 per batch,
          // looping until none remain (pagination-safe).
          var notificationsDeleted = 0;
          function deleteBatch() {
            return firebaseState.db.collection('notifications')
              .where('projectId', '==', projectId)
              .where('type', '==', 'chat')
              .limit(400)
              .get()
              .then(function (snap) {
                if (snap.empty) return notificationsDeleted;
                var batch = firebaseState.db.batch();
                snap.docs.forEach(function (doc) { batch.delete(doc.ref); });
                return batch.commit().then(function () {
                  notificationsDeleted += snap.size;
                  return snap.size === 400 ? deleteBatch() : notificationsDeleted;
                });
              });
          }
          return deleteBatch().then(function (n) {
            return { cleared: true, projectId: projectId, deletedCount: deletedCount, notificationsDeleted: n };
          }).catch(function (err) {
            // Chat itself is cleared; notification tidy-up failing is a
            // warning, not a reason to report the clear as failed.
            console.warn('Chat notification cleanup error:', err);
            return { cleared: true, projectId: projectId, deletedCount: deletedCount,
              notificationsDeleted: notificationsDeleted,
              warning: 'Chat cleared, but some chat notifications could not be removed.' };
          });
        }).catch(function (err) {
          console.warn('Clear chat error:', err);
          return { cleared: false, projectId: projectId, error: err };
        });
      }


      // ---- Quote chat (before conversion to a project) -----------------
      // Messages live as an array on the quote doc, same transactional
      // append pattern as project chat: a stale portal cannot resurrect
      // a cleared quote chat or drop a just-sent message. Access is
      // owner + the assigned client only (quotes have no builder
      // assignment); firestore.rules enforces that per quote.
      function appendQuoteMessage(quoteId, messageEntry) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({ savedToFirestore: false });
        }
        var ref = firebaseState.db.collection('quotes').doc(quoteId);
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Quote not found in Firestore.');
            var data = snap.data() || {};
            var messages = Array.isArray(data.messages) ? data.messages.slice() : [];
            if (!messages.some(function (m) { return m && m.id === messageEntry.id; })) {
              messages.push(messageEntry);
            }
            tx.update(ref, { messages: messages, updatedAt: new Date().toISOString() });
          });
        }).then(function () { return { savedToFirestore: true }; })
          .catch(function (err) {
            console.warn('Firestore quote chat append error:', err);
            return { savedToFirestore: false, error: err };
          });
      }

      // Owner-only clear of a quote chat, mirroring clearProjectChat.
      function clearQuoteChat(quoteId) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({ cleared: false, error: new Error('Sign in required to clear chat.') });
        }
        if (firebaseState.userRole !== 'owner') {
          return Promise.resolve({ cleared: false, error: new Error('Only the owner can clear quote chat.') });
        }
        var ref = firebaseState.db.collection('quotes').doc(quoteId);
        var deletedCount = 0;
        var clearedAt = new Date().toISOString();
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Quote not found in Firestore.');
            var data = snap.data() || {};
            deletedCount = Array.isArray(data.messages) ? data.messages.length : 0;
            tx.update(ref, {
              messages: [],
              chatClearedAt: clearedAt,
              chatClearedBy: firebaseState.user.email || firebaseState.user.uid,
              chatClearedCount: deletedCount,
              updatedAt: clearedAt
            });
          });
        }).then(function () {
          var notificationsDeleted = 0;
          function deleteBatch() {
            return firebaseState.db.collection('notifications')
              .where('quoteId', '==', quoteId)
              .where('type', '==', 'quote-chat')
              .limit(400)
              .get()
              .then(function (snap) {
                if (snap.empty) return notificationsDeleted;
                var batch = firebaseState.db.batch();
                snap.docs.forEach(function (doc) { batch.delete(doc.ref); });
                return batch.commit().then(function () {
                  notificationsDeleted += snap.size;
                  return snap.size === 400 ? deleteBatch() : notificationsDeleted;
                });
              });
          }
          return deleteBatch().then(function (n) {
            return { cleared: true, quoteId: quoteId, deletedCount: deletedCount, notificationsDeleted: n };
          }).catch(function (err) {
            console.warn('Quote chat notification cleanup error:', err);
            return { cleared: true, quoteId: quoteId, deletedCount: deletedCount,
              notificationsDeleted: notificationsDeleted,
              warning: 'Chat cleared, but some chat notifications could not be removed.' };
          });
        }).catch(function (err) {
          console.warn('Clear quote chat error:', err);
          return { cleared: false, quoteId: quoteId, error: err };
        });
      }

      function addProjectDocument(projectId, entry, messageEntry) {
        return mutateProjectDocuments(projectId, function (current) {
          var merged = mergeDocumentAdd(current.documents, current.deletedDocumentIds, entry);
          var messages = current.messages.slice();
          if (merged.added && messageEntry && messageEntry.id
              && !messages.some(function (m) { return m && m.id === messageEntry.id; })) {
            messages.push(messageEntry);
          }
          return {
            documents: merged.documents,
            deletedDocumentIds: current.deletedDocumentIds,
            messages: messages,
            result: merged
          };
        });
      }

      function updateProjectDocument(projectId, docId, patch) {
        return mutateProjectDocuments(projectId, function (current) {
          var found = false;
          var docs = current.documents.map(function (d) {
            if (d && d.id === docId) { found = true; return Object.assign({}, d, patch || {}); }
            return d;
          });
          return {
            documents: docs,
            deletedDocumentIds: current.deletedDocumentIds,
            result: { updated: found }
          };
        });
      }

      function deleteProjectDocument(projectId, docId) {
        return mutateProjectDocuments(projectId, function (current) {
          var merged = mergeDocumentDelete(current.documents, current.deletedDocumentIds, docId);
          return {
            documents: merged.documents,
            deletedDocumentIds: merged.deletedDocumentIds,
            result: merged
          };
        }).then(function (res) {
          if (!res.savedToFirestore) return res;
          var removed = res.result && res.result.removed;
          res.removed = removed || null;
          // Firestore entry is gone and tombstoned; Storage cleanup is
          // best-effort (no storage.rules in repo — console rules decide).
          if (removed && removed.storagePath && firebaseState.storage) {
            return firebaseState.storage.ref().child(removed.storagePath).delete().then(function () {
              res.storageDeleted = true;
              return res;
            }).catch(function (err) {
              console.warn('Storage delete error:', err);
              res.storageDeleted = false;
              res.storageError = err;
              return res;
            });
          }
          res.storageDeleted = !removed || !removed.storagePath;
          return res;
        });
      }


      function cloneJson(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
      function rememberProjectBaseline(pid, data) {
        if (pid && data) firebaseState.projectBaselines[pid] = cloneJson(data);
      }
      // Field-level project write: only the named fields are sent, so a
      // builder progress save can never clobber a photo/document/chat
      // Chris or the client added a second earlier (and vice versa).
      // Owner/client/builder portals all listen with onSnapshot, so the
      // update appears in every open portal without a refresh.
      function patchProjectFields(projectId, fields) {
        if (!projectId || !fields || !Object.keys(fields).length) return Promise.resolve({ savedToFirestore: false });
        if (projects[projectId]) Object.assign(projects[projectId], cloneJson(fields));
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) return Promise.resolve({ savedToFirestore: false });
        var payload = cloneJson(fields);
        payload.updatedAt = new Date().toISOString();
        return firebaseState.db.collection('projects').doc(projectId).update(payload).then(function () {
          if (firebaseState.projectBaselines[projectId]) Object.assign(firebaseState.projectBaselines[projectId], cloneJson(payload));
          return { savedToFirestore: true, projectId: projectId };
        }).catch(function (err) {
          console.warn('Firestore field write error:', err);
          showToast('Cloud sync failed: ' + (err && err.message ? err.message : 'Unknown error'), 'info');
          return { savedToFirestore: false, projectId: projectId, error: err };
        });
      }
      // Transactional array mutation (photos/variations) against the
      // latest server copy: concurrent adds from builder/owner/client
      // merge instead of last-writer-wins on the whole array.
      function mutateProjectArray(projectId, field, mutator) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) return Promise.resolve({ savedToFirestore: false });
        var ref = firebaseState.db.collection('projects').doc(projectId);
        var computed = null;
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Project not found in Firestore.');
            var data = snap.data() || {};
            var current = Array.isArray(data[field]) ? cloneJson(data[field]) : [];
            computed = mutator(current);
            if (!computed) return;
            var update = { updatedAt: new Date().toISOString() };
            update[field] = computed;
            tx.update(ref, update);
          });
        }).then(function () {
          if (computed && projects[projectId]) projects[projectId][field] = cloneJson(computed);
          if (computed && firebaseState.projectBaselines[projectId]) firebaseState.projectBaselines[projectId][field] = cloneJson(computed);
          return { savedToFirestore: true, projectId: projectId, value: computed };
        }).catch(function (err) {
          console.warn('Firestore array write error:', err);
          showToast('Cloud sync failed: ' + (err && err.message ? err.message : 'Unknown error'), 'info');
          return { savedToFirestore: false, projectId: projectId, error: err };
        });
      }

      function savePersistedState(targetProjectId, options) {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
        } catch (err) {
          // Ignore storage quota errors if user uploads a large local image
        }

        if (firebaseState.db && firebaseState.configured) {
          var pid = targetProjectId || appState.projectId;
          var projData = projects[pid];
          if (projData) {
            projData.progress = normaliseProgress(projData.progress);
            var cleanPayload = JSON.parse(JSON.stringify(projData));
            // Documents are only written transactionally (add/delete/
            // update helpers above) so a stale whole-project save from
            // another portal cannot drop added files or resurrect
            // deleted ones. Initial project creation opts back in.
            if (!options || !options.includeDocuments) {
              delete cleanPayload.documents;
              delete cleanPayload.deletedDocumentIds;
            }
            // Chat likewise: messages are only written transactionally
            // (appendProjectMessage / clearProjectChat / document
            // helpers) so a stale whole-project save cannot resurrect
            // a cleared chat. Initial creation opts back in.
            if (!options || !options.includeMessages) {
              delete cleanPayload.messages;
            }
            delete cleanPayload._issuedDocEntries;
            cleanPayload.id = pid;
            // Diff against the last server snapshot: only fields this
            // portal actually changed are written. A stale owner/client
            // tab saving can no longer revert a builder's progress,
            // photos, variations or diary (or vice versa). Creation
            // (no baseline / explicit include flags) writes everything.
            var baseline = firebaseState.projectBaselines[pid];
            var isCreation = !baseline || (options && (options.includeDocuments || options.includeMessages));
            var payload = cleanPayload;
            if (!isCreation) {
              payload = {};
              Object.keys(cleanPayload).forEach(function (k) {
                if (k === 'updatedAt') return;
                if (JSON.stringify(cleanPayload[k]) !== JSON.stringify(baseline[k])) payload[k] = cleanPayload[k];
              });
              if (!Object.keys(payload).length) return Promise.resolve({ savedToFirestore: true, projectId: pid, unchanged: true });
            }
            payload.updatedAt = new Date().toISOString();
            var write = isCreation
              ? firebaseState.db.collection('projects').doc(pid).set(payload, { merge: true })
              : firebaseState.db.collection('projects').doc(pid).update(payload);
            return write.then(function () {
              rememberProjectBaseline(pid, Object.assign({}, baseline || {}, cloneJson(payload)));
              return { savedToFirestore: true, projectId: pid };
            }).catch(function (err) {
              console.warn('Firestore write error:', err);
              if (err && err.code === 'permission-denied') {
                showToast(firebaseState.user
                  ? 'Firestore permission denied — publish firestore.rules in Firebase Console.'
                  : 'Sign in required to save changes to Firestore.', 'info');
              } else {
                showToast('Cloud sync failed: ' + (err && err.message ? err.message : 'Unknown error'), 'info');
              }
              return { savedToFirestore: false, projectId: pid, error: err };
            });
          }
        }
        return Promise.resolve({ savedToFirestore: false });
      }

      // Owner-only hard delete. Removes the project document and cleans up
      // references to it: client profiles (profiles/directory), user docs
      // (projectId/projectIds) and quotes (convertedProjectId cleared, the
      // quote itself is kept). Notification queue entries are NOT deleted:
      // firestore.rules forbids deleting them (allow update, delete: if
      // false), so they remain as a historical push log. Uploaded Storage
      // photos/documents are also not deleted. Returns a Promise resolving
      // to { deleted: bool, warnings: [string] }; the local copy is only
      // removed once Firestore confirms the delete (or immediately when
      // Firestore is not configured, e.g. local demo mode).
      function deleteProjectFromFirestore(pid) {
        if (!pid) return Promise.resolve({ deleted: false, warnings: ['No project id'] });
        var warnings = [];

        function removeLocalCopy() {
          delete projects[pid];
          if (appState.projectId === pid) appState.projectId = '';
          try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
          } catch (err) {}
        }

        // Client profiles in the directory that point at this project.
        var profilesChanged = false;
        (profiles.clients || []).forEach(function (c) {
          if (Array.isArray(c.projectIds) && c.projectIds.indexOf(pid) !== -1) {
            c.projectIds = c.projectIds.filter(function (id) { return id !== pid; });
            profilesChanged = true;
          }
          if (c.projectId === pid) {
            c.projectId = (Array.isArray(c.projectIds) && c.projectIds[0]) || '';
            profilesChanged = true;
          }
        });
        if (profilesChanged) savePersistedProfiles();

        if (!firebaseState.db || !firebaseState.configured) {
          removeLocalCopy();
          return Promise.resolve({ deleted: true, warnings: warnings });
        }
        var db = firebaseState.db;

        function cleanQuotes() {
          return db.collection('quotes').where('convertedProjectId', '==', pid).get()
            .then(function (snap) {
              var ops = [];
              snap.forEach(function (doc) {
                ops.push(doc.ref.update({ convertedProjectId: '', updatedAt: new Date().toISOString() }));
              });
              return Promise.all(ops);
            })
            .catch(function (err) {
              console.warn('Quote cleanup error:', err);
              warnings.push('linked quote reference could not be cleared');
            });
        }

        function cleanUsers() {
          // Every assigned client may hold the link: array links for
          // multi-client projects, plus any legacy singular link.
          return Promise.all([
            db.collection('users').where('projectIds', 'array-contains', pid).get(),
            db.collection('users').where('projectId', '==', pid).get()
          ]).then(function (snaps) {
              var ops = [];
              var seenDocs = {};
              snaps.forEach(function (snap) { snap.forEach(function (doc) {
                if (seenDocs[doc.id]) return;
                seenDocs[doc.id] = true;
                var data = doc.data() || {};
                var remaining = (Array.isArray(data.projectIds) ? data.projectIds : [])
                  .filter(function (id) { return id !== pid; });
                var patch = { projectIds: remaining };
                if (data.projectId === pid) patch.projectId = remaining[0] || '';
                ops.push(doc.ref.update(patch));
              }); });
              return Promise.all(ops);
            })
            .catch(function (err) {
              console.warn('User cleanup error:', err);
              warnings.push('user project links could not be cleaned up');
            });
        }

        return cleanQuotes()
          .then(cleanUsers)
          .then(function () { return db.collection('projects').doc(pid).delete(); })
          .then(function () {
            removeLocalCopy();
            return { deleted: true, warnings: warnings };
          })
          .catch(function (err) {
            console.warn('Firestore delete error:', err);
            return { deleted: false, warnings: warnings, error: err };
          });
      }

      // =====================================================================
      // FIREBASE & CLOUD FIRESTORE INTEGRATION
      // =====================================================================
      function isValidFirebaseConfig(cfg) {
        return !!(cfg && cfg.apiKey && cfg.projectId && cfg.apiKey !== 'YOUR_API_KEY' && cfg.projectId !== 'YOUR_PROJECT_ID');
      }

      function getActiveFirebaseConfig() {
        // Built-in config only: a config saved by the old setup modal in
        // a browser must never silently point a portal at another project.
        return isValidFirebaseConfig(DEFAULT_FIREBASE_CONFIG) ? DEFAULT_FIREBASE_CONFIG : null;
      }

      function updateDbStatusUI(status, label) {
        var pill = document.getElementById('db-status-pill');
        var dot = document.getElementById('db-status-dot');
        var text = document.getElementById('db-status-text');
        if (!pill || !dot || !text) return;

        if (status === 'live') {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 tracking-wider uppercase';
          dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
          text.textContent = label || 'Firestore Live';
        } else if (status === 'auth-required') {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-sky-500/20 text-sky-400 border border-sky-500/30 tracking-wider uppercase';
          dot.className = 'w-2 h-2 rounded-full bg-sky-400';
          text.textContent = label || 'Sign In to Sync';
        } else {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30 tracking-wider uppercase';
          dot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse';
          text.textContent = label || 'Local Demo';
        }
      }

      function updateAuthUI() {
        var area = document.getElementById('auth-user-area');
        if (!area) return;
        if (firebaseState.user) {
          var displayLabel = firebaseState.user.displayName || firebaseState.user.email || 'Signed In';
          var roleBadge = firebaseState.userRole === 'owner'
            ? 'Owner'
            : (firebaseState.userRole === 'builder' ? 'Builder' : 'Client');
          var roleColor = firebaseState.userRole === 'owner'
            ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
            : (firebaseState.userRole === 'builder'
              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
              : 'bg-sky-500/20 text-sky-300 border-sky-500/30');
          area.innerHTML =
            '<span class="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-slate-900 border border-slate-700 text-slate-200">' +
              '<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase border ' + roleColor + '">' + roleBadge + '</span>' +
              '<span class="max-w-[130px] truncate">' + escapeHtml(displayLabel) + '</span>' +
            '</span>' +
            '<button type="button" data-action="sign-out" class="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors shrink-0">Sign Out</button>';
        } else {
          area.innerHTML =
            '<button id="btn-auth-open" type="button" data-action="open-auth-modal" class="px-3 py-1.5 lg:py-2 rounded-xl text-xs font-semibold bg-amber-700 hover:bg-amber-800 text-white transition-colors shrink-0 whitespace-nowrap">Sign In</button>';
        }

        var navBuilder = document.getElementById('nav-link-builder');
        var navOwner = document.getElementById('nav-link-owner');
        var resetBtn = document.getElementById('btn-reset-demo');
        var isClientOnly = !!(firebaseState.user && firebaseState.userRole === 'client');
        var isBuilderOnly = !!(firebaseState.user && firebaseState.userRole === 'builder');
        if (navBuilder) navBuilder.classList.toggle('hidden', isClientOnly);
        if (navOwner) navOwner.classList.toggle('hidden', isClientOnly || isBuilderOnly);
        if (resetBtn) resetBtn.classList.toggle('hidden', isClientOnly);
      }

      function getVisibleProjectKeys() {
        var allKeys = Object.keys(projects);
        var role = firebaseState.userRole;
        // Archived projects are hidden from owner and builder default
        // lists (owner reaches them via the Archive tab). Clients still
        // see their own archived/completed project, labelled as such.
        var activeKeys = (role === 'client')
          ? allKeys
          : allKeys.filter(function (k) { return !(projects[k] && projects[k].archived); });
        if (firebaseState.user && role === 'client') {
          var emailLower = (firebaseState.user.email || '').toLowerCase();
          var uid = firebaseState.user.uid;
          var allowed = {};
          var matchedClients = (profiles.clients || []).filter(function (c) {
            var matchEmail = c.email && c.email.toLowerCase() === emailLower;
            var matchUid = c.authUid && c.authUid === uid;
            return matchEmail || matchUid;
          });
          // Union every link path: directory profile projectIds,
          // user-doc assigned ids and clientEmail match. An early
          // return on the directory match hid projects linked only
          // by email / user doc (and vice versa).
          matchedClients.forEach(function (c) {
            if (Array.isArray(c.projectIds)) {
              c.projectIds.forEach(function (pid) {
                if (pid && projects[pid]) allowed[pid] = true;
              });
            }
            if (c.projectId && projects[c.projectId]) {
              allowed[c.projectId] = true;
            }
          });
          if (firebaseState.assignedProjectId && projects[firebaseState.assignedProjectId]) {
            allowed[firebaseState.assignedProjectId] = true;
          }
          if (Array.isArray(firebaseState.assignedProjectIds)) {
            firebaseState.assignedProjectIds.forEach(function (apid) {
              if (apid && projects[apid]) allowed[apid] = true;
            });
          }
          var matchedClientIds = matchedClients.map(function (c) { return c.id; });
          if (firebaseState.profileId) matchedClientIds.push(firebaseState.profileId);
          activeKeys.forEach(function (k) {
            var p = projects[k];
            if (!p) return;
            if (emailLower && assignedClientEmails(p).indexOf(emailLower) !== -1) {
              allowed[k] = true;
            }
            if (uid && assignedClientUids(p).indexOf(uid) !== -1) {
              allowed[k] = true;
            }
            if (assignedClientIds(p, false).some(function (id) {
              return matchedClientIds.indexOf(id) !== -1;
            })) {
              allowed[k] = true;
            }
          });
          return activeKeys.filter(function (k) { return !!allowed[k]; });
        }
        if (firebaseState.user && role === 'builder') {
          var bEmailLower = (firebaseState.user.email || '').toLowerCase();
          var bUid = firebaseState.user.uid;
          var matchedBuilderIds = (profiles.builders || []).filter(function (b) {
            return (b.email && b.email.toLowerCase() === bEmailLower) || (b.authUid && b.authUid === bUid);
          }).map(function (b) { return b.id; });
          if (firebaseState.profileId && matchedBuilderIds.indexOf(firebaseState.profileId) === -1) matchedBuilderIds.push(firebaseState.profileId);
          return activeKeys.filter(function (k) {
            var p = projects[k];
            var assigned = p && Array.isArray(p.assignedBuilders) ? p.assignedBuilders : [];
            var assignedUids = p && Array.isArray(p.assignedBuilderUids) ? p.assignedBuilderUids : [];
            var assignedEmails = p && Array.isArray(p.assignedBuilderEmails) ? p.assignedBuilderEmails : [];
            return assignedUids.indexOf(bUid) !== -1 ||
              (bEmailLower && assignedEmails.some(function (e) { return String(e || '').trim().toLowerCase() === bEmailLower; })) ||
              matchedBuilderIds.some(function (bid) { return assigned.indexOf(bid) !== -1; });
          });
        }
        return activeKeys;
      }

      function refreshProjectSelector() {
        var select = document.getElementById('project-selector');
        if (!select) return;
        var currentVal = appState.projectId;
        var keys = getVisibleProjectKeys();
        if (!keys.length) {
          appState.projectId = '';
          select.innerHTML = '<option value="">' + (firebaseState.userRole === 'client' ? 'No assigned project' : (firebaseState.userRole === 'builder' ? 'No assigned jobs' : 'No projects yet')) + '</option>';
          return;
        }
        select.innerHTML = keys.map(function (k) {
          var p = projects[k];
          var archTag = p.archived ? '[Archived / Completed] ' : '';
          return '<option value="' + escapeHtml(k) + '">' + escapeHtml(archTag + p.address + ', ' + p.postcode + ' — ' + p.title) + '</option>';
        }).join('');
        if (keys.indexOf(currentVal) !== -1 && projects[currentVal]) {
          select.value = currentVal;
        } else {
          appState.projectId = keys[0];
          select.value = keys[0];
        }
      }

      // Bank details live in Firestore settings/bankDetails (signed-in read,
      // owner write per firestore.rules) — never hard-coded in public pages.
      function loadBankDetails() {
        if (!firebaseState.db || !firebaseState.user) return Promise.resolve(null);
        return firebaseState.db.collection('settings').doc('bankDetails').get().then(function (doc) {
          if (!doc.exists) return null;
          var d = doc.data() || {};
          if (!d.accountName || !d.sortCode || !d.accountNumber) return null;
          return { accountName: String(d.accountName), sortCode: String(d.sortCode), accountNumber: String(d.accountNumber) };
        }).catch(function () { return null; });
      }
      function saveBankDetails(details) {
        if (!firebaseState.db) return Promise.reject(new Error('Firebase not connected'));
        return firebaseState.db.collection('settings').doc('bankDetails').set({
          accountName: String(details.accountName || '').trim(),
          sortCode: String(details.sortCode || '').trim(),
          accountNumber: String(details.accountNumber || '').trim(),
          updatedAt: new Date().toISOString()
        }, { merge: true });
      }

      function seedProjectsToFirestore() {
        if (!firebaseState.db) {
          showToast('Connect Firebase first before initialising Firestore', 'info');
          return Promise.resolve(false);
        }
        return firebaseState.db.collection('profiles').doc('directory').set(profiles, { merge: true }).then(function () {
          showToast('Firestore workspace initialised. Create your first project in the Owner Console.', 'success');
          return true;
        }).catch(function (err) {
          console.warn('Firestore init error:', err);
          showToast('Could not initialise Firestore: ' + (err && err.message ? err.message : 'Check security rules / sign in'), 'info');
          return false;
        });
      }

      function provisionFirebaseAuthUser(email, password, displayName, role, profileId, projectId) {
        var cfg = getActiveFirebaseConfig();
        if (!cfg || !firebaseState.configured || typeof window.firebase === 'undefined') {
          return Promise.resolve({ created: false, reason: 'not-configured' });
        }
        if (!password || password.length < 6) {
          return Promise.resolve({ created: false, reason: 'no-password' });
        }

        var secondaryApp = null;
        try {
          var secondaryName = 'secondaryAdminApp' + (AUTH_SLOT ? '-' + AUTH_SLOT : '');
          var existing = window.firebase.apps.find(function (a) { return a.name === secondaryName; });
          secondaryApp = existing || window.firebase.initializeApp(cfg, secondaryName);
        } catch (err) {
          return Promise.resolve({ created: false, reason: err.message });
        }

        // NONE persistence: creating a user must never sign this or
        // any other tab in as the new account.
        var secondaryReady = Promise.resolve();
        try {
          if (window.firebase.auth && window.firebase.auth.Auth && window.firebase.auth.Auth.Persistence) {
            secondaryReady = secondaryApp.auth().setPersistence(window.firebase.auth.Auth.Persistence.NONE).catch(function () {});
          }
        } catch (err) {}
        return secondaryReady.then(function () {
          return secondaryApp.auth().createUserWithEmailAndPassword(email, password);
        }).then(function (cred) {
          var newUid = cred.user.uid;
          return cred.user.updateProfile({ displayName: displayName }).catch(function () {}).then(function () {
            return firebaseState.db.collection('users').doc(newUid).set({
              email: email,
              displayName: displayName,
              role: role,
              profileId: profileId || '',
              projectId: projectId || '',
              projectIds: projectId ? [projectId] : [],
              createdByOwner: true,
              createdAt: new Date().toISOString()
            }, { merge: true });
          }).then(function () {
            return secondaryApp.auth().signOut().catch(function () {});
          }).then(function () {
            return { created: true, uid: newUid };
          });
        }).catch(function (err) {
          return secondaryApp.auth().signOut().catch(function () {}).then(function () {
            return { created: false, reason: err && err.message ? err.message : 'Auth creation failed' };
          });
        });
      }

      function subscribeToProjects() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeProjects) {
          firebaseState.unsubscribeProjects();
          firebaseState.unsubscribeProjects = null;
        }
        (firebaseState.unsubscribeProjectListeners || []).forEach(function (u) {
          try { u(); } catch (err) {}
        });
        firebaseState.unsubscribeProjectListeners = [];

        // Firestore rules only allow reading projects the user is linked
        // to, and rules are not filters: non-owners must query with
        // matching constraints or the listener is denied outright.
        if (!firebaseState.user) {
          projects = {};
          updateDbStatusUI('auth-required', 'Sign In to Sync');
          refreshProjectSelector();
          renderAll();
          return;
        }

        var role = firebaseState.userRole;
        var email = (firebaseState.user.email || '').toLowerCase();
        var col = firebaseState.db.collection('projects');

        function normaliseProject(doc) {
          var d = doc.data() || {};
          if (!d.id) d.id = doc.id;
          if (!Array.isArray(d.photos)) d.photos = [];
          if (!Array.isArray(d.documents)) d.documents = [];
          if (!Array.isArray(d.deletedDocumentIds)) d.deletedDocumentIds = [];
          // Firestore is authoritative; tombstones also guard against a
          // stale client rewriting a deleted document back in.
          d.documents = d.documents.filter(function (doc) {
            return doc && !isDocumentTombstoned(d.deletedDocumentIds, doc);
          });
          if (!Array.isArray(d.variations)) d.variations = [];
          if (!Array.isArray(d.payments)) d.payments = [];
          if (!Array.isArray(d.messages)) d.messages = [];
          d.clientProfileIds = assignedClientIds(d, false);
          d.clientEmails = assignedClientEmails(d);
          d.clientUids = assignedClientUids(d);
          d.clientNames = assignedClientNames(d);
          d.progress = normaliseProgress(d.progress);
          return d;
        }

        function onProjectsError(err) {
          console.warn('Firestore listener error:', err);
          // Parallel queries (uid + email): one denied listener must
          // not flip the banner to Access Denied when another query
          // already delivered jobs successfully.
          if (firebaseState.projectsQuerySucceeded) return;
          firebaseState.connected = false;
          if (err && err.code === 'permission-denied') {
            // Signed in but denied is NOT a sign-in problem: say so,
            // with the account, instead of misleading Sign In to Sync.
            updateDbStatusUI('auth-required', firebaseState.user
              ? 'Access Denied: ' + (firebaseState.user.email || 'wrong account')
              : 'Sign In to Sync');
          } else {
            updateDbStatusUI('local', 'Offline');
          }
        }

        var queryDocs = null;
        function applySnapshot(snapshot, qIdx) {
          if (!queryDocs) queryDocs = queries.map(function () { return {}; });
          snapshot.docChanges().forEach(function (change) {
            if (change.type === 'removed') {
              delete queryDocs[qIdx][change.doc.id];
            } else {
              queryDocs[qIdx][change.doc.id] = normaliseProject(change.doc);
            }
          });
          var union = {};
          queryDocs.forEach(function (set) { Object.keys(set).forEach(function (id) { union[id] = set[id]; }); });
          projects = union;
          Object.keys(union).forEach(function (id) { rememberProjectBaseline(id, union[id]); });
          firebaseState.connected = true;
          firebaseState.projectsQuerySucceeded = true;
          updateDbStatusUI('live', 'Firestore Live');
          refreshProjectSelector();
          renderAll();
          renderOwnerConsole();
        }

        projects = {};
        firebaseState.projectsQuerySucceeded = false;

        if (role === 'owner') {
          firebaseState.unsubscribeProjects = col.onSnapshot(function (snapshot) {
            if (snapshot.empty) {
              seedProjectsToFirestore(false);
              return;
            }
            var updated = {};
            snapshot.forEach(function (doc) {
              updated[doc.id] = normaliseProject(doc);
            });
            projects = updated;
            Object.keys(updated).forEach(function (id) { rememberProjectBaseline(id, updated[id]); });
            firebaseState.connected = true;
            updateDbStatusUI('live', 'Firestore Live');
            refreshProjectSelector();
            renderAll();
            renderOwnerConsole();
          }, onProjectsError);
          return;
        }

        var queries = [];
        if (role === 'builder') {
          // Rules are not filters: a where('assignedBuilders',
          // 'array-contains', profileId) query is DENIED outright,
          // because the rules engine cannot prove the query value
          // equals users/{uid}.profileId (it lives in another doc).
          // That denied listener is why assigned builders saw no
          // jobs. Query only on fields the rules can prove from the
          // auth token itself: uid and email. Owner assignment +
          // owner-load backfill keep both arrays populated from
          // assignedBuilders (see syncBuilderAssignments in
          // owner.html), so existing assignments appear without
          // anyone re-saving the project.
          if (firebaseState.user) queries.push(col.where('assignedBuilderUids', 'array-contains', firebaseState.user.uid));
          if (email) queries.push(col.where('assignedBuilderEmails', 'array-contains', email));
        } else {
          // Client: projects linked by email, plus any project ids
          // linked on the user account document OR the directory
          // client profile (owner assignment writes the directory
          // first; the user doc link may lag or be missing).
          if (email) queries.push(col.where('clientEmail', '==', email));
          var rawEmail = firebaseState.user.email || '';
          if (rawEmail && rawEmail !== email) {
            queries.push(col.where('clientEmail', '==', rawEmail));
          }
          // Multi-client projects: every assigned client queries by
          // the denormalised email/uid arrays (rules prove these from
          // the auth token, like the builder arrays).
          if (email) queries.push(col.where('clientEmails', 'array-contains', email));
          if (firebaseState.user && firebaseState.user.uid) {
            queries.push(col.where('clientUids', 'array-contains', firebaseState.user.uid));
          }
          var linkedIds = {};
          if (firebaseState.assignedProjectId) linkedIds[firebaseState.assignedProjectId] = true;
          (firebaseState.assignedProjectIds || []).forEach(function (pid) {
            if (pid) linkedIds[pid] = true;
          });
          (profiles.clients || []).forEach(function (c) {
            var match = (c.email && c.email.toLowerCase() === email) ||
              (c.authUid && c.authUid === firebaseState.user.uid) ||
              (firebaseState.profileId && c.id === firebaseState.profileId);
            if (!match) return;
            if (c.projectId) linkedIds[c.projectId] = true;
            (Array.isArray(c.projectIds) ? c.projectIds : []).forEach(function (pid) {
              if (pid) linkedIds[pid] = true;
            });
          });
          Object.keys(linkedIds).forEach(function (pid) {
            queries.push(col.doc(pid));
          });
        }

        if (!queries.length) {
          firebaseState.connected = true;
          updateDbStatusUI('live', 'Firestore Live');
          refreshProjectSelector();
          renderAll();
          renderOwnerConsole();
          return;
        }

        queries.forEach(function (q, qIdx) {
          var unsub = q.onSnapshot(function (snapshot) {
            // Document listeners deliver a single doc, queries a snapshot.
            if (snapshot && typeof snapshot.docChanges === 'function') {
              applySnapshot(snapshot, qIdx);
            } else if (snapshot && snapshot.exists) {
              if (!queryDocs) queryDocs = queries.map(function () { return {}; });
              queryDocs[qIdx][snapshot.id] = normaliseProject(snapshot);
              var union2 = {};
              queryDocs.forEach(function (set) { Object.keys(set).forEach(function (id) { union2[id] = set[id]; }); });
              projects = union2;
              Object.keys(union2).forEach(function (id) { rememberProjectBaseline(id, union2[id]); });
              firebaseState.connected = true;
              updateDbStatusUI('live', 'Firestore Live');
              refreshProjectSelector();
              renderAll();
              renderOwnerConsole();
            }
          }, onProjectsError);
          firebaseState.unsubscribeProjectListeners.push(unsub);
        });
      }

      function subscribeToProfiles() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeProfiles) {
          firebaseState.unsubscribeProfiles();
          firebaseState.unsubscribeProfiles = null;
        }
        firebaseState.unsubscribeProfiles = firebaseState.db.collection('profiles').doc('directory').onSnapshot(function (doc) {
          if (doc.exists) {
            profilesDirectoryLoaded = true;
            var data = doc.data();
            if (data && typeof data === 'object') {
              profiles = normaliseProfiles(data);
              if (firebaseState.user && firebaseState.userRole && firebaseState.userRole !== 'owner') {
                var uEmail = (firebaseState.user.email || '').toLowerCase();
                var isListedBuilder = profiles.builders.some(function (b) {
                  return (b.email && b.email.toLowerCase() === uEmail) || (b.authUid && b.authUid === firebaseState.user.uid);
                });
                if (isListedBuilder && firebaseState.userRole === 'builder') {
                  var mb2 = profiles.builders.find(function (b) { return (b.email && b.email.toLowerCase() === uEmail) || (b.authUid && b.authUid === firebaseState.user.uid); });
                  if (mb2 && firebaseState.profileId !== mb2.id) { firebaseState.profileId = mb2.id; subscribeToProjects(); }
                }
                if (!isListedBuilder && firebaseState.userRole === 'builder' && firebaseState.docRole === 'client') {
                  // Removed from builder directory and users doc says
                  // client: role follows, listeners re-subscribe.
                  firebaseState.userRole = 'client';
                  subscribeToProjects(); subscribeToNotifications(); updateAuthUI();
                  if (typeof global.onOtiRoleGuard === 'function') global.onOtiRoleGuard('client');
                }
                if (isListedBuilder && firebaseState.userRole !== 'builder') {
                  firebaseState.userRole = 'builder';
                  var mb3 = profiles.builders.find(function (b) { return (b.email && b.email.toLowerCase() === uEmail) || (b.authUid && b.authUid === firebaseState.user.uid); });
                  if (mb3) firebaseState.profileId = mb3.id;
                  // Role flipped after project listeners started as
                  // client: re-subscribe or builder queries never run.
                  subscribeToProjects();
                  subscribeToNotifications();
                  updateAuthUI();
                  if (typeof global.onOtiRoleGuard === 'function') {
                    global.onOtiRoleGuard('builder');
                  }
                }
              }
              if (firebaseState.user && firebaseState.userRole === 'client') {
                var cEmail = (firebaseState.user.email || '').toLowerCase();
                var matched = (profiles.clients || []).filter(function (c) {
                  return (c.email && c.email.toLowerCase() === cEmail) ||
                    (c.authUid && c.authUid === firebaseState.user.uid);
                });
                if (matched.length && !firebaseState.profileId) {
                  firebaseState.profileId = matched[0].id;
                }
                var linkKey = matched.map(function (c) {
                  return c.id + ':' + (Array.isArray(c.projectIds) ? c.projectIds.join(',') : (c.projectId || ''));
                }).join('|');
                if (linkKey && linkKey !== firebaseState._clientLinkKey) {
                  var firstLink = !firebaseState._clientLinkKey;
                  firebaseState._clientLinkKey = linkKey;
                  // Directory links arrived/changed after the project
                  // listeners started: re-subscribe so doc listeners
                  // for newly linked projects are added.
                  if (!firstLink || !(firebaseState.assignedProjectIds || []).length) {
                    subscribeToProjects();
                  }
                }
              }
              refreshProjectSelector();
              renderAll();
              renderOwnerConsole();
            }
          } else if (firebaseState.userRole === 'owner') {
            profilesDirectoryLoaded = true;
            firebaseState.db.collection('profiles').doc('directory').set(profiles, { merge: true }).catch(function () {});
          }
        }, function (err) {
          console.warn('Profiles directory listener error:', err);
          if (firebaseState.userRole === 'owner') {
            showToast('Could not load client profiles: ' + (err && err.message ? err.message : 'permission denied'), 'info');
          }
        });
      }

      function loadUserRole(user) {
        if (!user) {
          firebaseState.assignedProjectId = '';
          firebaseState.assignedProjectIds = [];
          firebaseState.profileId = '';
          return Promise.resolve('client');
        }
        var emailLower = (user.email || '').toLowerCase();
        var isDesignatedOwner = OWNER_EMAILS.some(function (e) { return e.toLowerCase() === emailLower; });
        if (!firebaseState.db) return Promise.resolve(isDesignatedOwner ? 'owner' : 'client');
        var userRef = firebaseState.db.collection('users').doc(user.uid);
        if (isDesignatedOwner) {
          firebaseState.assignedProjectId = '';
          firebaseState.assignedProjectIds = [];
          firebaseState.profileId = '';
          userRef.set({
            email: user.email || '',
            displayName: user.displayName || 'Chris (Owner)',
            role: 'owner'
          }, { merge: true }).catch(function () {});
          return Promise.resolve('owner');
        }
        var dirPromise = (profiles.builders && profiles.builders.length)
          ? Promise.resolve(profiles)
          : firebaseState.db.collection('profiles').doc('directory').get().then(function (d) {
              if (d.exists && d.data()) {
                profiles = normaliseProfiles(d.data());
              }
              return profiles;
            }).catch(function () { return profiles; });

        return Promise.all([userRef.get(), dirPromise]).then(function (results) {
          var doc = results[0];
          // Directory match only identifies the profile id for queries;
          // role and project links come from /users/{uid}, which only an
          // owner can assign (security rules reject self-promotion).
          var matchedBuilder = (profiles.builders || []).find(function (b) {
            return (b.email && b.email.toLowerCase() === emailLower) || (b.authUid && b.authUid === user.uid);
          });
          var matchedClient = (profiles.clients || []).find(function (c) {
            return (c.email && c.email.toLowerCase() === emailLower) || (c.authUid && c.authUid === user.uid);
          });
          if (doc.exists && doc.data().role) {
            var docData = doc.data();
            firebaseState.assignedProjectId = docData.projectId || (matchedClient ? (matchedClient.projectId || '') : '');
            var unionIds = {};
            (Array.isArray(docData.projectIds) ? docData.projectIds : []).forEach(function (pid) {
              if (pid) unionIds[pid] = true;
            });
            if (matchedClient) {
              if (matchedClient.projectId) unionIds[matchedClient.projectId] = true;
              (Array.isArray(matchedClient.projectIds) ? matchedClient.projectIds : []).forEach(function (pid) {
                if (pid) unionIds[pid] = true;
              });
            }
            firebaseState.assignedProjectIds = Object.keys(unionIds);
            firebaseState.profileId = docData.profileId
              || (matchedBuilder ? matchedBuilder.id : '')
              || (docData.role === 'client' && matchedClient ? matchedClient.id : '');
            // A builder added to the directory by the owner may still
            // have a stale self-signup users doc saying role=client
            // (created before assignment, and rules rightly stop them
            // self-promoting it). Directory listing by the owner is
            // the authority: treat them as builder so uid/email
            // project queries run; firestore.rules grants membership
            // from the owner-written assignment arrays, not this doc.
            firebaseState.docRole = docData.role;
            if (docData.role === 'client' && matchedBuilder) return 'builder';
            return docData.role;
          }
          firebaseState.profileId = matchedBuilder ? matchedBuilder.id : (matchedClient ? matchedClient.id : '');
          firebaseState.assignedProjectId = matchedClient ? (matchedClient.projectId || '') : '';
          firebaseState.assignedProjectIds = matchedClient
            ? (Array.isArray(matchedClient.projectIds) ? matchedClient.projectIds.slice() : (matchedClient.projectId ? [matchedClient.projectId] : []))
            : [];
          var newRole = matchedBuilder ? 'builder' : 'client';
          firebaseState.docRole = newRole;
          return userRef.set({
            email: emailLower,
            displayName: user.displayName || '',
            role: newRole,
            profileId: firebaseState.profileId || '',
            createdAt: new Date().toISOString()
          }, { merge: true }).then(function () {
            // Was hard-coded 'client': a new builder was routed to the
            // client portal on first sign-in/refresh.
            return newRole;
          }).catch(function () { return newRole; });
        }).catch(function () {
          // Transient read failure must not demote/switch the user:
          // keep the role already resolved for this uid, else use the
          // directory match, else client.
          if (firebaseState.user && firebaseState.user.uid === user.uid && firebaseState.userRole) return firebaseState.userRole;
          var mb = (profiles.builders || []).some(function (b) {
            return (b.email && b.email.toLowerCase() === emailLower) || (b.authUid && b.authUid === user.uid);
          });
          return mb ? 'builder' : 'client';
        });
      }

      function initFirebaseIfConfigured() {
        var cfg = getActiveFirebaseConfig();
        if (!cfg || typeof window.firebase === 'undefined') {
          firebaseState.configured = false;
          firebaseState.connected = false;
          updateDbStatusUI('local', 'Offline');
          updateAuthUI();
          return;
        }

        try {
          var appName = AUTH_SLOT ? ('oti-tab-' + AUTH_SLOT) : '[DEFAULT]';
          var app = window.firebase.apps.find(function (a) { return a.name === appName; });
          if (!app) {
            app = AUTH_SLOT ? window.firebase.initializeApp(cfg, appName) : window.firebase.initializeApp(cfg);
          }
          firebaseState.app = app;
          firebaseState.auth = app.auth();
          firebaseState.db = app.firestore();
          firebaseState.storage = typeof app.storage === 'function' ? app.storage() : null;
          firebaseState.configured = true;

          // Only start listening once persistence is applied.
          // Previously the listener raced setPersistence and a
          // restored session was auto-signed-out — builders
          // reopening the app landed signed out / Sign In to Sync.
          // applyAuthPersistence() re-applies the stored choice:
          // kept slot / checked PWA = LOCAL, otherwise SESSION.
          var persistenceReady = applyAuthPersistence();

          persistenceReady.then(function () {
          firebaseState.auth.onAuthStateChanged(function (user) {
            var seq = ++firebaseState.authSeq;
            var prevUid = firebaseState.user ? firebaseState.user.uid : null;
            var nextUid = user ? user.uid : null;
            if (prevUid !== nextUid) {
              firebaseState.userRole = null;
              firebaseState.docRole = null;
              firebaseState.profileId = '';
              firebaseState.assignedProjectId = '';
              firebaseState.assignedProjectIds = [];
              firebaseState._clientLinkKey = null;
              firebaseState.projectBaselines = {};
            }
            clearDemoSession();
            firebaseState.authResolved = true;
            firebaseState.user = user;
            if (user) {
              loadUserRole(user).then(function (role) {
                // Ignore stale completions: a slow role read for a
                // previous account must never switch this session.
                if (seq !== firebaseState.authSeq || !firebaseState.user || firebaseState.user.uid !== user.uid) return;
                firebaseState.userRole = role;
                updateAuthUI();
                if (role === 'client' && (appState.role === 'builder' || appState.role === 'owner')) {
                  switchRole('client');
                }
                if (role === 'builder' && appState.role === 'owner') {
                  switchRole('builder');
                }
                if (typeof global.onOtiRoleGuard === 'function') {
                  global.onOtiRoleGuard(role);
                }
                subscribeToProjects();
                subscribeToProfiles();
                subscribeToNotifications();
                updateNotificationBtnUI();
                if (firebaseState.fcmToken && !firebaseState.fcmTokenSaved) {
                  saveFcmTokenToFirestore(firebaseState.fcmToken).then(function () { updateNotificationBtnUI(); });
                } else if (!firebaseState.fcmToken && notificationsEnabledOnDevice() && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                  // Token fetch may have raced ahead of sign-in on mobile
                  // (or failed before auth resolved): retry now we know
                  // whose account to link the device to.
                  ensurePushReady().then(function () { return fetchAndSaveFcmToken(false); });
                }
              });
            } else {
              firebaseState.userRole = null;
              updateAuthUI();
              if (typeof global.onOtiRoleGuard === 'function') {
                global.onOtiRoleGuard(null);
              }
              subscribeToProjects();
              subscribeToNotifications();
            }
          });
          });

          // Register the service worker in every tab. Token fetch/save
          // stays gated by notificationsEnabledOnDevice(), which is
          // default-OFF in an isolated tab, so merely opening a tab
          // never claims the shared device token for that account;
          // only an explicit Alerts tap (which sets the preference
          // on for that user) registers it.
          registerServiceWorkerAndFcm(cfg);
        } catch (err) {
          console.error('Firebase init error:', err);
          firebaseState.configured = false;
          firebaseState.connected = false;
          updateDbStatusUI('local', 'Offline');
          showToast('Firebase config error: ' + err.message, 'info');
        }
      }

      // =====================================================================
      // PWA & MOBILE PUSH NOTIFICATIONS (FCM + WEB NOTIFICATIONS)
      // =====================================================================
      function getActiveVapidKey() {
        // Built-in key only: a stale key saved by the old setup modal in
        // a browser must never silently break push on that device.
        return DEFAULT_VAPID_KEY || '';
      }

      // ---- Notification on/off preference (per user + this device) ----
      // Stored locally because push subscription is per browser/device.
      // Default is ON (existing behaviour: granted devices auto-register);
      // an explicit OFF stops auto-registration, permission prompts and
      // device notifications until the user taps Alerts to turn it back on.
      // In-app toasts while the portal is open are unaffected either way.
      function notifPrefKey() {
        var uid = firebaseState.user ? firebaseState.user.uid : 'anon';
        return 'oti_notif_pref_v1:' + uid;
      }
      function notificationsEnabledOnDevice() {
        try {
          var v = window.localStorage.getItem(notifPrefKey());
          if (v === null && firebaseState.user) {
            v = window.localStorage.getItem('oti_notif_pref_v1:anon');
          }
          // Isolated (per-tab) sign-in: every desktop tab is a slot
          // now, so defaulting ON here would let any tab claim the
          // shared device token for whichever account it holds.
          // Default OFF in a slot; an explicit Alerts tap stores
          // 'on' for that user and the toggle then works normally.
          // (Previously this returned false unconditionally in a
          // slot and the toggle silently did nothing on desktop.)
          if (AUTH_SLOT) return v === 'on';
          return v !== 'off';
        } catch (e) { return !AUTH_SLOT; }
      }
      function setNotificationsEnabledOnDevice(on) {
        try {
          window.localStorage.setItem(notifPrefKey(), on ? 'on' : 'off');
          if (firebaseState.user) window.localStorage.removeItem('oti_notif_pref_v1:anon');
        } catch (e) {}
      }
      function notificationSupport() {
        var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
        var isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
        if (isIos && !isStandalone) return 'ios-install';
        if (typeof Notification === 'undefined') return 'unsupported';
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return 'unsupported';
        return 'ok';
      }
      // Label/toggle direction come from the device preference +
      // browser permission, NOT from the in-memory FCM token. On mobile
      // the token fetch after a reload is slow and can fail (SW still
      // installing, getToken timeout), so requiring fcmTokenSaved here
      // left phones showing "Off" while permission was granted and a
      // subscription existed -- and tapping then re-ran enable instead
      // of turning alerts off, so the toggle appeared broken. Token
      // sync still runs in the background and enable still reports
      // registration failures by toast.
      function notificationStatus() {
        if (notificationSupport() !== 'ok') return 'unsupported';
        if (Notification.permission === 'denied') return 'blocked';
        if (!notificationsEnabledOnDevice()) return 'off';
        if (Notification.permission === 'granted') return 'on';
        // Permission not yet asked: busy only while that prompt /
        // first registration is genuinely in flight (never stuck).
        if (firebaseState.notifBusy && Date.now() - firebaseState.notifBusySince < 20000) return 'busy';
        return 'off';
      }
      function setNotifBusy(busy) {
        firebaseState.notifBusy = !!busy;
        firebaseState.notifBusySince = busy ? Date.now() : 0;
      }

      function updateNotificationBtnUI() {
        var status = notificationStatus();
        var labels = {
          on: 'Alerts On', off: 'Alerts Off', blocked: 'Alerts Blocked',
          unsupported: notificationSupport() === 'ios-install' ? 'Add to Home Screen' : 'Alerts Unsupported', busy: 'Alerts\u2026'
        };
        var titles = {
          on: 'Phone alerts are ON for this device \u2014 tap to turn off. In-app alerts still show while the portal is open.',
          off: 'Phone alerts are OFF for this device \u2014 tap to turn on. In-app alerts still show while the portal is open.',
          blocked: 'Notifications are blocked in browser/phone settings \u2014 allow them there, then tap Alerts. In-app alerts still show while the portal is open.',
          unsupported: 'Push notifications are not supported in this browser \u2014 on Android use Chrome; on iPhone add the portal to the Home Screen first. In-app alerts still show while the portal is open.',
          busy: 'Updating notification settings\u2026'
        };
        var mobileBtn = document.getElementById('btn-enable-notifications-mobile');
        if (mobileBtn) {
          mobileBtn.textContent = '\uD83D\uDD14 ' + labels[status].replace('Alerts ', '');
          mobileBtn.title = titles[status];
          mobileBtn.setAttribute('aria-pressed', status === 'on' ? 'true' : 'false');
          mobileBtn.setAttribute('aria-busy', firebaseState.notifBusy ? 'true' : 'false');
          // Never disable: a slow mobile teardown/registration used to
          // leave the only mobile tap target disabled and stuck.
          mobileBtn.disabled = false;
          mobileBtn.className = 'px-2.5 py-1.5 min-h-[36px] rounded-xl text-xs font-semibold border transition-colors whitespace-nowrap shrink-0 ' + (status === 'on'
            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
            : status === 'blocked' || status === 'unsupported'
              ? 'bg-red-500/15 text-red-300 border-red-500/40'
              : 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700');
        }
        var btn = document.getElementById('btn-enable-notifications');
        var label = document.getElementById('notif-btn-label');
        if (!btn || !label) return;
        label.textContent = labels[status];
        btn.title = titles[status];
        btn.setAttribute('aria-pressed', status === 'on' ? 'true' : 'false');
        btn.disabled = false;
        btn.setAttribute('aria-busy', firebaseState.notifBusy ? 'true' : 'false');
        var base = 'hidden lg:inline-flex px-3 py-2 rounded-xl text-xs font-semibold border transition-colors shrink-0 items-center gap-1.5 whitespace-nowrap ';
        btn.className = base + (status === 'on'
          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
          : status === 'blocked' || status === 'unsupported'
            ? 'bg-red-500/15 text-red-300 border-red-500/40'
            : 'bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-amber-400 border-slate-700');
      }

      function registerServiceWorkerAndFcm(cfg) {
        // No slot early-return: the Alerts toggle in an isolated tab
        // needs messaging/SW to register. Auto token fetch below is
        // gated by notificationsEnabledOnDevice() (default off in a
        // slot), so opening a tab alone claims nothing.
        if (firebaseState.pushInitPromise) return firebaseState.pushInitPromise;
        if (!('serviceWorker' in navigator)) {
          firebaseState.pushLastError = 'service workers not supported in this browser';
          return Promise.resolve(null);
        }
        // updateViaCache:'none' + explicit scope: phones were holding a
        // stale cached SW under /buildertest/ while desktop picked the
        // new one up, so background push silently used the old worker.
        firebaseState.pushInitPromise = navigator.serviceWorker.register('./firebase-messaging-sw.js', {
          scope: './',
          updateViaCache: 'none'
        }).then(function (reg) {
          firebaseState.swRegistration = reg;
          if (reg.update) reg.update().catch(function () {});
          var sw = reg.active || reg.waiting || reg.installing;
          if (sw && cfg) {
            try { sw.postMessage({ type: 'INIT_FIREBASE_CONFIG', config: cfg }); } catch (e) {}
          }
          // Wait for an active worker before getToken: on a first mobile
          // visit the worker is often still installing when Alerts is
          // tapped, and token fetch against it fails or never resolves.
          var ready = reg.active ? Promise.resolve(reg) : new Promise(function (resolve) {
            var worker = reg.installing || reg.waiting;
            if (!worker) { resolve(reg); return; }
            var done = false;
            var finish = function () { if (!done) { done = true; resolve(reg); } };
            worker.addEventListener('statechange', function () {
              if (worker.state === 'activated' || worker.state === 'redundant') finish();
            });
            setTimeout(finish, 8000);
          });
          return ready.then(function () { return reg; });
        }).then(function (reg) {
          if (typeof window.firebase === 'undefined' || !window.firebase.messaging) {
            firebaseState.pushLastError = 'messaging SDK not loaded on this page';
            return reg;
          }
          var supported = true;
          try {
            supported = !window.firebase.messaging.isSupported || window.firebase.messaging.isSupported();
          } catch (e) { supported = false; }
          return Promise.resolve(supported).then(function (ok) {
            if (!ok) {
              firebaseState.pushLastError = 'push messaging not supported in this browser';
              return reg;
            }
            if (!firebaseState.messaging) {
              firebaseState.messaging = (firebaseState.app && typeof firebaseState.app.messaging === 'function') ? firebaseState.app.messaging() : window.firebase.messaging();
              firebaseState.messaging.onMessage(function (payload) {
                var notif = payload.notification || {};
                var data = payload.data || {};
                var title = notif.title || data.title || 'Olive Tree Interiors Update';
                var body = notif.body || data.body || 'New update in your build portal.';
                var dlRole = firebaseState.userRole || appState.role || 'client';
                if (document.visibilityState === 'visible') {
                  showToast(title + ': ' + body, 'info', 8000, function () {
                    goToNotification(dlRole, data.type, data.projectId, data.quoteId);
                  });
                } else {
                  showLocalDeviceNotification(title, body,
                    data.url || notificationDeepLink(dlRole, data.type, data.projectId, data.quoteId));
                }
              });
            }
            if (notificationsEnabledOnDevice() && typeof Notification !== 'undefined' && Notification.permission === 'granted' && !firebaseState.fcmToken) {
              var savedFingerprint = null;
              try { savedFingerprint = window.localStorage.getItem(VAPID_FINGERPRINT_KEY); } catch (e) {}
              return fetchAndSaveFcmToken(savedFingerprint !== vapidFingerprint()).then(function () { return reg; });
            }
            return reg;
          });
        }).catch(function (err) {
          firebaseState.pushLastError = 'service worker registration failed: ' + ((err && (err.code || err.message)) || err);
          console.warn('Service worker registration skipped:', err);
          firebaseState.pushInitPromise = null;
          return null;
        });
        return firebaseState.pushInitPromise;
      }

      // Awaited by the Alerts tap so a slow mobile first load cannot
      // report "could not register" before messaging even exists.
      function ensurePushReady() {
        if (firebaseState.messaging && firebaseState.swRegistration) return Promise.resolve(firebaseState.swRegistration);
        return registerServiceWorkerAndFcm(getActiveFirebaseConfig()).then(function (reg) {
          if (!firebaseState.messaging && firebaseState.pushInitPromise) {
            firebaseState.pushInitPromise = null;
            return registerServiceWorkerAndFcm(getActiveFirebaseConfig());
          }
          return reg;
        });
      }

      var VAPID_FINGERPRINT_KEY = 'oti_vapid_fingerprint_v1';
      function vapidFingerprint() {
        var k = getActiveVapidKey();
        return k ? k.slice(0, 12) + ':' + k.slice(-12) : '';
      }
      function getDeviceId(token) {
        try {
          var deviceId = window.localStorage.getItem('oti_device_id_v1');
          if (!deviceId) {
            deviceId = 'dev-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
            window.localStorage.setItem('oti_device_id_v1', deviceId);
          }
          return deviceId;
        } catch (e) { return 'dev-' + String(token || '').slice(-16); }
      }
      function saveFcmTokenToFirestore(token) {
        if (!notificationsEnabledOnDevice()) return Promise.resolve({ saved: false, error: 'notifications turned off on this device' });
        if (!token) return Promise.resolve({ saved: false, error: 'no token' });
        if (!firebaseState.db) return Promise.resolve({ saved: false, error: 'database not connected' });
        if (!firebaseState.user) return Promise.resolve({ saved: false, error: 'not signed in' });
        // One token doc per DEVICE (stable localStorage id), overwritten
        // on re-register. Previously the doc id came from the token
        // itself, so every new token left the old one in Firestore and
        // the function kept sending to dead tokens.
        var deviceId = getDeviceId(token);
        var tokensCol = firebaseState.db.collection('users').doc(firebaseState.user.uid)
          .collection('fcmTokens');
        return tokensCol.doc(deviceId).set({
            token: token,
            deviceId: deviceId,
            role: firebaseState.userRole || appState.role || 'client',
            platform: navigator.userAgent.slice(0, 120),
            vapidFingerprint: vapidFingerprint(),
            updatedAt: new Date().toISOString()
          }, { merge: true }).then(function () {
            // Clean legacy token docs for this same browser (same UA, no
            // deviceId) so stale VAPID-era tokens stop being sent to.
            return tokensCol.get().then(function (snap) {
              var deletions = [];
              snap.forEach(function (d) {
                var td = d.data() || {};
                if (d.id !== deviceId && !td.deviceId &&
                    td.platform === navigator.userAgent.slice(0, 120)) {
                  deletions.push(d.ref.delete().catch(function () {}));
                }
              });
              return Promise.all(deletions);
            }).catch(function () {});
          }).then(function () {
            firebaseState.fcmTokenSaved = true;
            try { window.localStorage.setItem(VAPID_FINGERPRINT_KEY, vapidFingerprint()); } catch (e) {}
            updateNotificationBtnUI();
            return { saved: true, error: '' };
          }).catch(function (err) {
            firebaseState.fcmTokenSaved = false;
            firebaseState.pushLastError = 'token save failed: ' + ((err && (err.code || err.message)) || err);
            console.warn('Failed to store FCM token:', err);
            updateNotificationBtnUI();
            return { saved: false, error: firebaseState.pushLastError };
          });
      }

      // Resolves { ok, token, saved, error } — callers must not claim
      // "enabled & linked" unless saved is true (the old code returned
      // the token even when the Firestore write had failed).
      function fetchAndSaveFcmToken(forceReregister) {
        if (!notificationsEnabledOnDevice()) return Promise.resolve({ ok: false, token: null, saved: false, error: 'notifications turned off on this device' });
        return ensurePushReady().then(function () {
          if (!firebaseState.messaging) {
            return { ok: false, token: null, saved: false, error: firebaseState.pushLastError || 'messaging not ready' };
          }
          if (!firebaseState.swRegistration) {
            return { ok: false, token: null, saved: false, error: 'no service worker registration' };
          }
          var vapidKey = getActiveVapidKey();
          if (!vapidKey) return { ok: false, token: null, saved: false, error: 'no VAPID key configured' };
          var prep = Promise.resolve();
          if (forceReregister) {
            prep = Promise.resolve()
              .then(function () {
                return firebaseState.messaging.deleteToken
                  ? firebaseState.messaging.deleteToken().catch(function () {})
                  : null;
              })
              .then(function () {
                var reg = firebaseState.swRegistration;
                if (reg && reg.pushManager && reg.pushManager.getSubscription) {
                  return reg.pushManager.getSubscription().then(function (sub) {
                    return sub ? sub.unsubscribe().catch(function () {}) : null;
                  }).catch(function () {});
                }
                return null;
              });
            firebaseState.fcmToken = null;
            firebaseState.fcmTokenSaved = false;
          }
          return prep.then(function () {
            return Promise.race([
              firebaseState.messaging.getToken({
                vapidKey: vapidKey,
                serviceWorkerRegistration: firebaseState.swRegistration
              }),
              new Promise(function (resolve, reject) {
                setTimeout(function () { reject(new Error('getToken timed out after 15s')); }, 15000);
              })
            ]);
          }).then(function (token) {
            if (!token) {
              return { ok: false, token: null, saved: false, error: 'push service returned no token (permission or subscription missing)' };
            }
            firebaseState.fcmToken = token;
            updateNotificationBtnUI();
            return saveFcmTokenToFirestore(token).then(function (res) {
              return { ok: true, token: token, saved: res.saved, error: res.error };
            });
          }).catch(function (err) {
            var msg = 'getToken failed: ' + ((err && (err.code || err.message)) || err);
            console.warn('FCM getToken error:', err);
            firebaseState.pushLastError = msg;
            if (!forceReregister) return fetchAndSaveFcmToken(true);
            return { ok: false, token: null, saved: false, error: msg };
          });
        });
      }

      function showLocalDeviceNotification(title, body, url) {
        if (!notificationsEnabledOnDevice() || typeof Notification === 'undefined' || Notification.permission !== 'granted') {
          return Promise.resolve(false);
        }
        // Android Chrome throws on the Notification constructor; the
        // service-worker registration is the only reliable route there.
        var reg = firebaseState.swRegistration;
        if (reg && reg.showNotification) {
          return reg.showNotification(title, {
            body: body,
            icon: './icon-192.png',
            badge: './icon-192.png',
            tag: 'whb-portal-alert',
            renotify: true,
            data: { url: withAuthSlot(url || './client.html') }
          }).then(function () { return true; }).catch(function (err) {
            firebaseState.pushLastError = 'showNotification failed: ' + ((err && (err.code || err.message)) || err);
            return false;
          });
        }
        try {
          new Notification(title, { body: body, icon: './icon-192.png' });
          return Promise.resolve(true);
        } catch (err) {
          firebaseState.pushLastError = 'Notification constructor failed: ' + ((err && err.message) || err);
          return Promise.resolve(false);
        }
      }

      function disablePhoneNotifications() {
        var seq = ++firebaseState.notifToggleSeq;
        // Persist OFF first so no auto-registration path can race us and
        // re-save a token while teardown is in flight.
        setNotificationsEnabledOnDevice(false);
        setNotifBusy(true);
        updateNotificationBtnUI();
        var token = firebaseState.fcmToken;
        var jobs = [];
        if (firebaseState.db && firebaseState.user) {
          var tokensCol = firebaseState.db.collection('users').doc(firebaseState.user.uid)
            .collection('fcmTokens');
          jobs.push(tokensCol.doc(getDeviceId(token)).delete().catch(function () {}));
          // Also remove legacy docs for this browser (same UA, no deviceId).
          jobs.push(tokensCol.get().then(function (snap) {
            var deletions = [];
            snap.forEach(function (d) {
              var td = d.data() || {};
              if (!td.deviceId && td.platform === navigator.userAgent.slice(0, 120)) {
                deletions.push(d.ref.delete().catch(function () {}));
              }
            });
            return Promise.all(deletions);
          }).catch(function () {}));
        }
        return ensurePushReady().catch(function () { return null; }).then(function () {
          var teardown = [];
          if (firebaseState.messaging && firebaseState.messaging.deleteToken) {
            teardown.push(firebaseState.messaging.deleteToken().catch(function () {}));
          }
          var reg = firebaseState.swRegistration;
          if (reg && reg.pushManager && reg.pushManager.getSubscription) {
            teardown.push(reg.pushManager.getSubscription().then(function (sub) {
              return sub ? sub.unsubscribe().catch(function () {}) : null;
            }).catch(function () {}));
          }
          return Promise.all(teardown);
        }).then(function () { return Promise.all(jobs); }).then(function () {
          if (seq !== firebaseState.notifToggleSeq) return;
          firebaseState.fcmToken = null;
          firebaseState.fcmTokenSaved = false;
          setNotifBusy(false);
          updateNotificationBtnUI();
          showToast('Phone alerts are OFF for this device. In-app alerts will still show while the portal is open. Tap Alerts Off to turn them back on.', 'success', 8000);
        }).catch(function (err) {
          if (seq !== firebaseState.notifToggleSeq) return;
          firebaseState.fcmToken = null;
          firebaseState.fcmTokenSaved = false;
          setNotifBusy(false);
          updateNotificationBtnUI();
          showToast('Phone alerts turned off on this device (cleanup warning: ' + ((err && (err.code || err.message)) || err) + ').', 'info', 8000);
        });
      }

      function togglePhoneNotifications() {
        // Works in isolated tabs too: enabling is an explicit tap by
        // the account signed into this tab, so registering the
        // device token to that account is what was asked for.
        var status = notificationStatus();
        if (status === 'busy') status = 'off';
        if (status === 'on') { disablePhoneNotifications(); return; }
        if (status === 'blocked') {
          showToast('Notifications are blocked for this site in your browser/phone settings. Allow them there, then tap Alerts Blocked again. In-app alerts still show while the portal is open.', 'info', 10000);
          return;
        }
        if (status === 'unsupported') {
          showToast(notificationSupport() === 'ios-install'
            ? 'On iPhone: tap Share \u2192 "Add to Home Screen" first, then open the app to enable phone alerts.'
            : 'Push notifications are not supported in this browser. On Android use Chrome; on iPhone add the portal to the Home Screen first. In-app alerts still show while the portal is open.', 'info', 10000);
          return;
        }
        enablePhoneNotifications();
      }

      function enablePhoneNotifications() {
        var seq = ++firebaseState.notifToggleSeq;
        setNotificationsEnabledOnDevice(true);
        setNotifBusy(true);
        updateNotificationBtnUI();
        showToast('Turning phone alerts on\u2026', 'info', 8000);
        Notification.requestPermission().then(function (permission) {
          if (seq !== firebaseState.notifToggleSeq) return;
          if (permission !== 'granted') {
            setNotifBusy(false);
            updateNotificationBtnUI();
            showToast('Permission = ' + permission + '. Enable notifications for this site in browser/phone settings, then tap Alerts again.', 'info', 10000);
            return;
          }
          return fetchAndSaveFcmToken(false).then(function (res) {
            if (seq !== firebaseState.notifToggleSeq) return;
            setNotifBusy(false);
            if (res.ok && res.saved) {
              showToast('Phone alerts are ON for this device. A test notification should appear now.', 'success', 10000);
              showLocalDeviceNotification('Olive Tree Interiors Portal', 'Notifications are now active on this device.').then(function (shown) {
                if (!shown) showToast('Push token saved, but the test notification could not display: ' + firebaseState.pushLastError, 'info', 10000);
              });
            } else if (res.ok && !res.saved) {
              showToast('Push token obtained but NOT saved: ' + res.error + '. Sign in on this device, then tap Alerts again.', 'info', 12000);
            } else {
              showToast('Push registration failed: ' + res.error, 'info', 12000);
            }
            updateNotificationBtnUI();
          });
        }).catch(function (err) {
          if (seq !== firebaseState.notifToggleSeq) return;
          setNotifBusy(false);
          updateNotificationBtnUI();
          showToast('Could not turn phone alerts on: ' + ((err && (err.code || err.message)) || err), 'info', 10000);
        });
      }

      // Bind the Alerts buttons directly as well as via the delegated
      // [data-action] handler: on mobile the delegated click was the
      // only path, so anything swallowing/reordering that click left
      // the button dead. stopPropagation prevents a double toggle.
      function bindNotificationButtons() {
        ['btn-enable-notifications-mobile', 'btn-enable-notifications'].forEach(function (id) {
          var el = document.getElementById(id);
          if (!el || el.dataset.notifBound === '1') return;
          el.dataset.notifBound = '1';
          el.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            togglePhoneNotifications();
          });
        });
      }
      var notifResumeHooksBound = false;
      function bindNotificationResumeHooks() {
        if (notifResumeHooksBound) return;
        notifResumeHooksBound = true;
        // PWA resume / return from phone settings: permission and
        // subscription may have changed while backgrounded, and the
        // SW may have an update waiting. Refresh label + check SW.
        var refresh = function () {
          updateNotificationBtnUI();
          if (firebaseState.swRegistration && firebaseState.swRegistration.update) {
            firebaseState.swRegistration.update().catch(function () {});
          }
          var nowMs = Date.now();
          if (notificationsEnabledOnDevice() && typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' && firebaseState.user &&
              nowMs - (firebaseState.fcmLastResumeSync || 0) > 5 * 60 * 1000) {
            firebaseState.fcmLastResumeSync = nowMs;
            fetchAndSaveFcmToken(false).then(function () { updateNotificationBtnUI(); });
          }
        };
        window.addEventListener('pageshow', refresh);
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible') refresh();
        });
        try {
          if (navigator.permissions && navigator.permissions.query) {
            navigator.permissions.query({ name: 'notifications' }).then(function (st) {
              st.onchange = refresh;
            }).catch(function () {});
          }
        } catch (e) {}
      }


      // ---- Notification deep links -------------------------------------
      // Every notification carries type+projectId/quoteId; clicking it
      // (push, device notification or in-app toast) must land on the
      // relevant tab/thread, not just the portal home page.
      var DEEP_LINK_VIEWS = {
        chat: 'chat', 'quote-chat': 'quote-chat', document: 'documents',
        photo: 'photos', payment: 'payments', invoice: 'payments',
        variation: 'variations', quote: 'quotes', diary: 'photos',
        progress: 'photos', team: 'chat', update: 'photos', enquiry: 'quotes'
      };
      function deepLinkView(type, quoteId) {
        if (quoteId && type !== 'quote' && type !== 'enquiry') return 'quote-chat';
        return DEEP_LINK_VIEWS[type] || 'photos';
      }
      function notificationDeepLink(role, type, projectId, quoteId) {
        var page = role === 'owner' ? 'owner.html' : (role === 'builder' ? 'builder.html' : 'client.html');
        var q = ['open=' + encodeURIComponent(deepLinkView(type, quoteId))];
        if (projectId) q.push('project=' + encodeURIComponent(projectId));
        if (quoteId) q.push('quote=' + encodeURIComponent(quoteId));
        q.push('type=' + encodeURIComponent(type || 'update'));
        return withAuthSlot(page + '?' + q.join('&'));
      }
      var pendingDeepLink = null;
      var deepLinkTimer = null;
      function parseDeepLink(search) {
        try {
          var p = new URLSearchParams(search || window.location.search);
          if (!p.get('open') && !p.get('project') && !p.get('quote')) return null;
          return { open: p.get('open') || '', project: p.get('project') || '',
                   quote: p.get('quote') || '', type: p.get('type') || '' };
        } catch (e) { return null; }
      }
      // Portals register window.onOtiDeepLink(dl) -> true when handled
      // (data loaded, tab/thread opened). Retry until handled so a cold
      // start / sign-in / slow Firestore load still lands correctly.
      // Seen-marking stays with the portal open functions, which only
      // mark when the thread/tab is actually visible.
      function applyDeepLink(dl) {
        if (!dl) return;
        pendingDeepLink = dl;
        var tries = 0;
        if (deepLinkTimer) clearInterval(deepLinkTimer);
        var attempt = function () {
          tries += 1;
          var done = false;
          try { done = typeof window.onOtiDeepLink === 'function' && window.onOtiDeepLink(pendingDeepLink); } catch (e) {}
          if (done || tries > 60) {
            clearInterval(deepLinkTimer); deepLinkTimer = null;
            if (done) {
              pendingDeepLink = null;
              try { history.replaceState(null, '', withAuthSlot(window.location.pathname)); } catch (e) {}
            }
          }
        };
        attempt();
        if (pendingDeepLink) deepLinkTimer = setInterval(attempt, 500);
      }
      function goToNotification(role, type, projectId, quoteId) {
        var url = notificationDeepLink(role, type, projectId, quoteId);
        var page = url.split('?')[0];
        if (window.location.pathname.endsWith('/' + page) || window.location.pathname.endsWith(page)) {
          applyDeepLink(parseDeepLink('?' + url.split('?')[1]));
        } else {
          window.location.href = url;
        }
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('pageshow', function () {
          var dl = parseDeepLink();
          if (dl) applyDeepLink(dl);
          else if (pendingDeepLink) applyDeepLink(pendingDeepLink);
        });
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible' && pendingDeepLink) applyDeepLink(pendingDeepLink);
        });
        if (navigator.serviceWorker) {
          navigator.serviceWorker.addEventListener('message', function (e) {
            if (e.data && e.data.type === 'OTI_DEEP_LINK' && e.data.url) {
              var u = new URL(e.data.url, window.location.href);
              if (u.pathname === window.location.pathname) applyDeepLink(parseDeepLink(u.search));
              else window.location.href = e.data.url;
            }
          });
        }
      }

      // ---- Financial messages: Chris + client only -------------------
      // Builders must never see price/payment/invoice messages in chat,
      // unread counts or notifications. Messages live embedded in the
      // project document, so Firestore rules cannot redact individual
      // messages from an assigned builder's project read; this filter
      // is the enforcement layer in every builder-facing surface, and
      // queueNotification retargets financial alerts away from
      // builders so push/email never reach them either.
      var FINANCIAL_TYPES = { invoice: true, payment: true, variation: true, quote: true, financial: true, price: true };
      var FINANCIAL_TEXT_RE = /(£\s?\d|\binvoice\b|\binv-[a-z0-9]|\bbacs\b|\bpayment\b|\bpaid\b|\bpay\b|\bprice\b|\bcost\b|\bquote\b|\bcontract sum\b|\bvat\b|\bbalance\b|\bdeposit\b|\bdigital sign-off\b|\bsign-off receipt\b|\bvariation\b|\bvar-\d|\bamount due\b|\bdue now\b|\bbank transfer\b|\bsort code\b|\baccount number\b)/i;
      function isFinancialText(text) {
        return FINANCIAL_TEXT_RE.test(String(text || ''));
      }
      function isFinancialMessage(m) {
        if (!m) return false;
        if (m.financial === true || m.kind === 'financial' || m.visibility === 'owner-client') return true;
        var meta = [m.type, m.kind, m.category, m.topic].join(' ').toLowerCase();
        if (/\b(invoice|payment|variation|quote|financial|price)\b/.test(meta)) return true;
        if (typeof m.id === 'string' && /^m-inv-/.test(m.id)) return true;
        return isFinancialText(m.text) || isFinancialText(m.attachmentName) || isFinancialText(m.title);
      }
      function isFinancialNotification(n) {
        if (!n) return false;
        if (FINANCIAL_TYPES[String(n.type || '').toLowerCase()]) return true;
        return isFinancialText(n.title) || isFinancialText(n.body);
      }
      function visibleMessagesForRole(messages, role) {
        var list = Array.isArray(messages) ? messages : [];
        if (role !== 'builder') return list;
        return list.filter(function (m) { return !isFinancialMessage(m); });
      }

      function queueNotification(type, targetRole, title, body, projectOverride, opts) {
        // Financial alerts are Chris + client only: never queue one
        // for builders (push/email target by targetRole), send it to
        // the owner instead so Chris still gets it.
        if (targetRole === 'builder' &&
            (FINANCIAL_TYPES[String(type || '').toLowerCase()] || isFinancialText(title) || isFinancialText(body))) {
          targetRole = 'owner';
        }
        if (!firebaseState.db || !firebaseState.configured) return Promise.resolve(false);
        var proj = projectOverride || getCurrentProject();
        var quoteId = (opts && opts.quoteId) || '';
        if (!proj && !quoteId) return Promise.resolve(false);
        // Firestore rules cap title at 300 chars and body at 2000; a long
        // chat message used to make the whole notification write fail
        // silently, so nobody was alerted.
        var safeTitle = String(title || 'Olive Tree Interiors Update').slice(0, 300);
        var safeBody = String(body || '').slice(0, 2000);
        // A client update targeted at the builder/owner must also
        // badge/toast the OTHER clients assigned to the same project
        // or quote. Queue a second client-targeted copy; the sender
        // is excluded by createdByUid in every client surface, the
        // owner card dedupes the pair, and push/email suppress the
        // owner copy of this second notification (see functions).
        var coClientCopy = firebaseState.userRole === 'client'
          && (targetRole === 'builder' || targetRole === 'owner')
          && ((proj && (assignedClientEmails(proj).length > 1
                || assignedClientIds(proj, false).length > 1))
              || (opts && opts.coClientNotify));
        function writeNotification(role) {
          return firebaseState.db.collection('notifications').add({
            projectId: proj ? proj.id : '',
            quoteId: quoteId,
            projectName: quoteId ? String((opts && opts.quoteName) || '') : [proj.address, proj.postcode].filter(Boolean).join(', '),
            type: type,
            targetRole: role,
            title: safeTitle,
            body: safeBody,
            createdAtMs: Date.now(),
            createdByUid: firebaseState.user ? firebaseState.user.uid : 'anonymous',
            sent: false
          });
        }
        var writes = [writeNotification(targetRole)];
        if (coClientCopy) writes.push(writeNotification('client'));
        return Promise.all(writes).then(function () { return true; }).catch(function (err) {
          console.warn('Notification queue error:', err);
          showToast('Could not send notification alert (' + (err && err.code ? err.code : 'error') + '). The update itself was saved.', 'info');
          return false;
        });
      }


      // ---- Project/quote card notifications --------------------------
      // Owner and client project/quote cards carry a red badge with the number
      // of unread notifications for that project/quote. The owner
      // listener already receives every notification; here we keep
      // them (deduped, excluding Chris's own actions) plus a per-user
      // processed/unread set in localStorage so badges survive refresh
      // and only clear when Chris views them. First run only counts
      // the last 24 hours, so historic notifications don't badge.
      var ownerCardNotificationItems = [];
      var ownerCardNotifState = null;
      var ownerCardNotifUid = '';
      function ownerCardNotifStorageKey() {
        var uid = (firebaseState.user && (firebaseState.user.uid || firebaseState.user.email)) || 'anon';
        return 'oti_owner_card_notifications_v1:' + uid;
      }
      function loadOwnerCardNotifState() {
        var key = ownerCardNotifStorageKey();
        if (ownerCardNotifState && ownerCardNotifUid === key) return ownerCardNotifState;
        ownerCardNotifUid = key;
        var parsed = null;
        try { parsed = JSON.parse(window.localStorage.getItem(key) || 'null'); } catch (e) {}
        if (!parsed || !Array.isArray(parsed.processed) || !Array.isArray(parsed.unread)) {
          parsed = { processed: [], unread: [], baselineMs: Date.now() - 24 * 60 * 60 * 1000 };
        }
        ownerCardNotifState = parsed;
        return parsed;
      }
      function persistOwnerCardNotifState() {
        if (!ownerCardNotifState) return;
        // Cap stored ids so localStorage cannot grow without bound.
        ownerCardNotifState.processed = ownerCardNotifState.processed.slice(-500);
        ownerCardNotifState.unread = ownerCardNotifState.unread.slice(-500);
        try { window.localStorage.setItem(ownerCardNotifUid, JSON.stringify(ownerCardNotifState)); } catch (e) {}
      }
      function notifyOwnerCardNotificationsChanged() {
        try {
          if (typeof window.onOtiCardNotifications === 'function') window.onOtiCardNotifications();
          if (typeof window.onOtiOwnerNotifications === 'function') window.onOtiOwnerNotifications();
        } catch (e) {}
      }
      function recordOwnerCardNotifications(snapshot) {
        var cardRole = firebaseState.userRole || appState.role;
        if (cardRole !== 'owner' && cardRole !== 'client') return;
        var state = loadOwnerCardNotifState();
        var processed = {};
        state.processed.forEach(function (id) { processed[String(id)] = true; });
        var unread = {};
        state.unread.forEach(function (id) { unread[String(id)] = true; });
        var byKey = {};
        var items = [];
        snapshot.forEach(function (doc) {
          var n = doc.data() || {};
          if (!n.projectId && !n.quoteId) return;
          if (firebaseState.user && n.createdByUid === firebaseState.user.uid) return;
          if (cardRole === 'owner' && /Chris \(Owner\)/.test(String(n.title || ''))) return;
          var createdMs = Number(n.createdAtMs) || 0;
          // Builder photo/diary updates queue the same event for the
          // client and for Chris; count it once on the card.
          var dedupeKey = [n.createdByUid || '', n.type || '', n.projectId || '', n.quoteId || '',
            String(n.body || ''), Math.floor(createdMs / 15000)].join('|');
          var existing = byKey[dedupeKey];
          if (existing) {
            existing.ids.push(doc.id);
            if (n.targetRole === 'owner' && existing.targetRole !== 'owner') {
              existing.title = n.title; existing.targetRole = n.targetRole;
            }
            return;
          }
          var item = {
            id: doc.id, ids: [doc.id], type: n.type || 'update',
            projectId: n.projectId || '', quoteId: n.quoteId || '',
            projectName: n.projectName || '', targetRole: n.targetRole || '',
            title: n.title || '', body: n.body || '', createdAtMs: createdMs
          };
          byKey[dedupeKey] = item;
          items.push(item);
        });
        items.sort(function (a, b) { return b.createdAtMs - a.createdAtMs; });
        items = items.slice(0, 200);
        var presentIds = {};
        items.forEach(function (item) {
          item.ids.forEach(function (id) {
            presentIds[id] = true;
            if (!processed[id]) {
              processed[id] = true;
              if (item.createdAtMs >= (state.baselineMs || 0)) unread[id] = true;
            }
          });
        });
        var nextProcessed = Object.keys(processed);
        var nextUnread = Object.keys(unread).filter(function (id) { return presentIds[id]; });
        var changed = nextUnread.slice().sort().join(',') !== state.unread.slice().sort().join(',');
        state.processed = nextProcessed;
        state.unread = nextUnread;
        persistOwnerCardNotifState();
        ownerCardNotificationItems = items;
        if (changed) notifyOwnerCardNotificationsChanged();
      }
      function getOwnerCardNotifications(projectId, quoteId) {
        var state = loadOwnerCardNotifState();
        var unread = {};
        state.unread.forEach(function (id) { unread[String(id)] = true; });
        return ownerCardNotificationItems.filter(function (item) {
          var isUnread = item.ids.some(function (id) { return unread[id]; });
          if (!isUnread) return false;
          return quoteId ? item.quoteId === quoteId
            : (item.projectId === projectId && !item.quoteId);
        });
      }
      var cardNotifBulkSuppressUntil = 0;
      function markOwnerCardNotificationsSeen(ids) {
        if (!ids || !ids.length) return;
        // A single clicked notification must decrement the badge by
        // exactly one: stop the section-view handlers triggered by
        // navigating to it from clearing further notifications.
        cardNotifBulkSuppressUntil = Date.now() + 3000;
        var state = loadOwnerCardNotifState();
        var remove = {};
        ids.forEach(function (id) { remove[String(id)] = true; });
        var before = state.unread.length;
        state.unread = state.unread.filter(function (id) { return !remove[String(id)]; });
        if (state.unread.length !== before) {
          persistOwnerCardNotifState();
          notifyOwnerCardNotificationsChanged();
        }
      }
      function markOwnerCardNotificationsSeenFor(projectId, quoteId, types) {
        // Viewing a section clears notifications one by one, never
        // the whole badge at once: only the most recent matching
        // notification is marked seen per view.
        if (Date.now() < cardNotifBulkSuppressUntil) return;
        var items = getOwnerCardNotifications(projectId, quoteId);
        for (var i = 0; i < items.length; i++) {
          if (!types || types.indexOf(items[i].type) !== -1) {
            markOwnerCardNotificationsSeen(items[i].ids);
            return;
          }
        }
      }

      function subscribeToNotifications() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeNotifications) {
          firebaseState.unsubscribeNotifications();
          firebaseState.unsubscribeNotifications = null;
        }
        var notifyRole = firebaseState.userRole;
        if (!firebaseState.user || (notifyRole !== 'client' && notifyRole !== 'builder' && notifyRole !== 'owner')) return;
        // Owner sees every notification (rules allow owner list): most
        // activity targets client/builder, so an owner-only query meant
        // the owner got no in-app alerts for client/builder activity.
        var notifQuery = notifyRole === 'owner'
          ? firebaseState.db.collection('notifications')
          : firebaseState.db.collection('notifications').where('targetRole', '==', notifyRole);
        // Baseline = the first snapshot after subscribing. The old
        // gate (createdAtMs > sessionStartedAt, comparing the
        // sender's clock to this tab's load time) silently dropped
        // genuinely new alerts whenever the sender's clock ran
        // behind, and any alert created while this tab was still
        // signing in. Doc-changes after the baseline are new by
        // definition, whatever their timestamp says.
        var notifBaselineDone = false;
        function handleNotificationAlert(n, attempt) {
              if (!n) return;
              // Don't notify the same user/tab that triggered the event
              if (firebaseState.user && n.createdByUid === firebaseState.user.uid) return;
              var currentRole = firebaseState.userRole || appState.role;
              if (currentRole !== 'owner' && n.targetRole && n.targetRole !== currentRole) return;
              // Builders never see price/payment/invoice alerts, even
              // ones queued for builders before this filter existed.
              if (currentRole === 'builder' && isFinancialNotification(n)) return;
              // Project alerts only for a project this user can see
              // (local cache is populated only by their own scoped
              // queries): previously every client was toasted about
              // every other client's project chat.
              if (n.projectId && currentRole !== 'owner') {
                var knownProjects = (typeof projects !== 'undefined' && projects) ? projects : {};
                if (!knownProjects[n.projectId] || getVisibleProjectKeys().indexOf(n.projectId) === -1) {
                  // The project snapshot may not have landed yet
                  // (notification beat it here): retry briefly
                  // instead of dropping the alert for good. A
                  // project that never becomes visible stays
                  // suppressed, so other clients' chat never toasts.
                  if (attempt < 3) {
                    window.setTimeout(function () { handleNotificationAlert(n, attempt + 1); }, 2000 * (attempt + 1));
                  }
                  return;
                }
              }
              // Quote chat alerts only for a quote assigned to this
              // client (present in their local quotes cache, which is
              // only populated by their own-quote queries).
              if (n.quoteId && currentRole !== 'owner') {
                var ownQuotes = {};
                try { ownQuotes = JSON.parse(scopedCacheGet('oti_quotes_v1') || '{}') || {}; } catch (e) {}
                if (!ownQuotes[n.quoteId]) return;
              }
              showToast(n.title + ': ' + n.body, 'info', 8000, function () {
                goToNotification(currentRole, n.type, n.projectId, n.quoteId);
              });
              showLocalDeviceNotification(n.title, n.body,
                notificationDeepLink(currentRole, n.type, n.projectId, n.quoteId));
        }
        firebaseState.unsubscribeNotifications = notifQuery
          .onSnapshot(function (snapshot) {
            // Card-badge recording must never block the alerts
            // themselves: it re-renders tiles, and a render error
            // here used to kill the toast/device alert loop below.
            try {
              if (notifyRole === 'owner' || notifyRole === 'client') recordOwnerCardNotifications(snapshot);
            } catch (e) { console.warn('Card notification recording error:', e); }
            var isBaseline = !notifBaselineDone;
            notifBaselineDone = true;
            if (isBaseline) return;
            snapshot.docChanges().forEach(function (change) {
              if (change.type !== 'added') return;
              handleNotificationAlert(change.doc.data(), 0);
            });
          }, function (err) {
            console.warn('Notifications listener error:', err);
          });
      }

      function dataUrlToBlob(dataUrl) {
        var parts = dataUrl.split(',');
        var mimeMatch = parts[0].match(/:(.*?);/);
        var mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        var bstr = atob(parts[1]);
        var n = bstr.length;
        var u8arr = new Uint8Array(n);
        for (var i = 0; i < n; i++) {
          u8arr[i] = bstr.charCodeAt(i);
        }
        return new Blob([u8arr], { type: mime });
      }

      function uploadFileToFirebase(fileOrDataUrl, folder, filename, projectId, onProgress) {
        var isDataUrl = typeof fileOrDataUrl === 'string' && fileOrDataUrl.indexOf('data:') === 0;
        if (!firebaseState.storage || !firebaseState.configured || !firebaseState.user) {
          return Promise.resolve({
            url: isDataUrl ? fileOrDataUrl : '',
            storagePath: '',
            storedInStorage: false
          });
        }
        var pid = projectId || appState.projectId || 'general';
        var safeName = String(filename || ('file_' + Date.now())).replace(/[^a-zA-Z0-9._-]/g, '_');
        var refPath = 'projects/' + pid + '/' + (folder || 'uploads') + '/' + Date.now() + '_' + safeName;
        var blob = isDataUrl ? dataUrlToBlob(fileOrDataUrl) : fileOrDataUrl;
        var ref = firebaseState.storage.ref().child(refPath);
        var metadata = blob && blob.type ? { contentType: blob.type } : undefined;
        var uploadTask = ref.put(blob, metadata);
        if (typeof onProgress === 'function' && uploadTask && typeof uploadTask.on === 'function') {
          uploadTask.on('state_changed', function (snapshot) {
            var pct = snapshot && snapshot.totalBytes
              ? Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100) : 0;
            try { onProgress(pct); } catch (e) {}
          }, function () {}, function () {});
        }
        return uploadTask.then(function (snapshot) {
          return snapshot.ref.getDownloadURL().then(function (downloadUrl) {
            return {
              url: downloadUrl,
              storagePath: refPath,
              storedInStorage: true
            };
          });
        }).catch(function (err) {
          console.warn('Firebase Storage upload error:', err);
          return {
            url: isDataUrl ? fileOrDataUrl : '',
            storagePath: '',
            storedInStorage: false,
            error: err && err.message ? err.message : 'Storage upload failed',
            errorCode: err && err.code ? err.code : ''
          };
        });
      }


      var CHAT_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];
      var CHAT_MAX_PDF_BYTES = 15 * 1024 * 1024;
      var CHAT_MAX_IMAGE_BYTES = 25 * 1024 * 1024;

      function validateChatAttachment(file) {
        if (!file) return { ok: false, error: 'No file selected.' };
        var name = String(file.name || '');
        var type = String(file.type || '').toLowerCase();
        var isPdf = type === 'application/pdf' || (/\.pdf$/i.test(name) && (type === '' || type === 'application/octet-stream'));
        if (isPdf) {
          if (file.size > CHAT_MAX_PDF_BYTES) return { ok: false, error: 'That PDF is too large — please keep PDFs under 15 MB.' };
          return { ok: true, kind: 'pdf' };
        }
        if (CHAT_IMAGE_TYPES.indexOf(type) !== -1) {
          if (file.size > CHAT_MAX_IMAGE_BYTES) return { ok: false, error: 'That photo is too large — please keep photos under 25 MB.' };
          return { ok: true, kind: 'image' };
        }
        return { ok: false, error: 'Only photos (JPG, PNG, WebP, GIF) and PDF files can be attached to chat.' };
      }

      function formatChatFileSize(bytes) {
        var n = Number(bytes) || 0;
        if (!n) return '';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
        return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
      }

      function chatAttachmentHtml(m) {
        if (!m) return '';
        var isPdf = m.attachmentType === 'pdf' || (m.attachmentUrl && /\.pdf(\?|$)/i.test(m.attachmentUrl));
        if (isPdf && m.attachmentUrl) {
          var size = formatChatFileSize(m.attachmentSize);
          return '<a href="' + escapeHtml(m.attachmentUrl) + '" target="_blank" rel="noopener noreferrer" ' +
            'class="mt-2 flex items-center gap-2.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2.5 text-left no-underline hover:bg-white/20 transition-colors">' +
            '<span class="shrink-0 rounded-md bg-red-600 text-white text-[10px] font-extrabold px-1.5 py-1 leading-none">PDF</span>' +
            '<span class="min-w-0"><span class="block truncate text-xs font-semibold">' + escapeHtml(m.attachmentName || 'Document.pdf') + '</span>' +
            '<span class="block text-[11px] opacity-75">Tap to view / download' + (size ? ' • ' + size : '') + '</span></span></a>';
        }
        if (m.imageUrl) {
          return '<img src="' + escapeHtml(m.imageUrl) + '" alt="Attachment" class="site-photo-img mt-2 rounded-xl max-h-40 w-full object-cover border border-white/20" />';
        }
        return '';
      }

      // Approximate decoded byte size of a base64 data URL.
      function dataUrlByteSize(dataUrl) {
        if (typeof dataUrl !== 'string') return 0;
        var comma = dataUrl.indexOf(',');
        var b64 = comma === -1 ? dataUrl : dataUrl.slice(comma + 1);
        var padding = /==$/.test(b64) ? 2 : (/=$/.test(b64) ? 1 : 0);
        return Math.max(0, Math.floor(b64.length * 3 / 4) - padding);
      }

      // Re-encode an image data URL as JPEG, capping BOTH dimensions at
      // maxDimension and stepping quality (then dimensions) down until the
      // result is at or under targetBytes where possible. This matters
      // because embedded base64 photos live inside a Firestore document,
      // which has a hard 1 MiB limit: a 960px-wide portrait at quality
      // 0.72 is still ~200 KB, so a few dozen photos silently blew the
      // limit and the whole quote write was rejected.
      function compressImageDataUrl(dataUrl, maxDimension, quality, targetBytes) {
        var maxDim = maxDimension || 1000;
        var startQuality = quality || 0.72;
        var target = targetBytes || 40000;
        return new Promise(function (resolve, reject) {
          var img = new Image();
          img.onload = function () {
            try {
              var scale = Math.min(1, maxDim / Math.max(img.width, img.height));
              var w = Math.max(1, Math.round(img.width * scale));
              var h = Math.max(1, Math.round(img.height * scale));
              var qualities = [startQuality, 0.62, 0.52, 0.44, 0.38, 0.32]
                .filter(function (q, i, arr) { return q <= startQuality && arr.indexOf(q) === i; });
              var best = null;
              while (true) {
                var canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                var ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);
                for (var i = 0; i < qualities.length; i++) {
                  var out = canvas.toDataURL('image/jpeg', qualities[i]);
                  if (!best || dataUrlByteSize(out) < dataUrlByteSize(best)) best = out;
                  if (dataUrlByteSize(out) <= target) { resolve(out); return; }
                }
                if (Math.max(w, h) <= 240) break;
                w = Math.max(1, Math.round(w * 0.8));
                h = Math.max(1, Math.round(h * 0.8));
              }
              resolve(best);
            } catch (err) {
              reject(err);
            }
          };
          img.onerror = function () { reject(new Error('Could not read that image')); };
          img.src = dataUrl;
        });
      }

      function compressImageFile(file, maxWidth, quality, callback, targetBytes) {
        var target = targetBytes || 40000;
        var reader = new FileReader();
        reader.onload = function (ev) {
          compressImageDataUrl(ev.target.result, maxWidth || 1000, quality || 0.72, target)
            .then(function (dataUrl) { callback(dataUrl); })
            .catch(function (err) {
              // Never fall back to the full-size original: that is what
              // overflowed Firestore. Keep it only if it is already small.
              if (dataUrlByteSize(ev.target.result) <= target) callback(ev.target.result);
              else callback(null, err);
            });
        };
        reader.onerror = function () { callback(null, new Error('Could not read that file')); };
        reader.readAsDataURL(file);
      }

      function getCurrentProject() {
        var visibleKeys = getVisibleProjectKeys();
        if (visibleKeys.indexOf(appState.projectId) !== -1 && projects[appState.projectId]) {
          return projects[appState.projectId];
        }
        return visibleKeys.length ? projects[visibleKeys[0]] : null;
      }

      function getSiteLead(proj) {
        var p = proj || getCurrentProject();
        var leadName = (p && p.siteLeadName) ? String(p.siteLeadName).trim() : '';
        var matchedBuilder = null;

        if (leadName) {
          matchedBuilder = profiles.builders.find(function (b) {
            return b.name && b.name.toLowerCase() === leadName.toLowerCase();
          });
        } else if (p && Array.isArray(p.assignedBuilders) && p.assignedBuilders.length) {
          matchedBuilder = profiles.builders.find(function (b) {
            return b.id === p.assignedBuilders[0];
          }) || null;
          if (matchedBuilder) leadName = matchedBuilder.name;
        }

        if (!leadName) leadName = 'Chris (Owner)';
        var title = (matchedBuilder && matchedBuilder.title) ? matchedBuilder.title : 'Owner';
        var parts = leadName.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
        var initials = parts.length >= 2
          ? (parts[0][0] + parts[1][0]).toUpperCase()
          : (leadName.slice(0, 2) || 'CH').toUpperCase();

        return {
          name: leadName,
          title: title,
          initials: initials
        };
      }

      function getProjectStages(proj) {
        if (proj && Array.isArray(proj.buildStages) && proj.buildStages.length > 0) {
          return proj.buildStages.map(function (s, idx) {
            return {
              num: Number(s && s.num) || (idx + 1),
              label: String((s && s.label) || ('Stage ' + (idx + 1)))
            };
          });
        }
        return BUILD_STAGES.map(function (s) {
          return { num: s.num, label: s.label };
        });
      }

      function formatGBP(amount) {
        return '£' + Math.round(Number(amount || 0)).toLocaleString('en-GB');
      }

      function formatGBPExact(amount) {
        return '£' + Number(amount || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }

      var DEFAULT_QUOTE_COVER_LETTER =
        'Thank you for choosing Olive Tree Interiors to quote for your home renovations and we are excited at the prospect of working on your project to transform your existing home.\n\n' +
        'We organise, monitor, manage and warranty our home improvement services from start to finish. So, you can be assured of the quality of our work and materials and that your new renovation will be delivered on time and to specification.\n\n' +
        'As a company, run by home improvement experts, we will work on your project with our trusted and experienced tradespeople.\n' +
        'We have designed our accreditation programme, which includes DBS checks, quality of work checks and is one of the most thorough in the industry.\n\n' +
        'The Olive Tree Interiors Guarantee.\n\n' +
        'We guarantee our work for 5 years, we take care of everything to make it easy for you, from state of the art technology, hand-picked tradespeople to our industry leading guarantee.\n\n' +
        'We are with you every step of the way. Relax and let us take care of everything.\n\n' +
        'We will even clean when we are done!';

      var QUOTE_LOGO_URI = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCACgAKADASIAAhEBAxEB/8QAHQAAAQQDAQEAAAAAAAAAAAAAAAEEBQYCAwcICf/EADsQAAIBAwMCAwYDBwMEAwAAAAECAwQFEQASIQYxEyJBBxQyUWGBQnGRCBUjUmKhsRYzcjQ1ksFzouH/xAAYAQADAQEAAAAAAAAAAAAAAAAAAQMCBP/EACQRAAICAgICAgIDAAAAAAAAAAABAhEhMQMSBEETURQyYXHw/9oADAMBAAIRAxEAPwD2/wCujI0mjXCdAvfRkaTRoAyzo0DRoANGl9Mnt66wklhiKCWVEMjbEDHBY/IfPSboRlo03atpxWpSJvklY4IjGQmO5Y+n/wC6dbG9FP6aE09BrZjo0pRh+E/ppNMA0aNGgKDRkaTSaBi8aTRo0AL6aM6TS+ugBNGjRoANKBpQNGgA0zkrsXiG3wxh2ILyuTxGoH+Tx9tabnK0lTT0KMQZGVjg4yd3A/Lgk/kNQKTXC40dZU0cUUXvrPH7xUy+GBHkjMYwSxPzxgADue3Py83V9UUjC8jiuulNWt488wNBGxMdOGAarZewA9cnH0A786bql+rz76nua1sgILJVK706nuEXtnHGc8fLOntDaWkt8fgR2zw8bVcxCUYHHqMnt8xqWSC00VwijSCmhqpVYx4QBmAA3YP3GpR4pzzJmnOMcIY2u2TQjwZoqqGPby61IXcfkQoDH15J1I/uugPxU+/6vI7f5OqXa/axYarqWmsNeyU1XKG3MWwi4L9yewxGcnPB4ODphcuv6y19Gz1NNXUlRVPcZ4aaWQM/vEaMHYR8YyEYqD8OQOdWShFUQfI3k6H+67ePhp9h/okdf8HS+4un/T19XF9GcSr+jgn++uTVXtNo6zrGso7RN4UtUtDCJlk7kn+IAeQrLuIIx889uexGSMy7FdCzAuqgjJXPcD1HI5+utxUXoFNsal7jB/uQxVSfzQeR/wDxY4P2bWyCqgqdwifzr8cbAq6fmp5Gm1nu8N6o56qniZYY6iSBHJBEoU43jHoef0OndRSw1IUyqd6fBIh2un5MOR/jTprQ00bNGNM/Hmo2CVzB4ScLVAbQD6CQdlP9Q4P0089daUrChMY0mstYnTANGjRoAXHOjHOgaXQAaNGmlWzyypQQuUaQbpXU4McfYkfUngfc+mk3SBENW2+5Xi/yTUlVFT0EaCEylSzSEZ3hR2xztJ/MD11J09lgiffJNJI2MHHlz+eOcfTONSMcaRRLFEgREAVVXgADsBrGeeKmpnqJiRHGNzYUscD5Acn8hzqUeGKfZ7G+R6RqergSdqGGSI1awGZKcHzbBwDj5Z41xXrf2gS11vpqLx4oJIY0meqp4y+2YZORwSi+Ug5xw2fw51E9Ye1Gmt9wtl2t18FTFBNI0FcynLI0ufBmHoF4wSADgZzyNct6yurR3k3zp2peogrpZmWGASqWXcS3iSbe4bcApyODjAzpTm6pEJSIy2dUR2yq2SS1sSPuaOol3SgruYgBCo3BnIAyCfU/PTqbqGsq5KTpiOmSp2yrI1PUHbtnkCnYrdgCADyQPJheTk8z6iqhVWy3X9JayS0VriGop6kZellyzuFzwEKgYbHIGONOrvepffLLcLe8s7UsJNUZASE27dgYDggZAyOwdfXvPrZOy3WHF5vlbU1k0ECU88UccUEpTxAzbU2hfxN6k8ALzr0F177QX6W63it5DUze7Q0EVXHMrzxJgPKTGeAVOzd9NuN2ePOHRz0sNN1VPXZlkW4RK0bP4bOyr2GeRuEmcjBIXuAeC71vU93pbh1F1E5jeWtSljjqWYuGYgbdgAAjC91GeSfsfqmlsalSPRfsa6va7XOqWS4K9roUepMqM8cSDHhoApA3Z87HgAHGBk67sJ4Wn8ASp4uwSeHuG7aTgNjvjPGdeKejq8dPdfVlBap5ILVblMlZWVbGZBNDCzrlRy4DEsqgEcDvrq3T/tNqGqLh1VeLpFSy1dNDRwyJCZIlKyZYlRk79vITj4hkZOqcc6SRRPB6DIDKVYAgjBBGQRpiubbIsTEmichY2Y58AnspP8h7A+h47Yw+VldA6nKsMj8tJJGksTRSoro4KsrDIIPcHVZK8rZROg9dB+mmlIzwyvb5nZ3jG6J27yR9hn5kHg/Y+unemnaGxPw6TS440h40wMtGjRoARnSONpJGCooLMx9AOSdN7ejGBquZSs1SRIwPdVx5V+wx9ydR8s0lRdai2s7Mk0yJt/lRV3OPuFH/AJamzzzqcZdnf0DVINQnVlmkv/StTbY6toN4y2IxIJAOdhXGcH6YIOCDqb1z/wBpVzqbb0xNe7T1mtpcwvSxAx+8QyTHJXgZ2uMEZJA+fbW3oyzyR1fPXdIV0RudFWUyEs88dSDG80hclVkWTKgBixDY5Uj171efqyg6h2z0sSeDTsjTUskhLxeco3n42A4DYHHlP0Bs/UvXNXeYoLJJV2250Kw7PFjZf4ZZcurBuCd3eMfCQSO/HOqOx01fT3CSnrqmkrqSdWSkkCiNYwCWIlxu5GcKfUn11yKraOeRaOt7lFP07afcwVszxrbW8bbtOxCVyf5lyRknO0Ack51WLpcKanoKCnhinoLUIYZmMDFmeoixuySdygsQcBuxJwO2t0FVYaq3CnhpJYqIBdkEsiOIpdjJhMggOxIwxBOfQDGtXVS9Q3C3w3yxGJWmpVhqYpIkiRpMAAKpODIRuYkYUAA9mXWoYYn9lkt9VTXe6XCSKolL3GdZFjMZyzqnYjsznnBIAyR3HGpK7dQ0tHfKHpuho/HioHlekqqxiSrOxOCQQpOCF4xz8s6pHSltlTqK21NfXRe6tvqXRZQ7PHu2tu4GGAGfpkevBeWe2Wqk9o9ffLxdljoaeRqmjhq2VXlYeYbgpzswcAgZyMkZ1nqrywTwWazWqp6Wqbhcr/a6z98BjDPBJOj+Luj3gNEjERkjlw2QAMfn0j2dSPaq2iuzmnnmQR1NcJELeNIo4hgDMNhUsWZuyqRjnaDwie59W9WX2WS29J1lznqJ8xzMg8GJh3JY4AAHJZiPln01YbFFe6S5zVlzjFXNMsfhqMbaoBmAZcHdjKjBbBbdkDC51u2ss0me7+i+pajqKgeqqZYdj4NOSpikmGMs4jPIjywCnuQMnGRq064v7EYbkGqllorbTwRqs0lXRyLO87uCPBlkC7QVwG2oRxsz8tdo1eDtFkNLgjiBauJS0tMfEUD8S/iX7rn7gacqyyRrJGwZGAZWHqDyDpS6xqZHOFUbifoOdU6wVdxoqJvEJkp/FYeCx/2txJUKfQEHj0yCNTnyKEkvsrGPZf0XDSHSQyxzwLNEcqwyMjB/Ij0OstWTsyGsJmaOllkXG5UZhn5gZ1npjc6yWi92k2B6dpCk4xztKnkfprMpUrBK2V41D1F3MglWNqykjDEHAiJYpI2fQHaoH/LHfVvSNIokiQYVFCqPkAMDVKhE9FcamKaHxDDUKIQBn3k43R49dq7yx/qKjVxpFqEoYlq5PEnC/wARsAZPr2/T7a5vHd3ZTlWjdqoXzoGz1b1tzttHHS3GamliIjdoop9wJ2yKhGQTnJxuG4kEHVvzqA6prepqOgX/AE7Zqe4s6OJC9WYHjOPLtGxs5OeTgDHOddTInm3rubpm19LS9NUvswtFa1arNNWxXB3dCu0eL/EHiMV3tlfiO3OCNcAvPTM1u6gS5WSp8aigdR4SeTMZU7Qu5fMCMAluTzwNdZ9p9n9pgva3PqG3PdaqqEngRlWWmiJPCM/pJgZJHA7ZA7c1vHTXVUkUjC4tJW5HiGrnSMSM/GIxnBbIwBwck/PXFycklKm0iUkUG7NR/vRPBl/ddYdyqjzeLFGQuGO4fCTxjsRn076kurJ+q392S/sJGjp9zhX2tJGE8rY9ARtH0AB76jOqLTPT9A0VBcnpJqwXAVCyQqpk8Eg7S7DJAPP0yPlrHpC8dUVXUsZr6CpvUUVIYhCIkw0ZXjDMnAPzB5x3OdWWV2Xr/bJK0Wvp60CLoe51txvJoFhgxGaeD3w7TjyfJd3DZAyDg451WLX0y13v1PT9S3L90RrGhj94BkYBe/K8kHaADnjP5aLj1LW1k94tcFnoaqWrDGCZZGVoNrEeIUB2qQN3fg8H04r1P07fJ8x1deaWWZ0YTVLt4MsmQF2SdgeVzz6gYOcaatXkEXOuXrCrppLLQXeOe1QFmjjttTs8SP1Yxg8RqQGyc9xk5zqTtwqPFoRZ+rWuc8rKK5I8xJHKEzuMreVlyCGz3475OoGwN1Z0d1BJYHlpKatmVFjiqF8WmmBBAwfh2nHdiO3OrparZ1Fbq+3Uc/ScE9yqnL0UqzM9NUysSSokxt8p+vAIPIxpSNo9P+x242FKSgtdmuVf1JcZZBI9BLPsp7fsCs0nwgHG8c45Y4HbOvQnrxrgHshtXVE9StZT9D9PdNyQSrHU3V4pZKiZMedFVmGWPGGJIwdx579/9flqsNFkNbj/ANqn5wCACT8iQD/bOqy9Oz3uIUhdatKDxJEHKyKZCfDZezHDZwf/AHq2TrG1NKsyB4yh3oezDHI/TVOqCzVlPJC8i143Vm9VwI1C8Kw/qBby/wAoGufydpsvxeyyWaamnoGkpwVJf+IhcsFbA7Z9MY1IEaYW2KnkeS5wK0b1KgTRg+XepOTj58/cY0/Oujj/AFROWwHfTC5S00jx2ydmjepUmGQjy71IwM/Pnt6jOn476j7zDTT0Kx1DFCX/AIbhCwVsHvj0IB0uS+oR2VqnDNXzpKsi1/lo/DLY8JQnLL/yBXzfyg41c4WjamjaFw8ZQbHByGGOD+mqlFMZL5M1WGWsSg8KNzysqmQDxFYcNw2Mj/3qy27/ALTDxgEEgfIEkj+2NQ8bDaK8voc6yHbWOgd9dZE5h7Uk60q7HXJHcLXZ+n/CZZpZ08aXjs4IOOSRhMZ4IORrxR1DYKye4y09QzTFwFpghbxBO+WBZMZ7KfLwwO0EjjX0llihqIWiniSWNuCjqGB/MHVL6r9nltu0z3i0222JfAjRxT1asYhv4Z2VcF2A7AkDPc6hycTk7TMNWfOm1dH27qfqul6OttZUSSQq88sPu80qzv4LfwlMXnZdwRQe2XX5HTyC0Xz2fXiGlrrfU2QV060vvk9OBJRIqKDuiLYEhDoSSQSuTwcjXu/2Y+xHp/2bdR199o38SsqIkp4lRdkdPGB5wq/1MSeSeAoycZ1Be2D2Q2/qrobrSq6guERoxb5q6hZAYpKaoRHYliDtZNvlxjnexPIB05cVxpsUIJPJ4Aq7D1Be+ooIpo6+pqXheonkjRpNiM6+cbRkpkAliMcnUzZ7xR3G31VjvEkcVrmYVEjwxq/gRq4R2RnO4EsRgjnJ7HPHrf8AY2stDU+z6+9TV9dWXK9y1gttSaxSywRRojxxozDzZ3Akg8YAIyNWbq79m/p249a/vrpu1WujhqBJPUwywI6rUsw/iorAg5XcCp49e+NEIWrYSh6PBVntcE99mt1NcPHYkJFcJUkiXYpI534IUr6gblJ4GvV37P3SvWlwrpL507efdaCCd2ZJkaoo607I9odHw2V3F1dSCec86v6eycdU3KK9VHRlN07f7XUidqaRFa3VzYIyCoyMksWHcEg8jbq70XsR9n4ihqanp1aSr8Hw5EoqyREGcErlNu8ZUEMRn56fV9rCMaLZZ6Tq5KsT9Q32hqUCspp6Wi8PceMMXLEjHPHrn6czusIoo4KeOGJdscahFXOcADA1lnVEbNVU86UUrUsfiThfIuQMn07/AK6p03jUVxppIpxL4NQzTsTn3k42yZ/pXeFB9WLHV0eRYomlc4VFLE/IDnVSWnapuoj8JY3rKR2UEYER3B41x6A7WJ/5Z765fJV1Wy3Fi7LDbKOSi95j3h6dpA8JzztKjIP6afHWEKNHSRRufMqKpx8wANZa6YqlSJvLsNYyxR1EDQyjKsOcHBH1B9DrLRptWBT+oqW5UNAPBUyQeKp8ZB/tZIDFh6Ajue2QDq4bFjURoMKvlA+g4GhlSSNkdQysCrKfUHgjTWjljiVbdLWQSVMYKhPEBkZR2JXvnGM6lDj6SbXs1KdpDrRrRDW0dTcKmhp6mOWppghmhQ5aPeCVz+YB/TW/VjIZ0udGM61maEOVaaIMO4LgEfbQJm3VZ9ooRvZB1SshUI1pqQS3I5iYasaOki7o3Rx2yrAj+2qX7V75arN7LLrBdKtInuMD0VNET5ppHHYfQDJJ7ADnSYLZTv2Wkhj/AGdKVY1Ab951viY9W8Qc/pjXaNcE/ZOvtrr/AGP1drpq6GStiuE1bJTqTlIpiNj/APElXH5qRru6zQyOyRzRuy/EquCR+YHbQtBLZs0HSc6PrpiE0aMEntpcaBhg5x89Q0UT1FzpriqMyTTO27HwoFwhP5hf/tqSrVmkpDBACGlIjLj8Cn4m/TOPqRrcFVI1RFCqoAVR6AdhrEl2ZpOhTydJo0a2IT10usex1loAgOt6y4W/2b3uttRdauGjd42j5ZP5mX6hdxH1GmXVtFaX9k1dU28RxpT0BqrdVwY3xyKm6GSNxzuLbec+bdg5zq2aYUtis9GFWlt8UUaPvSJSfDRs5yqZ2qc88AY0mjLRSblU1MEHV9bc7dBVTpaLbJU0kzMqMwWQsvl5GGz2+WrGb7c/9YV3TskdGlWJYZKLcrkT0z58SQ+b4kKuCBx8H82n1xtFpkFXPU2mOqWsVY63uTJGuduVz5gvyHoT37afLTUU1VBcUihkmSIxxVA8zCNiCQG+RKqfsNL2Lq0QvTl8uvUEFJdo7dBFZ6uGR1cyfxY2D7UBAJByA2eBtIxzph1pa7esNsqFooDNU9Q0DzSGMFnO8LycdsKBjViorLardWT1VDQx08s7M8hjJClmOWO3O0EnkkAZ9dbK+12+6JClwpEqFhlWaMOT5HU5VhgjkHsfTRWArGSFrpquzXi32fp+htsQubVUxaYOqJKqBy21McH19c86qPWdqsvtBsMtx6j6bFdZbNLcA8sVW8NRCYo3R2Ta3JYqRtYcAq2cjXSZ7dQ1NdTVlRTJJPS7vAkJOY9ww2OfUcHWqKyWmC6VFxhoIo6moJaZ1yBISMFmXO0sRwTjJGhoMrRQvZP7L+mvZytU/TPTUdrpK2kp9k3v8lS0g8zlDvZuAWyGBG7ceBjT+S4TWGq9oV6oaSmlnpqimm2SgqHxSxZBKjPqdW+2We2Wam93tdGlLD2EaFiqj5KCTtH0GBrXJ0/ZZkr0lt0Lrcce+BtxFRgADfzzgAD8hjToGmyAu3Ud+tsF/p2jtzVVAtJLDIiSbCk8pQqyk5LLtPIODkcDT2ovV8N8rbJbLfR1VfQRQTVAdzHG4ld+FycqAqHzHd5uMak6iw2arWsWqt0M3vsSQVJfJMqL8Knn0ySPUHWL9PWWSpgqXt8ZngTwo5dzb9mc7WbOWXPOGyM86VCpkHW3a7Vtr6pWagtUtFbfeqZ4XaXdUBYEkXJHYEOwb17YxrH/AFRWm03R7ZR0qGzW6nq5IJt2Jg8BlKKwPkAVSoY557jA1YXtVoiprgHpIUhrdz1m4kLLldrF+fVQAfoMa0RWa0ViJNJaI0RIRTR78gvAOQrrnlM9lbP2zjR/A6ZHUvUF5uFzuC0VBRGlpYIKmNJXdZZllgZ1TPwo24AEnjBPy0+6cvRvdtlmkBinhl8KamkgeCWnfarGORGJ8wzwQSGGCO+nptNsNVWVJoojLWRiKpY5/jIAVCsM4IAJH3OtlLRUtFGyUsIjDEMx3FixAABJJJPAA5PYDToFZv0h0ukOmbE0vrpNGgDLRrHWWgBQdNHp5aeRpqDb5juenY4Rz6lT+Fv7H1+enXpo0mrBYNUFXFUOYxuSZRloZBtdft6j6jI+ut+tM9PBUqFniDbTlW7FT8wRyPtrT4NdB/sVKzp/JUjDf+a/+wfz1m2thSHeTpf76ae9zJ/v2+pX6xYlH9jn+2o2qudTCsm8R1EDZHhSQvA20/hyRgn6/wCNKXKogoNk7g5xg5+WtU1TBTlRNKqM3wqeWb8gOTqp+/QtQuaN6ispEILU0oYPGR6K+CpI/P8AMHWyCvqapn/diipijUGVK+HZHHn8Jck4b6Ln8tR/KTwinwv2WMXKh/FUBP8A5FKD9SNElxpEKqkyzyN8EUBDs32B4H1OB9dVkyNWtL4lHSwUijYvghsyv+I5b4UUYycAkkDjUv09ZoLTRyukKxy1Db3wu3AHwr/k/fRDlnN0lgUoRirY9WnlqJFmrtuFO5KdTlVPoWP4m/sPT56d50E6TXSlRjYaNGdITxpgL6axzpdJoANGl0mgA0aNGgDLOjSZ40fbQAujtpM6XOgBWG5CoYqSMZHcfUaYLZqPOZzNUn1Mz53fnjGdPtLnWXFPYW1oihZnmcGurDKg+GKFPDRB8gMnH250VFqmqJ0pxNHTW2IArBADvdvUsewH6n11K50Z1n4oj7sbC30onjkCHEaBEjz5Bgk5x6nJ7nTknRnSa2kloWXsNHro0aYGOjS/bSHQAaNGjQB//9k=";

      function renderBrandedQuoteHtml(q) {
        if (!q) return '';
        var refText = q.ref || q.id || 'OTI-000000';
        var rawIssued = q.issuedDate;
        var issuedText = '';
        if (rawIssued && typeof rawIssued === 'object') {
          if (typeof rawIssued.toDate === 'function') {
            issuedText = rawIssued.toDate().toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
          } else if (typeof rawIssued.seconds === 'number') {
            issuedText = new Date(rawIssued.seconds * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
          }
        } else if (rawIssued) {
          issuedText = String(rawIssued);
        }
        if (!issuedText) {
          issuedText = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
        }
        var salutation = q.salutation || (q.clientName ? ('Dear ' + q.clientName + ',') : 'Dear Sir/Madam,');
        var coverText = (q.coverLetter && String(q.coverLetter).trim()) ? q.coverLetter : DEFAULT_QUOTE_COVER_LETTER;

        var coverHtml = coverText.split(/\n\n+/).map(function (para) {
          var trimmed = para.trim();
          if (!trimmed) return '';
          if (trimmed === 'The Olive Tree Interiors Guarantee.') {
            return '<p style="font-weight:700; margin: 14px 0;">' + escapeHtml(trimmed) + '</p>';
          }
          return '<p style="margin: 10px 0; line-height: 1.55;">' + escapeHtml(trimmed).replace(/\n/g, '<br/>') + '</p>';
        }).join('');

        var labourSections = Array.isArray(q.labourSections) ? q.labourSections.filter(function (s) {
          return (s && ((s.area && s.area.trim()) || (s.details && s.details.trim())));
        }) : [];

        var labourHtml = labourSections.length
          ? labourSections.map(function (sec) {
              var lines = String(sec.details || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
              return (
                '<div style="margin-bottom: 14px; break-inside: avoid; page-break-inside: avoid;">' +
                  (sec.area ? '<p style="text-decoration: underline; margin-bottom: 6px;">' + escapeHtml(sec.area.trim()) + '</p>' : '') +
                  lines.map(function (l) { return '<p style="margin: 2px 0; line-height: 1.45;">' + escapeHtml(l) + '</p>'; }).join('') +
                '</div>'
              );
            }).join('')
          : '';

        var legacyItemsHtml = (!labourSections.length && Array.isArray(q.items) && q.items.length)
          ? q.items.map(function (it) {
              var lineTotal = (parseFloat(it.qty) || 0) * (parseFloat(it.unitPrice) || 0);
              return '<p style="margin: 3px 0; line-height: 1.45;">' +
                escapeHtml((it.category ? it.category + ': ' : '') + (it.description || '—')) +
                (lineTotal > 0 ? ' — <strong>' + formatGBPExact(lineTotal) + '</strong>' : '') +
              '</p>';
            }).join('')
          : '';

        var productsLines = String(q.productsText || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
        var productsHtml = productsLines.length
          ? '<div style="margin-top: 16px; break-inside: avoid; page-break-inside: avoid;">' +
              '<p style="font-weight:700; text-decoration: underline; margin-bottom: 6px;">Products.</p>' +
              productsLines.map(function (l) { return '<p style="margin: 2px 0; line-height: 1.45;">' + escapeHtml(l) + '</p>'; }).join('') +
            '</div>'
          : '';

        var sundriesText = String(q.sundriesText || '').trim();
        var sundriesHtml = sundriesText
          ? '<div style="margin-top: 16px; break-inside: avoid; page-break-inside: avoid;">' +
              '<p style="font-weight:700; text-decoration: underline; margin-bottom: 6px;">Sundries.</p>' +
              '<p style="margin: 2px 0; line-height: 1.45;">' + escapeHtml(sundriesText).replace(/\n/g, '<br/>') + '</p>' +
            '</div>'
          : '';

        var photosHtml = (Array.isArray(q.photos) && q.photos.length)
          ? '<div style="margin-top: 20px;">' +
              '<p style="font-weight:700; text-decoration: underline; margin-bottom: 10px;">Site &amp; Reference Photographs.</p>' +
              '<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">' +
                q.photos.map(function (ph) {
                  return (
                    '<div class="border border-slate-300 rounded-lg overflow-hidden bg-white" style="break-inside: avoid; page-break-inside: avoid;">' +
                      '<a href="' + escapeHtml(ph.fullUrl || ph.url) + '" target="_blank" rel="noopener noreferrer" title="Open full-size photo">' +
                        '<img src="' + escapeHtml(ph.fullUrl || ph.url) + '" data-full-src="' + escapeHtml(ph.fullUrl || ph.url) + '" alt="' + escapeHtml(ph.caption || 'Site photo') + '" class="site-photo-img w-full max-h-96 object-contain bg-slate-50 cursor-zoom-in" />' +
                      '</a>' +
                      ((ph.caption || ph.quoteText)
                        ? '<div style="padding: 8px 10px; font-size: 12px; color: #111827;">' +
                            (ph.caption ? '<p style="font-weight:700; margin-bottom: 2px;">' + escapeHtml(ph.caption) + '</p>' : '') +
                            (ph.quoteText ? '<p style="white-space: pre-line; line-height: 1.45; margin: 0;">' + escapeHtml(ph.quoteText) + '</p>' : '') +
                          '</div>'
                        : '') +
                    '</div>'
                  );
                }).join('') +
              '</div>' +
            '</div>'
          : '';

        var labourTotal = Number(q.labourTotal || 0);
        var productsTotal = Number(q.productsTotal || 0);
        var sundriesTotal = Number(q.sundriesTotal || 0);
        var extraItemsTotal = (Array.isArray(q.items) ? q.items.reduce(function (s, it) {
          return s + ((parseFloat(it.qty) || 0) * (parseFloat(it.unitPrice) || 0));
        }, 0) : 0);

        var hasStructuredPrices = (labourTotal > 0 || productsTotal > 0 || sundriesTotal > 0);
        var subTotal = Number(q.subtotalNet !== undefined ? q.subtotalNet : (labourTotal + productsTotal + sundriesTotal + extraItemsTotal));
        var quoteVatRate = normaliseVatRate(q.vatRate, 0);
        var vatAmount = Number(q.vatAmount || 0);
        var grandTotal = Number(q.grandTotal !== undefined ? q.grandTotal : (subTotal + vatAmount));

        var priceRowsHtml = '';
        if (hasStructuredPrices) {
          if (labourTotal > 0 || labourSections.length) {
            priceRowsHtml += '<tr><td style="padding: 4px 0;">Labour as mentioned above</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(labourTotal) + '</td></tr>';
          }
          if (productsTotal > 0 || productsLines.length) {
            priceRowsHtml += '<tr><td style="padding: 4px 0;">Products as mentioned above</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(productsTotal) + '</td></tr>';
          }
          if (sundriesTotal > 0 || sundriesText) {
            priceRowsHtml += '<tr><td style="padding: 4px 0;">Sundries</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(sundriesTotal) + '</td></tr>';
          }
          if (extraItemsTotal > 0) {
            priceRowsHtml += '<tr><td style="padding: 4px 0;">Additional Itemised Works</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(extraItemsTotal) + '</td></tr>';
          }
        } else if (Array.isArray(q.items) && q.items.length) {
          priceRowsHtml += q.items.map(function (it) {
            var lt = (parseFloat(it.qty) || 0) * (parseFloat(it.unitPrice) || 0);
            return '<tr><td style="padding: 4px 0;">' + escapeHtml((it.category ? it.category + ' — ' : '') + (it.description || 'Item')) + '</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(lt) + '</td></tr>';
          }).join('');
        }

        var stagePayments = Array.isArray(q.stagePayments) ? q.stagePayments.filter(function (sp) { return sp && (sp.label || Number(sp.amount) > 0); }) : [];
        var stageRowsHtml = stagePayments.map(function (sp) {
          return '<tr><td style="padding: 4px 0;">' + escapeHtml(sp.label || 'Stage Payment') + '</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(sp.amount || 0) + '</td></tr>';
        }).join('');

        var weeksText = q.estimatedWeeks ? String(q.estimatedWeeks) : '';
        var footerHtml =
          '<div style="margin-top: 28px; padding-top: 10px; border-top: 1.5px solid #C5A059; text-align: center; font-size: 10px; line-height: 1.5; color: #3D4735; letter-spacing: 0.03em;">' +
            '<strong style="color: #232D1E;">COMPANY ADDRESS:</strong> H &amp; HR GROUP LTD T/A OLIVE TREE INTERIORS<br/>' +
            '24 WEST STREET, CROMER, NORFOLK, NR27 9DS &bull; TEL: 07777 523987<br/>' +
            'EMAIL: ENQUIRIES@OTINTERIORS.CO.UK &bull; WEB: WWW.OTINTERIORS.CO.UK<br/>' +
            'COMPANY NUMBER: 17108680' +
          '</div>';

        var headerHtml =
          '<div style="display: flex; flex-direction: column; align-items: center; text-align: center; margin-bottom: 18px; padding-bottom: 12px; border-bottom: 2px solid #232D1E; box-shadow: 0 3px 0 0 #fff, 0 4.5px 0 0 #C5A059;">' +
            '<img src="' + QUOTE_LOGO_URI + '" alt="Olive Tree Interiors Logo" style="width: 56px; height: 56px; border-radius: 9999px; object-fit: cover; border: 2px solid #C5A059; margin-bottom: 8px; background: #fff;" />' +
            '<h1 style="font-family: Georgia, \'Times New Roman\', serif; font-size: 26px; font-weight: 600; letter-spacing: 0.08em; color: #232D1E; margin: 0;">OLIVE TREE INTERIORS</h1>' +
            '<p style="font-family: Inter, system-ui, sans-serif; font-size: 9.5px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: #8A6D3B; margin: 4px 0 0 0;">Bespoke Residential Construction &amp; Interiors</p>' +
          '</div>';

        var pageWatermarkHtml =
          '<img src="' + QUOTE_LOGO_URI + '" alt="" aria-hidden="true" style="position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 320px; max-width: 70%; opacity: 0.055; pointer-events: none; z-index: 0; border-radius: 9999px;" />';

        var signatureBlockHtml =
          '<div style="margin-top: 18px; padding-top: 12px; border-top: 1px solid #DFD7C5; break-inside: avoid; page-break-inside: avoid;">' +
            '<p style="margin: 0 0 6px 0;">Yours Sincerely</p>' +
            '<p style="font-style: italic; font-size: 18px; color: #232D1E; margin: 0 0 14px 0;">Olive Tree Interiors</p>' +
            (q.signatureImage
              ? '<div style="margin-top: 10px; padding: 10px 12px; border: 1px solid #C5A059; border-radius: 8px; background: #FAF8F3; display: inline-block;">' +
                  '<p style="font-size: 11px; font-weight: 700; color: #232D1E; margin: 0 0 4px 0;">Client Acceptance &amp; Digital Signature:</p>' +
                  '<img src="' + escapeHtml(q.signatureImage) + '" alt="Client Digital Signature" style="height: 54px; max-width: 220px; object-fit: contain; background: #fff; border: 1px solid #DFD7C5; padding: 3px;" />' +
                  '<p style="font-size: 11px; color: #047857; font-weight: 600; margin: 4px 0 0 0;">Digitally signed by ' + escapeHtml(q.signedBy || q.clientName || 'Client') + (q.signedAt ? ' on ' + escapeHtml(q.signedAt) : '') + '</p>' +
                '</div>'
              : '') +
          '</div>';

        return (
          '<div class="oti-quote-doc" style="position: relative; font-family: Georgia, \'Times New Roman\', serif; color: #111827; font-size: 13.5px; background: #fff;">' +
            '<div style="position: relative; z-index: 1;">' +
              // PAGE 1: COVER LETTER
              '<div style="position: relative; overflow: hidden; page-break-after: always; break-after: page; padding-bottom: 12px;">' +
                pageWatermarkHtml +
                '<div style="position: relative; z-index: 1;">' +
                  headerHtml +
                  '<div style="margin-bottom: 16px; padding: 10px 14px; background: #FAF8F3; border: 1px solid #DFD7C5; border-left: 4px solid #232D1E; border-radius: 4px; line-height: 1.55;">' +
                    '<p style="margin: 0; color: #232D1E;">Quotation Number: <strong>' + escapeHtml(refText) + '</strong></p>' +
                    (q.address ? '<p style="margin: 0;">Site Address: ' + escapeHtml(q.address) + '</p>' : '') +
                    '<p style="margin: 0;">Date: ' + escapeHtml(issuedText) + (q.validUntil ? ' &bull; Valid Until: ' + escapeHtml(formatUKDate(q.validUntil)) : '') + '</p>' +
                  '</div>' +
                  '<p style="margin: 0 0 14px 0; font-weight: 600; color: #232D1E;">' + escapeHtml(salutation) + '</p>' +
                  coverHtml +
                  '<p style="margin: 20px 0 6px 0;">Yours Sincerely</p>' +
                  '<p style="margin: 0; font-style: italic; font-size: 17px; color: #232D1E;">Olive Tree Interiors</p>' +
                  footerHtml +
                '</div>' +
              '</div>' +

              // PAGES 2-3: PROJECT SUMMARY & PHOTOS
              '<div style="position: relative; overflow: hidden; page-break-after: always; break-after: page; padding-top: 8px; padding-bottom: 12px;">' +
                pageWatermarkHtml +
                '<div style="position: relative; z-index: 1;">' +
                  headerHtml +
                  '<p style="font-size: 15px; font-weight: 700; color: #232D1E; border-bottom: 1.5px solid #C5A059; display: inline-block; padding-bottom: 2px; margin: 0 0 10px 0;">Project Summary</p>' +
                  (q.title ? '<p style="font-weight: 700; color: #232D1E; margin: 0 0 10px 0;">' + escapeHtml(q.title) + '</p>' : '') +
                  (q.scope ? '<p style="margin: 0 0 12px 0; line-height: 1.5;">' + escapeHtml(q.scope) + '</p>' : '') +
                  (labourHtml || legacyItemsHtml ? '<p style="font-weight: 700; text-decoration: underline; color: #232D1E; margin: 0 0 10px 0;">Labour:</p>' + (labourHtml || legacyItemsHtml) : '') +
                  productsHtml +
                  sundriesHtml +
                  photosHtml +
                  footerHtml +
                '</div>' +
              '</div>' +

              // PAGE 4: PRICING, STAGE PAYMENTS & NEXT STEPS
              '<div style="position: relative; overflow: hidden; padding-top: 8px;">' +
                pageWatermarkHtml +
                '<div style="position: relative; z-index: 1;">' +
                  headerHtml +
                  '<p style="font-size: 15px; font-weight: 700; color: #232D1E; border-bottom: 1.5px solid #C5A059; display: inline-block; padding-bottom: 2px; margin: 0 0 10px 0;">Your inclusive price</p>' +
                  '<table style="width: 100%; border-collapse: collapse; margin-bottom: 14px;">' +
                    '<tbody>' +
                      priceRowsHtml +
                      '<tr><td colspan="2" style="padding: 4px 0;"></td></tr>' +
                      '<tr style="border-top: 1px solid #DFD7C5;"><td style="padding: 5px 0;">Sub Total</td><td style="padding: 5px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(subTotal) + '</td></tr>' +
                      '<tr><td style="padding: 4px 0;">' + (quoteVatRate ? 'VAT (' + quoteVatRate + '%)' : 'VAT (No VAT)') + '</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(vatAmount) + '</td></tr>' +
                      '<tr style="background: #FAF8F3; border-top: 2px solid #232D1E; border-bottom: 2px solid #232D1E;"><td style="padding: 8px 6px; font-weight: 700; color: #232D1E;">' + (quoteVatRate ? 'Total Price including VAT (' + quoteVatRate + '%)' : 'Total Price (No VAT)') + '</td><td style="padding: 8px 6px; text-align: right; font-weight: 700; color: #232D1E; font-variant-numeric: tabular-nums;">' + formatGBPExact(grandTotal) + '</td></tr>' +
                      (stageRowsHtml ? '<tr><td colspan="2" style="padding: 8px 0;"></td></tr>' + stageRowsHtml : '') +
                      (weeksText ? '<tr><td colspan="2" style="padding: 6px 0;"></td></tr><tr style="border-top: 1px solid #EFE9DC;"><td style="padding: 5px 0; font-weight: 600;">Estimated time for completion of work (weeks)</td><td style="padding: 5px 0; text-align: right; font-weight: 700; color: #232D1E;">' + escapeHtml(weeksText) + '</td></tr>' : '') +
                    '</tbody>' +
                  '</table>' +

                  '<div style="margin-top: 18px; break-inside: avoid; page-break-inside: avoid;">' +
                    '<p style="font-weight: 700; color: #232D1E; margin: 0 0 10px 0;">What do I do next?</p>' +
                    '<p style="margin: 0 0 10px 0; line-height: 1.5;">If you are happy to proceed, simply register your acceptance via email, telephone, or digital signature and we shall secure your start date.</p>' +
                    '<p style="margin: 0 0 10px 0; line-height: 1.5;">We shall send you an invoice for your deposit as well as a contract giving your start date and stage payments if needed.</p>' +
                    '<p style="margin: 0 0 10px 0; line-height: 1.5;">Remember your job reference number is <strong>' + escapeHtml(refText) + '</strong>, and all quotes are valid for 30 days.</p>' +
                  '</div>' +

                  (q.notes ? '<div style="margin-top: 12px; font-size: 12px; color: #374151; white-space: pre-line; line-height: 1.45;">' + escapeHtml(q.notes) + '</div>' : '') +

                  signatureBlockHtml +
                  footerHtml +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>'
        );
      }

      // ---- Branded invoices -------------------------------------------
      // Invoice numbers are <project number>-INV<3-digit sequence>,
      // e.g. OTI-700201-INV001, then INV002, counting up per job. The sequence lives
      // in proj.invoiceCounter and is only ever advanced inside the
      // same Firestore transaction that adds the invoice document, so
      // concurrent portals cannot issue duplicate numbers and
      // re-issuing the same stage/variation is idempotent (same
      // invoiceKey -> existing invoice returned, counter untouched).
      // Due date is the day the invoice is issued. Payment details
      // come from settings/bankDetails at preview time (signed-in
      // read) and are never stored on the invoice or hard-coded.
      function invoiceJobNumber(proj) {
        var raw = String((proj && (proj.ref || proj.jobNumber || proj.id)) || 'OTI');
        var clean = raw.toUpperCase().replace(/[^A-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
        return clean || 'OTI';
      }
      function invoiceNumberFor(jobNumber, seq) {
        var n = String(Math.max(1, parseInt(seq, 10) || 1));
        while (n.length < 3) n = '0' + n;
        return jobNumber + '-INV' + n;
      }
      function isInvoiceDocument(doc) {
        return !!doc && (doc.invoice === true || doc.kind === 'invoice'
          || !!doc.invoiceNumber || !!doc.invoiceStageKey
          || (doc.category === 'Valuations & Invoices' && /^INV-/i.test(String(doc.ref || ''))));
      }
      // Sequence of a correctly-numbered invoice, or 0. Legacy
      // random refs (INV-2499) and the short-lived INV-<job>-001
      // format deliberately do NOT parse: healing the counter from
      // INV-5092 made the next invoice 5093 instead of INV001.
      function invoiceSeqOf(doc, jobNumber) {
        var num = String((doc && (doc.invoiceNumber || doc.ref)) || '');
        var m = num.match(/-INV(\d{3,})$/i);
        if (!m) return 0;
        if (jobNumber && num.slice(0, num.length - m[0].length).toUpperCase() !== String(jobNumber).toUpperCase()) return 0;
        return parseInt(m[1], 10) || 0;
      }
      // Renumber legacy/wrong-format invoices to
      // <project>-INV001, INV002... in issued order (oldest first),
      // updating the document, its payment ref and chat messages.
      // Correctly numbered invoices keep their number (gaps left by
      // deleted invoices stay). Returns true if anything changed.
      function normaliseInvoiceNumbers(data) {
        if (!data || !Array.isArray(data.documents)) return false;
        var jobNumber = invoiceJobNumber(data);
        var invoices = [];
        data.documents.forEach(function (d, idx) {
          if (isInvoiceDocument(d)) invoices.push({ doc: d, idx: idx });
        });
        if (!invoices.length) {
          // No invoices: a stale counter (healed from a legacy
          // random ref) must not skip INV001 on first issue.
          if (parseInt(data.invoiceCounter, 10)) { data.invoiceCounter = 0; return true; }
          return false;
        }
        var used = {};
        invoices.forEach(function (it) {
          var seq = invoiceSeqOf(it.doc, jobNumber);
          if (seq && !used[seq]) { it.seq = seq; used[seq] = true; }
        });
        // Oldest first: issuedDate, then reverse document order
        // (new invoices are unshifted, so later = older).
        var legacy = invoices.filter(function (it) { return !it.seq; }).sort(function (a, b) {
          var da = String(a.doc.issuedDate || ''), db = String(b.doc.issuedDate || '');
          if (da && db && da !== db) return da < db ? -1 : 1;
          return b.idx - a.idx;
        });
        var next = 1;
        legacy.forEach(function (it) {
          while (used[next]) next += 1;
          it.seq = next; used[next] = true; next += 1;
        });
        var changed = false;
        var renames = [];
        invoices.forEach(function (it) {
          var num = invoiceNumberFor(jobNumber, it.seq);
          var old = String(it.doc.invoiceNumber || it.doc.ref || '');
          if (old !== num || it.doc.invoiceSeq !== it.seq || it.doc.jobNumber !== jobNumber) changed = true;
          if (old && old !== num) renames.push({ old: old, num: num, doc: it.doc });
          it.doc.invoice = true;
          it.doc.kind = 'invoice';
          it.doc.invoiceNumber = num;
          it.doc.invoiceSeq = it.seq;
          it.doc.jobNumber = jobNumber;
          it.doc.ref = num;
          if (it.doc.title && old && it.doc.title.indexOf(old) !== -1) {
            it.doc.title = it.doc.title.split(old).join(num);
          } else if (!it.doc.title) {
            it.doc.title = 'Invoice_' + num + '.pdf';
          }
          if (it.doc.summary && old) it.doc.summary = it.doc.summary.split(old).join(num);
        });
        var maxSeq = 0;
        invoices.forEach(function (it) { if (it.seq > maxSeq) maxSeq = it.seq; });
        if ((parseInt(data.invoiceCounter, 10) || 0) !== maxSeq) {
          // Only ever raise past issued numbers; never let a legacy
          // counter (e.g. 5092) survive, and never reuse a number.
          if ((parseInt(data.invoiceCounter, 10) || 0) > maxSeq && legacy.length) {
            data.invoiceCounter = maxSeq; changed = true;
          } else if ((parseInt(data.invoiceCounter, 10) || 0) < maxSeq) {
            data.invoiceCounter = maxSeq; changed = true;
          }
        }
        if (renames.length) {
          (Array.isArray(data.payments) ? data.payments : []).forEach(function (pay) {
            if (!pay) return;
            renames.forEach(function (r) {
              var stageMatch = r.doc.invoiceStageKey && pay.stage &&
                r.doc.invoiceStageKey.split(':').slice(1).join(':') === String(pay.stage).trim().toLowerCase();
              if (pay.ref === r.old || pay.invoiceNumber === r.old || stageMatch) {
                pay.ref = r.num; pay.invoiceNumber = r.num; changed = true;
              }
            });
          });
          (Array.isArray(data.messages) ? data.messages : []).forEach(function (m) {
            if (!m || !m.text) return;
            renames.forEach(function (r) {
              if (m.text.indexOf(r.old) !== -1) { m.text = m.text.split(r.old).join(r.num); changed = true; }
            });
          });
        }
        // Unissued stage payments must not carry a legacy random
        // invoice ref: the number is only allocated on issue.
        (Array.isArray(data.payments) ? data.payments : []).forEach(function (pay) {
          if (pay && pay.ref && /^INV-\d+$/i.test(String(pay.ref)) &&
              !invoices.some(function (it) { return it.doc.invoiceNumber === pay.ref; })) {
            pay.ref = ''; changed = true;
          }
        });
        return changed;
      }
      function invoiceDateLabel(iso) {
        var d = iso ? new Date(iso + 'T12:00:00') : new Date();
        if (isNaN(d.getTime())) d = new Date();
        return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
      }
      // Mutates `data` (a project object or a transaction's copy of
      // one). Returns { issued, entry } — issued:false when the
      // invoice already exists or was deleted (tombstoned).
      function applyInvoiceToProjectData(data, spec) {
        if (!data || !spec || !spec.key) return { issued: false, entry: null };
        if (!Array.isArray(data.documents)) data.documents = [];
        if (!Array.isArray(data.messages)) data.messages = [];
        if (!Array.isArray(data.payments)) data.payments = [];
        normaliseInvoiceNumbers(data);
        var docId = 'inv-doc-' + String(spec.key).replace(/[^a-zA-Z0-9]+/g, '-');
        var existing = data.documents.find(function (d) {
          return d && (d.id === docId || d.invoiceKey === spec.key
            || (spec.invoiceStageKey && d.invoiceStageKey === spec.invoiceStageKey)
            || (spec.variationId && d.variationId === spec.variationId && isInvoiceDocument(d)));
        });
        if (existing) return { issued: false, entry: existing };
        if (isDocumentTombstoned(data.deletedDocumentIds, { id: docId, invoiceStageKey: spec.invoiceStageKey || '' })) {
          return { issued: false, entry: null, tombstoned: true };
        }
        var seq = 0;
        data.documents.forEach(function (d) {
          var s2 = invoiceSeqOf(d, invoiceJobNumber(data));
          if (s2 > seq) seq = s2;
        });
        // Counter only counts if it is in step with issued numbers
        // (a deleted top invoice must not have its number reused);
        // a legacy counter far ahead of them is ignored.
        var counter = parseInt(data.invoiceCounter, 10) || 0;
        if (counter > seq && counter <= seq + 1) seq = counter;
        seq += 1;
        data.invoiceCounter = seq;
        var jobNumber = invoiceJobNumber(data);
        var invoiceNumber = invoiceNumberFor(jobNumber, seq);
        var issuedIso = new Date().toISOString().slice(0, 10);
        var issuedLabel = invoiceDateLabel(issuedIso);
        var net = Math.round((Number(spec.netAmount) || 0) * 100) / 100;
        var vat = Math.round((Number(spec.vatAmount) || 0) * 100) / 100;
        var gross = Math.round((Number(spec.grossAmount) || (net + vat)) * 100) / 100;
        var entry = {
          id: docId,
          invoice: true,
          kind: 'invoice',
          invoiceKey: spec.key,
          invoiceStageKey: spec.invoiceStageKey || '',
          variationId: spec.variationId || '',
          invoiceNumber: invoiceNumber,
          invoiceSeq: seq,
          jobNumber: jobNumber,
          title: 'Invoice_' + invoiceNumber + '.pdf',
          category: 'Valuations & Invoices',
          date: issuedLabel,
          issuedDate: issuedIso,
          dueDate: issuedIso,
          size: '145 KB',
          status: 'Due Now',
          ref: invoiceNumber,
          description: spec.description || spec.stageLabel || 'Stage payment',
          stageLabel: spec.stageLabel || '',
          clientName: data.clientName || '',
          siteAddress: [data.address, data.postcode].filter(Boolean).join(', '),
          netAmount: net,
          vatAmount: vat,
          grossAmount: gross,
          vatRate: normaliseVatRate(spec.vatRate !== undefined ? spec.vatRate : data.vatRate, 20),
          summary: 'Invoice ' + invoiceNumber + ' for "' + (spec.description || spec.stageLabel || 'Stage payment') + '" at ' + (data.address || data.title || '') + '. Due ' + issuedLabel + '. Please pay via BACS using reference ' + invoiceNumber + '.',
          financials: 'Net: ' + formatGBPExact(net) + ' • VAT: ' + formatGBPExact(vat) + ' • Total Due: ' + formatGBPExact(gross)
        };
        data.documents.unshift(entry);
        var pay = null;
        if (spec.paymentId) pay = data.payments.find(function (p) { return p && p.id === spec.paymentId; });
        if (!pay && spec.addPayment) {
          pay = {
            id: 'pay-' + String(spec.key).replace(/[^a-zA-Z0-9]+/g, '-'),
            stage: spec.stageLabel || spec.description || 'Variation',
            status: 'Due Now',
            netAmount: net, vatAmount: vat, grossAmount: gross
          };
          if (!data.payments.some(function (p) { return p && p.id === pay.id; })) data.payments.push(pay);
          else pay = data.payments.find(function (p) { return p && p.id === pay.id; });
        }
        if (pay) {
          pay.ref = invoiceNumber;
          pay.invoiceNumber = invoiceNumber;
          pay.invoiceDueDate = issuedIso;
          pay.dueDate = issuedLabel;
          if (pay.status !== 'Paid') pay.status = 'Due Now';
        }
        var msgId = 'm-inv-' + String(spec.key).replace(/[^a-zA-Z0-9]+/g, '-');
        if (!data.messages.some(function (m) { return m && m.id === msgId; })) {
          data.messages.push({
            kind: 'financial', visibility: 'owner-client',
            id: msgId,
            sender: 'builder',
            senderName: 'Chris (Owner)',
            text: 'Invoice ' + invoiceNumber + ' issued for ' + entry.description + ' (' + formatGBPExact(gross) + '). Due ' + issuedLabel + '. Please open the Documents tab to preview or print it and arrange BACS payment using reference ' + invoiceNumber + '.',
            time: getNowTime24()
          });
        }
        return { issued: true, entry: entry };
      }
      // Local allocation for a project not yet in Firestore (creation).
      function allocateInvoiceLocal(proj, spec) {
        return applyInvoiceToProjectData(proj, spec);
      }
      // Transactional issue against the live project document: the
      // counter, invoice document, payment ref/due date and chat
      // message all land atomically.
      function issueInvoice(projectId, spec) {
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          var local = projects[projectId] ? applyInvoiceToProjectData(projects[projectId], spec) : { issued: false, entry: null };
          return Promise.resolve({ savedToFirestore: false, issued: local.issued, entry: local.entry });
        }
        var ref = firebaseState.db.collection('projects').doc(projectId);
        var result = { issued: false, entry: null };
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) throw new Error('Project not found in Firestore.');
            var data = snap.data() || {};
            var before = JSON.stringify([data.documents, data.messages, data.payments, data.invoiceCounter]);
            result = applyInvoiceToProjectData(data, spec);
            if (!result.issued && JSON.stringify([data.documents, data.messages, data.payments, data.invoiceCounter]) === before) return;
            tx.update(ref, {
              documents: data.documents,
              messages: data.messages,
              payments: data.payments,
              invoiceCounter: data.invoiceCounter,
              updatedAt: new Date().toISOString()
            });
            result._data = data;
          });
        }).then(function () {
          if (result._data && projects[projectId]) {
            projects[projectId].documents = result._data.documents;
            projects[projectId].messages = result._data.messages;
            projects[projectId].payments = result._data.payments;
            projects[projectId].invoiceCounter = result._data.invoiceCounter;
          }
          delete result._data;
          return { savedToFirestore: true, issued: result.issued, entry: result.entry };
        }).catch(function (err) {
          console.warn('Invoice issue error:', err);
          return { savedToFirestore: false, issued: false, entry: null, error: err };
        });
      }
      // Owner-load backfill: renumber legacy invoices in place
      // transactionally, without issuing anything new.
      var invoiceRenumberInFlight = {};
      function renumberProjectInvoices(projectId) {
        var proj = projects[projectId];
        if (!proj || invoiceRenumberInFlight[projectId]) return Promise.resolve(false);
        var probe = JSON.parse(JSON.stringify({
          ref: proj.ref, jobNumber: proj.jobNumber, id: proj.id,
          documents: proj.documents || [], payments: proj.payments || [],
          messages: proj.messages || [], invoiceCounter: proj.invoiceCounter
        }));
        if (!normaliseInvoiceNumbers(probe)) return Promise.resolve(false);
        if (!firebaseState.db || !firebaseState.configured || !firebaseState.user) {
          normaliseInvoiceNumbers(proj);
          return Promise.resolve(true);
        }
        invoiceRenumberInFlight[projectId] = true;
        var ref = firebaseState.db.collection('projects').doc(projectId);
        var data = null;
        return firebaseState.db.runTransaction(function (tx) {
          return tx.get(ref).then(function (snap) {
            if (!snap.exists) return;
            data = snap.data() || {};
            if (!normaliseInvoiceNumbers(data)) { data = null; return; }
            tx.update(ref, {
              documents: data.documents, messages: data.messages,
              payments: data.payments, invoiceCounter: data.invoiceCounter,
              updatedAt: new Date().toISOString()
            });
          });
        }).then(function () {
          delete invoiceRenumberInFlight[projectId];
          if (data && projects[projectId]) {
            projects[projectId].documents = data.documents;
            projects[projectId].messages = data.messages;
            projects[projectId].payments = data.payments;
            projects[projectId].invoiceCounter = data.invoiceCounter;
          }
          return !!data;
        }).catch(function (err) {
          delete invoiceRenumberInFlight[projectId];
          console.warn('Invoice renumber error:', err);
          return false;
        });
      }
      function renderBrandedInvoiceHtml(doc, proj, bankDetails) {
        if (!doc) return '';
        var invoiceNumber = doc.invoiceNumber || doc.ref || '';
        var jobNumber = doc.jobNumber || invoiceJobNumber(proj);
        var issuedLabel = invoiceDateLabel(doc.issuedDate || doc.dueDate);
        var dueLabel = invoiceDateLabel(doc.dueDate || doc.issuedDate);
        var net = Number(doc.netAmount) || 0;
        var vat = Number(doc.vatAmount) || 0;
        var gross = Number(doc.grossAmount) || (net + vat);
        var rate = normaliseVatRate(doc.vatRate !== undefined ? doc.vatRate : (proj && proj.vatRate), 20);
        var clientName = doc.clientName || (proj && proj.clientName) || '';
        var siteAddress = doc.siteAddress || (proj ? [proj.address, proj.postcode].filter(Boolean).join(', ') : '');
        var paymentHtml = bankDetails
          ? '<p style="margin: 2px 0;">Account Name: <strong>' + escapeHtml(bankDetails.accountName) + '</strong></p>' +
            '<p style="margin: 2px 0;">Sort Code: <strong>' + escapeHtml(bankDetails.sortCode) + '</strong> &bull; Account Number: <strong>' + escapeHtml(bankDetails.accountNumber) + '</strong></p>' +
            '<p style="margin: 2px 0;">Payment Reference: <strong>' + escapeHtml(invoiceNumber) + '</strong></p>'
          : '<p style="margin: 2px 0;">Please contact us for payment details, quoting reference <strong>' + escapeHtml(invoiceNumber) + '</strong>.</p>';
        return (
          '<div class="oti-invoice-doc" style="position: relative; font-family: Georgia, \'Times New Roman\', serif; color: #111827; font-size: 13.5px; background: #fff; padding: 8px 4px;">' +
            '<div style="display: flex; flex-direction: column; align-items: center; text-align: center; margin-bottom: 18px; padding-bottom: 12px; border-bottom: 2px solid #232D1E; box-shadow: 0 3px 0 0 #fff, 0 4.5px 0 0 #C5A059;">' +
              '<h1 style="font-family: Georgia, \'Times New Roman\', serif; font-size: 26px; font-weight: 600; letter-spacing: 0.08em; color: #232D1E; margin: 0;">OLIVE TREE INTERIORS</h1>' +
              '<p style="font-family: Inter, system-ui, sans-serif; font-size: 9.5px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: #8A6D3B; margin: 4px 0 0 0;">Bespoke Residential Construction &amp; Interiors</p>' +
            '</div>' +
            '<p style="font-size: 18px; font-weight: 700; color: #232D1E; border-bottom: 1.5px solid #C5A059; display: inline-block; padding-bottom: 2px; margin: 0 0 14px 0;">Invoice</p>' +
            '<div style="margin-bottom: 16px; padding: 10px 14px; background: #FAF8F3; border: 1px solid #DFD7C5; border-left: 4px solid #232D1E; border-radius: 4px; line-height: 1.55;">' +
              '<p style="margin: 0; color: #232D1E;">Invoice Number: <strong>' + escapeHtml(invoiceNumber) + '</strong></p>' +
              '<p style="margin: 0;">Job Number: <strong>' + escapeHtml(jobNumber) + '</strong></p>' +
              '<p style="margin: 0;">Date Issued: ' + escapeHtml(issuedLabel) + ' &bull; Due Date: <strong>' + escapeHtml(dueLabel) + '</strong></p>' +
              (clientName ? '<p style="margin: 0;">Client: ' + escapeHtml(clientName) + '</p>' : '') +
              (siteAddress ? '<p style="margin: 0;">Site Address: ' + escapeHtml(siteAddress) + '</p>' : '') +
            '</div>' +
            '<table style="width: 100%; border-collapse: collapse; margin-bottom: 14px;">' +
              '<thead><tr style="border-bottom: 2px solid #232D1E;">' +
                '<th style="padding: 6px 0; text-align: left; color: #232D1E;">Description</th>' +
                '<th style="padding: 6px 0; text-align: right; color: #232D1E;">Amount</th>' +
              '</tr></thead>' +
              '<tbody>' +
                '<tr><td style="padding: 8px 0;">' + escapeHtml(doc.description || doc.stageLabel || doc.summary || 'Stage payment') + '</td>' +
                '<td style="padding: 8px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(net) + '</td></tr>' +
                '<tr style="border-top: 1px solid #DFD7C5;"><td style="padding: 5px 0;">Sub Total</td><td style="padding: 5px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(net) + '</td></tr>' +
                '<tr><td style="padding: 4px 0;">' + (rate ? 'VAT (' + rate + '%)' : 'VAT (No VAT)') + '</td><td style="padding: 4px 0; text-align: right; font-variant-numeric: tabular-nums;">' + formatGBPExact(vat) + '</td></tr>' +
                '<tr style="background: #FAF8F3; border-top: 2px solid #232D1E; border-bottom: 2px solid #232D1E;"><td style="padding: 8px 6px; font-weight: 700; color: #232D1E;">Total Due</td><td style="padding: 8px 6px; text-align: right; font-weight: 700; color: #232D1E; font-variant-numeric: tabular-nums;">' + formatGBPExact(gross) + '</td></tr>' +
              '</tbody>' +
            '</table>' +
            '<div style="margin-top: 18px; padding: 12px 14px; background: #FAF8F3; border: 1px solid #DFD7C5; border-radius: 4px; line-height: 1.55; break-inside: avoid; page-break-inside: avoid;">' +
              '<p style="font-weight: 700; color: #232D1E; margin: 0 0 6px 0;">Payment Details</p>' +
              '<p style="margin: 2px 0;">Please pay by BACS on or before the due date above.</p>' +
              paymentHtml +
            '</div>' +
            '<p style="margin: 20px 0 6px 0;">Yours Sincerely</p>' +
            '<p style="margin: 0; font-style: italic; font-size: 17px; color: #232D1E;">Olive Tree Interiors</p>' +
            '<div style="margin-top: 28px; padding-top: 10px; border-top: 1.5px solid #C5A059; text-align: center; font-size: 10px; line-height: 1.5; color: #3D4735; letter-spacing: 0.03em;">' +
              '<strong style="color: #232D1E;">COMPANY ADDRESS:</strong> H &amp; HR GROUP LTD T/A OLIVE TREE INTERIORS<br/>' +
              '24 WEST STREET, CROMER, NORFOLK, NR27 9DS &bull; TEL: 07777 523987<br/>' +
              'EMAIL: ENQUIRIES@OTINTERIORS.CO.UK &bull; WEB: WWW.OTINTERIORS.CO.UK<br/>' +
              'COMPANY NUMBER: 17108680' +
            '</div>' +
          '</div>'
        );
      }
      // Standalone preview/print window (owner portal). Bank details
      // are fetched signed-in and only rendered into the invoice.
      function openInvoicePreview(doc, proj) {
        var win = window.open('', '_blank');
        if (!win) { showToast('Please allow pop-ups to preview the invoice.', 'info'); return; }
        var title = 'Invoice ' + (doc.invoiceNumber || doc.ref || '');
        win.document.write('<!DOCTYPE html><html><head><title>' + escapeHtml(title) + '</title></head><body style="margin:24px;background:#fff;">' +
          '<div class="no-print" style="text-align:right;margin-bottom:12px;"><button onclick="window.print()" style="padding:8px 16px;border-radius:8px;border:0;background:#232D1E;color:#fff;font-weight:700;cursor:pointer;">Print / Save PDF</button></div>' +
          '<div id="oti-invoice-sheet">' + renderBrandedInvoiceHtml(doc, proj, null) + '</div>' +
          '<style>@media print{.no-print{display:none!important}body{margin:0!important}}</style></body></html>');
        win.document.close();
        loadBankDetails().then(function (bd) {
          if (!bd || win.closed) return;
          var sheet = win.document.getElementById('oti-invoice-sheet');
          if (sheet) sheet.innerHTML = renderBrandedInvoiceHtml(doc, proj, bd);
        });
      }

      // Owner document preview: every document on a project can be
      // opened from the owner console, not just removed. Invoices
      // render branded; uploaded files open directly; other records
      // show their summary/financials in a print-ready sheet.
      function openDocumentPreview(doc, proj) {
        if (!doc) return;
        if (isInvoiceDocument(doc)) { openInvoicePreview(doc, proj); return; }
        if (doc.fileUrl) { window.open(doc.fileUrl, '_blank', 'noopener'); return; }
        var win = window.open('', '_blank');
        if (!win) { showToast('Please allow pop-ups to preview the document.', 'info'); return; }
        win.document.write('<!DOCTYPE html><html><head><title>' + escapeHtml(doc.title || 'Document') + '</title></head><body style="margin:24px;background:#fff;font-family:Georgia,serif;color:#111827;">' +
          '<div class="no-print" style="text-align:right;margin-bottom:12px;"><button onclick="window.print()" style="padding:8px 16px;border-radius:8px;border:0;background:#232D1E;color:#fff;font-weight:700;cursor:pointer;">Print / Save PDF</button></div>' +
          '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;margin-bottom:18px;padding-bottom:12px;border-bottom:2px solid #232D1E;box-shadow:0 3px 0 0 #fff,0 4.5px 0 0 #C5A059;">' +
            '<h1 style="font-size:26px;font-weight:600;letter-spacing:0.08em;color:#232D1E;margin:0;">OLIVE TREE INTERIORS</h1>' +
            '<p style="font-family:Inter,system-ui,sans-serif;font-size:9.5px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#8A6D3B;margin:4px 0 0 0;">Bespoke Residential Construction &amp; Interiors</p></div>' +
          '<p style="font-size:16px;font-weight:700;color:#232D1E;margin:0 0 6px 0;">' + escapeHtml(doc.title || 'Document') + '</p>' +
          '<p style="font-size:12px;color:#475569;margin:0 0 14px 0;">' + escapeHtml([doc.category, doc.date, doc.status, doc.ref ? 'Ref: ' + doc.ref : ''].filter(Boolean).join(' \u2022 ')) + '</p>' +
          (proj ? '<p style="margin:0 0 10px 0;">Client: <strong>' + escapeHtml(clientDisplayName(proj)) + '</strong><br/>Site Address: ' + escapeHtml([proj.address, proj.postcode].filter(Boolean).join(', ')) + '</p>' : '') +
          (doc.summary ? '<p style="line-height:1.55;">' + escapeHtml(doc.summary) + '</p>' : '') +
          (doc.financials ? '<div style="margin-top:14px;padding:12px 14px;background:#FAF8F3;border:1px solid #DFD7C5;border-radius:4px;line-height:1.55;">' + escapeHtml(doc.financials) + '</div>' : '') +
          (doc.signatureImage ? '<div style="margin-top:14px;"><p style="font-weight:700;color:#232D1E;">Client Digital Sign-Off</p><img src="' + escapeHtml(doc.signatureImage) + '" alt="Client Signature" style="height:64px;max-width:260px;object-fit:contain;border:1px solid #DFD7C5;padding:4px;background:#fff;"/><p style="font-size:12px;">' + escapeHtml([doc.signedBy ? 'Signed by ' + doc.signedBy : '', doc.signedAt || ''].filter(Boolean).join(' \u2022 ')) + '</p></div>' : '') +
          '<style>@media print{.no-print{display:none!important}body{margin:0!important}}</style></body></html>');
        win.document.close();
      }

      function downloadQuotePdf(element, quoteObj) {
        var refText = (quoteObj && (quoteObj.ref || quoteObj.id)) ? String(quoteObj.ref || quoteObj.id) : 'Olive-Tree-Interiors-Quote';
        var safeName = refText.replace(/[^a-zA-Z0-9_-]+/g, '_') + '.pdf';
        if (!element) {
          window.print();
          return;
        }
        if (typeof global.html2pdf === 'function') {
          try {
            showToast('Preparing PDF ' + safeName + '...', 'info');
          } catch (e) {}
          var opt = {
            margin: [10, 10, 12, 10],
            filename: safeName,
            image: { type: 'jpeg', quality: 0.96 },
            html2canvas: { scale: 2, useCORS: true, allowTaint: true, backgroundColor: '#ffffff', scrollY: 0 },
            jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
            pagebreak: { mode: ['css', 'legacy'] }
          };
          var imgs = Array.prototype.slice.call(element.querySelectorAll('img'));
          var ready = Promise.all(imgs.map(function (im) {
            if (!im.getAttribute('src') || (im.complete && im.naturalWidth > 0)) return Promise.resolve();
            return new Promise(function (res) {
              im.addEventListener('load', res, { once: true });
              im.addEventListener('error', res, { once: true });
              setTimeout(res, 1500);
            });
          }));
          return ready.then(function () {
            return global.html2pdf().set(opt).from(element).save();
          }).then(function () {
            try {
              showToast('Saved PDF: ' + safeName, 'success');
            } catch (e) {}
          }).catch(function (err) {
            console.warn('html2pdf failed, falling back to print:', err);
            window.print();
          });
        }
        window.print();
      }

      // Project VAT rate: 0, 5 or 20 (%). Projects saved before the
      // vatRate field existed have no vatRate and were always charged
      // at 20%, so a missing/invalid project rate defaults to 20 and
      // their totals are unchanged. Quotes historically defaulted to
      // 0% in the quote editor, so quote callers pass fallback 0.
      function normaliseVatRate(value, fallback) {
        var fb = (fallback === 0 || fallback === 5 || fallback === 20) ? fallback : 20;
        if (value === undefined || value === null || value === '') return fb;
        var n = Number(value);
        return (n === 0 || n === 5 || n === 20) ? n : fb;
      }

      function getProjectVatRate(proj) {
        return normaliseVatRate(proj ? proj.vatRate : undefined, 20);
      }

      // rateOrProj may be a project object or an already-normalised rate.
      function resolveVatRate(rateOrProj) {
        if (rateOrProj && typeof rateOrProj === 'object') return getProjectVatRate(rateOrProj);
        return normaliseVatRate(rateOrProj, 20);
      }

      function vatFromNet(net, rateOrProj, wholePounds) {
        var rate = resolveVatRate(rateOrProj);
        var vat = (Number(net) || 0) * rate / 100;
        return wholePounds ? Math.round(vat) : Math.round(vat * 100) / 100;
      }

      function grossFromNet(net, rateOrProj, wholePounds) {
        var rate = resolveVatRate(rateOrProj);
        var gross = (Number(net) || 0) * (1 + rate / 100);
        return wholePounds ? Math.round(gross) : Math.round(gross * 100) / 100;
      }

      // Suffix for a gross figure, e.g. " inc. VAT (20%)" / " (No VAT)".
      function vatSuffix(rateOrProj) {
        var rate = resolveVatRate(rateOrProj);
        return rate === 0 ? ' (No VAT)' : ' inc. VAT (' + rate + '%)';
      }

      // Label for a VAT breakdown line, e.g. "UK VAT (5%)" / "No VAT".
      function vatLabel(rateOrProj) {
        var rate = resolveVatRate(rateOrProj);
        return rate === 0 ? 'No VAT' : 'UK VAT (' + rate + '%)';
      }

      function getContractTotals(proj) {
        if (!proj) return { approvedVarsNet: 0, totalNet: 0, totalGross: 0, vatRate: 20 };
        var vatRate = getProjectVatRate(proj);
        var approvedVarsNet = (proj.variations || [])
          .filter(function (v) { return v.status === 'Approved'; })
          .reduce(function (sum, v) { return sum + Number(v.netAmount || 0); }, 0);
        var totalNet = Number(proj.baseContractNet || 0) + approvedVarsNet;
        var totalGross = grossFromNet(totalNet, vatRate, true);
        return {
          approvedVarsNet: approvedVarsNet,
          totalNet: totalNet,
          totalGross: totalGross,
          vatRate: vatRate
        };
      }

      function getNowTime24() {
        var now = new Date();
        var hh = String(now.getHours()).padStart(2, '0');
        var mm = String(now.getMinutes()).padStart(2, '0');
        return hh + ':' + mm;
      }

      function formatUKDate(dateInput) {
        if (!dateInput) return '';
        var str = String(dateInput).trim();
        var d = /^\d{4}-\d{2}-\d{2}$/.test(str) ? new Date(str + 'T12:00:00') : new Date(str);
        if (isNaN(d.getTime())) return str;
        return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
      }

      function escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function showToast(message, variant, durationMs, onClick) {
        var container = document.getElementById('toast-container');
        if (!container) return;
        var toast = document.createElement('div');
        var borderClass = variant === 'success' ? 'border-emerald-500/60' : 'border-amber-500/60';
        var dotClass = variant === 'success' ? 'bg-emerald-400' : 'bg-amber-400';
        toast.className = 'pointer-events-auto bg-slate-900 text-white border ' + borderClass + ' px-4 py-3 rounded-xl shadow-lg text-xs sm:text-sm font-medium flex items-center gap-2.5 transition-opacity duration-200';
        toast.innerHTML = '<span class="w-2 h-2 rounded-full ' + dotClass + ' shrink-0"></span><span>' + escapeHtml(message) + (onClick ? ' <u>Tap to view</u>' : '') + '</span>';
        if (onClick) { toast.style.cursor = 'pointer'; toast.addEventListener('click', function () { if (toast.parentNode) toast.parentNode.removeChild(toast); onClick(); }); }
        container.appendChild(toast);
        setTimeout(function () {
          toast.style.opacity = '0';
          setTimeout(function () {
            if (toast.parentNode) toast.parentNode.removeChild(toast);
          }, 220);
        }, durationMs || 3000);
      }
  function renderSharedHeader() {
    var proj = getCurrentProject();
    var siteLead = getSiteLead(proj);
    var page = global.OTI_PAGE || 'client';

    var headerContext = document.getElementById('header-context-label');
    if (headerContext) {
      if (!proj) {
        headerContext.textContent = page === 'owner'
          ? 'Owner Console (Chris) • Olive Tree Interiors'
          : (page === 'builder' ? 'Site Admin Console • No Projects Yet' : 'Client Portal • No Projects Yet');
      } else if (page === 'client') {
        headerContext.textContent = 'Client Portal • ' + clientDisplayName(proj) + ' (' + proj.postcode + ')';
      } else if (page === 'builder') {
        headerContext.textContent = 'Site Admin Console • ' + proj.address + ', ' + proj.postcode;
      } else {
        headerContext.textContent = 'Owner Console (Chris) • Olive Tree Interiors';
      }
    }

    var headerSiteLead = document.getElementById('header-site-lead');
    if (headerSiteLead) {
      headerSiteLead.innerHTML = 'On Site Today: <strong class="text-slate-700">' + escapeHtml(siteLead.name) + '</strong> (' + escapeHtml(siteLead.title) + ')';
    }
    var headerInitials = document.getElementById('header-site-lead-initials');
    if (headerInitials) headerInitials.textContent = siteLead.initials;
  }

  // Realtime snapshots re-render every portal. Preserve the field the
  // user is typing in (value, focus, caret) so a builder/owner/client
  // update landing mid-typing never wipes or steals their input.
  function withFocusPreserved(fn) {
    var el = document.activeElement;
    var saved = null;
    if (el && el.id && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.type !== 'file' && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'range') {
      saved = { id: el.id, value: el.value, start: null, end: null };
      try { saved.start = el.selectionStart; saved.end = el.selectionEnd; } catch (e) {}
    }
    fn();
    if (saved) {
      var next = document.getElementById(saved.id);
      if (next && next.value !== saved.value) next.value = saved.value;
      if (next && document.activeElement !== next) {
        try { next.focus({ preventScroll: true }); } catch (e) { next.focus(); }
        if (saved.start !== null && next.setSelectionRange) {
          try { next.setSelectionRange(saved.start, saved.end); } catch (e) {}
        }
      }
    }
  }
  function renderAll() {
    withFocusPreserved(function () {
      renderSharedHeader();
      if (typeof global.onOtiRender === 'function') global.onOtiRender();
    });
  }
  function renderOwnerConsole() {
    withFocusPreserved(function () {
      if (typeof global.onOtiOwnerRender === 'function') global.onOtiOwnerRender();
    });
  }

  function switchRole(newRole) {
    if (typeof global.onOtiRoleGuard === 'function') {
      global.onOtiRoleGuard(newRole);
    }
  }

  function updateThemeUI() {
    var isDark = document.documentElement.classList.contains('dark');
    var iconEls = document.querySelectorAll('.theme-icon-label');
    for (var i = 0; i < iconEls.length; i++) {
      iconEls[i].textContent = isDark ? '☀️' : '🌙';
    }
    var txtEl = document.getElementById('theme-btn-text');
    if (txtEl) txtEl.textContent = isDark ? 'Light' : 'Dark';
  }

  var deferredInstallPrompt = null;
  var pwaDismissed = false;

  function initMobileInstallPrompt() {
    if (pwaDismissed) return;
    var isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    var isMobileViewport = window.innerWidth < 1024 || /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
    if (isStandalone || !isMobileViewport) return;

    var banner = document.getElementById('pwa-install-prompt');
    var iosHint = document.getElementById('pwa-ios-hint');
    var actionBtn = document.getElementById('btn-pwa-install-action');
    if (!banner) return;

    var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIos && iosHint) {
      iosHint.classList.remove('hidden');
      if (actionBtn) actionBtn.textContent = 'Got It';
    }
    banner.classList.remove('hidden');
  }

  function initSharedUI() {
    rewritePortalLinks();
    loadPersistedState();
    refreshProjectSelector();

    var projSel = document.getElementById('project-selector');
    if (projSel) {
      projSel.addEventListener('change', function (e) {
        appState.projectId = e.target.value;
        appState.photoFilter = 'All';
        appState.docFilter = 'All';
        renderAll();
        showToast('Loaded project: ' + getCurrentProject().address, 'info');
      });
    }


    var authForm = document.getElementById('auth-email-form');
    if (authForm) {
      authForm.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!firebaseState.auth) return;
        var email = document.getElementById('auth-email-input').value.trim();
        var password = document.getElementById('auth-password-input').value;
        var errBox = document.getElementById('auth-error-msg');
        errBox.classList.add('hidden');

        if (firebaseState.authMode === 'signup') {
          var selectedRole = 'client'; // Builder/owner roles are assigned by the owner only.
          firebaseState.auth.createUserWithEmailAndPassword(email, password).then(function (cred) {
            return firebaseState.db.collection('users').doc(cred.user.uid).set({
              email: email,
              displayName: email.split('@')[0],
              role: selectedRole,
              createdAt: new Date().toISOString()
            }, { merge: true }).then(function () {
              firebaseState.userRole = selectedRole;
              document.getElementById('auth-modal').classList.add('hidden');
              showToast('Account created as ' + (selectedRole === 'builder' ? 'Builder' : 'Client'), 'success');
            });
          }).catch(function (err) {
            errBox.textContent = err.message || 'Sign up failed';
            errBox.classList.remove('hidden');
          });
        } else {
          firebaseState.auth.signInWithEmailAndPassword(email, password).then(function () {
            document.getElementById('auth-modal').classList.add('hidden');
            showToast('Signed in successfully', 'success');
          }).catch(function (err) {
            errBox.textContent = err.message || 'Sign in failed';
            errBox.classList.remove('hidden');
          });
        }
      });
    }

    document.addEventListener('click', function (e) {
      var trigger = e.target.closest('[data-action]');
      if (!trigger) {
        if (e.target.id === 'auth-modal') document.getElementById('auth-modal').classList.add('hidden');
        return;
      }
      var action = trigger.dataset.action;

      if (action === 'toggle-mobile-controls') {
        var drawer = document.getElementById('top-controls-drawer');
        if (drawer) {
          var isHidden = drawer.classList.contains('hidden');
          drawer.classList.toggle('hidden', !isHidden);
          drawer.classList.toggle('flex', isHidden);
        }
      } else if (action === 'toggle-theme') {
        var isNowDark = !document.documentElement.classList.contains('dark');
        document.documentElement.classList.toggle('dark', isNowDark);
        try { window.localStorage.setItem('whb_theme_v1', isNowDark ? 'dark' : 'light'); } catch (err) {}
        updateThemeUI();
        showToast((isNowDark ? 'Dark' : 'Light') + ' mode enabled', 'info');
      } else if (action === 'enable-notifications') {
        togglePhoneNotifications();
      } else if (action === 'open-auth-modal') {
        var notCfg = document.getElementById('auth-not-configured-notice');
        var formBox = document.getElementById('auth-form-container');
        if (firebaseState.configured) { notCfg.classList.add('hidden'); formBox.classList.remove('hidden'); }
        else { notCfg.classList.remove('hidden'); formBox.classList.add('hidden'); }
        document.getElementById('auth-error-msg').classList.add('hidden');
        document.getElementById('auth-modal').classList.remove('hidden');
      } else if (action === 'close-auth-modal') {
        document.getElementById('auth-modal').classList.add('hidden');
      } else if (action === 'switch-auth-mode') {
        firebaseState.authMode = trigger.dataset.mode === 'signup' ? 'signup' : 'signin';
        var isSignup = firebaseState.authMode === 'signup';
        document.getElementById('auth-tab-signin').className = isSignup ? 'py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900' : 'py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs';
        document.getElementById('auth-tab-signup').className = isSignup ? 'py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs' : 'py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900';
        document.getElementById('auth-role-wrapper').classList.toggle('hidden', !isSignup);
        var authPasswordInput = document.getElementById('auth-password-input');
        if (authPasswordInput) authPasswordInput.setAttribute('autocomplete', 'off');
        document.getElementById('auth-submit-btn').textContent = isSignup ? 'Create Account' : 'Sign In with Email';
        document.getElementById('auth-error-msg').classList.add('hidden');
      } else if (action === 'google-signin') {
        if (!firebaseState.auth) return;
        var provider = new window.firebase.auth.GoogleAuthProvider();
        firebaseState.auth.signInWithPopup(provider).then(function () {
          document.getElementById('auth-modal').classList.add('hidden');
          showToast('Signed in with Google', 'success');
        }).catch(function (err) {
          var errBox = document.getElementById('auth-error-msg');
          errBox.textContent = err.message || 'Google sign-in failed';
          errBox.classList.remove('hidden');
        });
      } else if (action === 'sign-out') {
        clearDemoSession();
        // Signing out ends this slot's kept sign-in so a restart
        // does not claim an empty slot ahead of another kept
        // account. The checkbox preference itself is left as the
        // user last set it. Other tabs keep their own accounts.
        setSlotKept(AUTH_SLOT, false);
        releaseSlotHeartbeat(AUTH_SLOT);
        try { window.sessionStorage.removeItem('oti_active_tab_session_v1'); } catch (e) {}
        // Sign out only this tab's auth instance; other tabs keep
        // their own accounts. Return to login in the same slot.
        if (firebaseState.auth && firebaseState.user) {
          firebaseState.auth.signOut().then(function () {
            window.location.href = portalUrl('login.html');
          });
        } else {
          window.location.href = portalUrl('login.html');
        }
      } else if (action === 'reset-demo') {
        showToast('Demo mode has been removed. Manage live projects in Owner Console.', 'info');
      } else if (action === 'trigger-pwa-install') {
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          deferredInstallPrompt.userChoice.then(function (choice) {
            if (choice && choice.outcome === 'accepted') {
              document.getElementById('pwa-install-prompt').classList.add('hidden');
              showToast('Installing Olive Tree Interiors App...', 'success');
            }
            deferredInstallPrompt = null;
          });
        } else {
          var isIosDevice = /iphone|ipad|ipod/i.test(navigator.userAgent);
          if (isIosDevice) {
            var iosHintEl = document.getElementById('pwa-ios-hint');
            if (iosHintEl) iosHintEl.classList.remove('hidden');
            showToast('Tap Share → Add to Home Screen in Safari to install.', 'info');
          } else {
            showToast('Tap your browser menu (⋮) → "Add to Home screen" or "Install app".', 'info');
          }
        }
      } else if (action === 'dismiss-pwa-install') {
        pwaDismissed = true;
        var pwaBanner = document.getElementById('pwa-install-prompt');
        if (pwaBanner) pwaBanner.classList.add('hidden');
      }
    });

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredInstallPrompt = e;
      initMobileInstallPrompt();
    });

    window.addEventListener('appinstalled', function () {
      deferredInstallPrompt = null;
      pwaDismissed = true;
      var banner = document.getElementById('pwa-install-prompt');
      if (banner) banner.classList.add('hidden');
      showToast('Olive Tree Interiors App installed!', 'success');
    });

    window.addEventListener('resize', initMobileInstallPrompt);

    initUniversalImageLightbox();
    updateThemeUI();
    bindNotificationButtons();
    bindNotificationResumeHooks();
    updateNotificationBtnUI();
    initFirebaseIfConfigured();
    initMobileInstallPrompt();
    setTimeout(initMobileInstallPrompt, 400);
  }

  function ensureImageLightbox() {
    var existing = document.getElementById('oti-image-lightbox');
    if (existing) return existing;
    var el = document.createElement('div');
    el.id = 'oti-image-lightbox';
    el.className = 'fixed inset-0 z-[70] hidden bg-slate-950/95 backdrop-blur-sm flex flex-col items-center justify-center p-3 sm:p-6';
    el.innerHTML =
      '<div class="w-full max-w-4xl flex items-center justify-between gap-3 mb-3">' +
        '<p id="oti-lightbox-caption" class="text-xs sm:text-sm font-semibold text-slate-200 truncate">Image Preview</p>' +
        '<button id="oti-lightbox-close" type="button" aria-label="Close image" class="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs sm:text-sm font-bold border border-slate-700 shrink-0">&times; Close</button>' +
      '</div>' +
      '<div class="flex-1 flex items-center justify-center w-full max-w-4xl min-h-0">' +
        '<img id="oti-lightbox-img" src="" alt="Expanded view" class="max-h-[80vh] max-w-full w-auto h-auto rounded-2xl object-contain shadow-2xl border border-slate-800" />' +
      '</div>';
    document.body.appendChild(el);

    el.addEventListener('click', function (ev) {
      if (ev.target === el || ev.target.id === 'oti-lightbox-close') {
        el.classList.add('hidden');
      }
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !el.classList.contains('hidden')) {
        el.classList.add('hidden');
      }
    });
    return el;
  }

  function openImageLightbox(src, caption) {
    if (!src) return;
    var modal = ensureImageLightbox();
    var imgEl = document.getElementById('oti-lightbox-img');
    var capEl = document.getElementById('oti-lightbox-caption');
    if (imgEl) imgEl.src = src;
    if (capEl) capEl.textContent = caption || 'Image Preview';
    modal.classList.remove('hidden');
  }

  function initUniversalImageLightbox() {
    document.addEventListener('click', function (e) {
      var img = e.target.closest('img.site-photo-img, #admin-staged-img');
      if (!img) return;
      // If inside Client Portal gallery button, let the gallery lightbox (with Next/Prev) handle it
      if (img.closest('[data-action="open-photo"]')) return;
      // Avoid hijacking preset selector buttons
      if (img.closest('[data-action="apply-photo-preset"]')) return;
      e.preventDefault();
      openImageLightbox(img.getAttribute('data-full-src') || img.src, img.alt || 'Site Image');
    });
  }

  function attachImageFallbacks() {
    var imgs = document.querySelectorAll('.site-photo-img, #admin-staged-img');
    for (var i = 0; i < imgs.length; i++) {
      if (!imgs[i].closest('[data-action="apply-photo-preset"]')) {
        imgs[i].classList.add('cursor-zoom-in');
      }
      if (!imgs[i].dataset.fallbackBound) {
        imgs[i].dataset.fallbackBound = '1';
        imgs[i].addEventListener('error', function () {
          if (this.src !== FALLBACK_IMAGE_URI) {
            this.src = FALLBACK_IMAGE_URI;
          }
        });
      }
    }
  }

  var weatherCache = {};

  function describeWmoWeatherCode(code) {
    if (code === 0) return 'Clear';
    if (code === 1) return 'Mainly Clear';
    if (code === 2) return 'Partly Cloudy';
    if (code === 3) return 'Overcast';
    if (code === 45 || code === 48) return 'Foggy';
    if (code === 51 || code === 53 || code === 55) return 'Drizzle';
    if (code === 56 || code === 57) return 'Freezing Drizzle';
    if (code === 61) return 'Light Rain';
    if (code === 63) return 'Rain';
    if (code === 65) return 'Heavy Rain';
    if (code === 66 || code === 67) return 'Freezing Rain';
    if (code === 71 || code === 73 || code === 75 || code === 77) return 'Snow';
    if (code === 80 || code === 81 || code === 82) return 'Showers';
    if (code === 85 || code === 86) return 'Snow Showers';
    if (code === 95 || code === 96 || code === 99) return 'Thunderstorm';
    return 'Fair';
  }

  function describeWindSpeedMph(mph) {
    if (mph < 4) return 'Calm';
    if (mph < 10) return 'Light Breeze (' + Math.round(mph) + ' mph)';
    if (mph < 19) return 'Moderate Breeze (' + Math.round(mph) + ' mph)';
    if (mph < 28) return 'Fresh Breeze (' + Math.round(mph) + ' mph)';
    return 'Strong Wind (' + Math.round(mph) + ' mph)';
  }

  function fetchWeatherByPostcode(postcode, forceRefresh) {
    var raw = String(postcode || '').trim().toUpperCase();
    if (!raw) return Promise.reject(new Error('No postcode provided'));

    var cacheKey = raw.replace(/\s+/g, '');
    var cached = weatherCache[cacheKey];
    if (!forceRefresh && cached && (Date.now() - cached.ts) < 15 * 60 * 1000) {
      return Promise.resolve(cached.data);
    }

    var compact = raw.replace(/\s+/g, '');
    var outcode = raw.split(/\s+/)[0] || compact;

    function lookupCoords() {
      function fallbackOpenMeteoGeo() {
        return fetch('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(raw) + '&count=1&countryCode=GB')
          .then(function (r3) {
            if (!r3.ok) throw new Error('Geocoding unavailable');
            return r3.json();
          })
          .then(function (g3) {
            var hit = g3 && Array.isArray(g3.results) && g3.results[0];
            if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
              throw new Error('Postcode not found');
            }
            return { result: { latitude: hit.latitude, longitude: hit.longitude, admin_district: hit.name || raw } };
          });
      }
      return fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(compact))
        .then(function (res) {
          if (res.ok) return res.json();
          return fetch('https://api.postcodes.io/outcodes/' + encodeURIComponent(outcode))
            .then(function (res2) {
              if (res2.ok) return res2.json();
              return fallbackOpenMeteoGeo();
            });
        })
        .catch(function () {
          return fallbackOpenMeteoGeo();
        })
        .then(function (json) {
          var r = json && json.result;
          if (!r || typeof r.latitude !== 'number' || typeof r.longitude !== 'number') {
            throw new Error('Coordinates unavailable for postcode');
          }
          return {
            lat: r.latitude,
            lon: r.longitude,
            locationName: r.admin_district || r.parish || (Array.isArray(r.admin_district) ? r.admin_district[0] : '') || raw
          };
        });
    }

    return lookupCoords().then(function (loc) {
      var wxUrl = 'https://api.open-meteo.com/v1/forecast?latitude=' +
        encodeURIComponent(loc.lat) + '&longitude=' + encodeURIComponent(loc.lon) +
        '&current=temperature_2m,weather_code,wind_speed_10m&wind_speed_unit=mph';
      return fetch(wxUrl).then(function (res) {
        if (!res.ok) throw new Error('Weather service unavailable');
        return res.json();
      }).then(function (wx) {
        var cur = wx && wx.current;
        if (!cur || typeof cur.temperature_2m !== 'number') {
          throw new Error('Weather data unavailable');
        }
        var temp = Math.round(cur.temperature_2m);
        var cond = describeWmoWeatherCode(cur.weather_code);
        var wind = describeWindSpeedMph(typeof cur.wind_speed_10m === 'number' ? cur.wind_speed_10m : 0);
        var weatherText = temp + '°C • ' + cond + ', ' + wind;
        var data = {
          weatherText: weatherText,
          temperatureC: temp,
          condition: cond,
          windMph: Math.round(cur.wind_speed_10m || 0),
          postcode: raw,
          locationName: loc.locationName
        };
        weatherCache[cacheKey] = { ts: Date.now(), data: data };
        return data;
      });
    });
  }

  // Stage snap points: the only percentages a progress slider may
  // rest on, derived from the stages assigned to the project.
  // Equal stages split 0-100 evenly (10 stages: 0,10,...,100).
  // When the project has one stage payment per build stage and
  // their amounts differ, points are weighted by cumulative
  // payment amount (20/30/30/20 -> 0,20,50,80,100), so marking a
  // stage invoice Paid lands exactly on its stage point.
  function paymentAmountValue(pay) {
    if (!pay) return 0;
    var v = Number(pay.netAmount);
    if (!isFinite(v) || v <= 0) v = Number(pay.grossAmount);
    if (!isFinite(v) || v <= 0) v = Number(pay.amount);
    return isFinite(v) && v > 0 ? v : 0;
  }

  function getStageSnapPoints(projOrStages, paymentsOverride) {
    var stages = Array.isArray(projOrStages) ? projOrStages : getProjectStages(projOrStages);
    var n = stages.length || 1;
    var payments = Array.isArray(paymentsOverride)
      ? paymentsOverride
      : (projOrStages && !Array.isArray(projOrStages) && Array.isArray(projOrStages.payments)
        ? projOrStages.payments : null);
    var points = [0];
    var amounts = payments && payments.length === n
      ? payments.map(paymentAmountValue) : null;
    var total = amounts ? amounts.reduce(function (a, b) { return a + b; }, 0) : 0;
    if (amounts && total > 0 && amounts.every(function (a) { return a > 0; })) {
      var cumulative = 0;
      amounts.forEach(function (a) {
        cumulative += a;
        points.push(Math.round((cumulative / total) * 100));
      });
    } else {
      for (var i = 1; i <= n; i++) points.push(Math.round((i / n) * 100));
    }
    points[points.length - 1] = 100;
    // Keep points strictly increasing even after rounding.
    return points.filter(function (p, idx) {
      return idx === 0 || p > points[idx - 1];
    });
  }

  function snapProgressToStage(projOrStages, pct, paymentsOverride) {
    var points = getStageSnapPoints(projOrStages, paymentsOverride);
    var p = normaliseProgress(pct);
    var best = points[0];
    points.forEach(function (point) {
      if (Math.abs(point - p) < Math.abs(best - p) ||
          (Math.abs(point - p) === Math.abs(best - p) && point > best)) {
        best = point;
      }
    });
    return best;
  }

  function getStageForProgress(projOrStages, pct, paymentsOverride) {
    var stages = Array.isArray(projOrStages) ? projOrStages : getProjectStages(projOrStages);
    if (!stages.length) return 1;
    var p = normaliseProgress(pct);
    if (p >= 100) return stages[stages.length - 1].num;
    var points = getStageSnapPoints(projOrStages, paymentsOverride);
    var idx = 0;
    points.forEach(function (point, pointIdx) {
      if (p >= point) idx = pointIdx;
    });
    return stages[Math.min(idx, stages.length - 1)].num;
  }

  // Slider percentage at the start of a stage (stage 1 -> 0,
  // stage 2 of 10 -> 10): the inverse of getStageForProgress.
  function getProgressForStage(projOrStages, stageNum, paymentsOverride) {
    var stages = Array.isArray(projOrStages) ? projOrStages : getProjectStages(projOrStages);
    if (!stages.length) return 0;
    var idx = stages.findIndex(function (s) { return Number(s.num) === Number(stageNum); });
    if (idx < 0) idx = Math.max(0, Math.min(stages.length - 1, (Number(stageNum) || 1) - 1));
    var points = getStageSnapPoints(projOrStages, paymentsOverride);
    return points[Math.min(idx, points.length - 1)];
  }

  // Percentage represented by Paid stage invoices, amount-weighted
  // (count-weighted when amounts are missing). Null when the
  // project has no stage payments to calculate from.
  function getPaidProgress(payments) {
    if (!Array.isArray(payments) || !payments.length) return null;
    var totalAmount = 0;
    var paidAmount = 0;
    var paidCount = 0;
    payments.forEach(function (pay) {
      var amount = paymentAmountValue(pay);
      totalAmount += amount;
      if (pay && pay.status === 'Paid') {
        paidAmount += amount;
        paidCount++;
      }
    });
    if (totalAmount > 0) return Math.round((paidAmount / totalAmount) * 100);
    return Math.round((paidCount / payments.length) * 100);
  }

  function getStageForPayment(projOrStages, payItem, payIdx, totalPayments) {
    var stages = Array.isArray(projOrStages) ? projOrStages : getProjectStages(projOrStages);
    if (!stages.length) return 1;
    var label = String((payItem && payItem.stage) || '').trim();
    if (label) {
      var numMatch = label.match(/\bstage\s*0?(\d+)\b/i) || label.match(/^0?(\d+)\b/);
      if (numMatch) {
        var matchedNum = parseInt(numMatch[1], 10);
        var byNum = stages.find(function (s) { return Number(s.num) === matchedNum; });
        if (byNum) return byNum.num;
      }
      var lowerLabel = label.toLowerCase();
      var byLabel = stages.find(function (s) {
        var sl = String(s.label || '').trim().toLowerCase();
        return sl && (lowerLabel.indexOf(sl) !== -1 || sl.indexOf(lowerLabel) !== -1);
      });
      if (byLabel) return byLabel.num;
    }
    var count = Number(totalPayments) || 1;
    var idx = Math.max(0, Number(payIdx) || 0);
    if (count <= 1) return stages[0].num;
    if (idx >= count - 1) return stages[stages.length - 1].num;
    var mappedIdx = Math.min(stages.length - 1, Math.round((idx / (count - 1)) * (stages.length - 1)));
    return stages[mappedIdx].num;
  }

  global.OTI = {
    getProjects: function () { return projects; },
    setProjects: function (p) { projects = p; },
    getProfiles: function () { return profiles; },
    setProfiles: function (p) { profiles = p; },
    appState: appState,
    firebaseState: firebaseState,
    BUILD_STAGES: BUILD_STAGES,
    VERIFIED_PHOTOS: VERIFIED_PHOTOS,
    PHOTO_PRESETS: PHOTO_PRESETS,
    SITE_LEAD_AUTO_REPLIES: SITE_LEAD_AUTO_REPLIES,
    FALLBACK_IMAGE_URI: FALLBACK_IMAGE_URI,
    getSiteLeadReplyCursor: function () { return siteLeadReplyCursor++; },
    OWNER_DEMO_PIN: OWNER_DEMO_PIN,
    OWNER_EMAILS: OWNER_EMAILS,
    getDefaultProjects: getDefaultProjects,
    getDefaultProfiles: getDefaultProfiles,
    loadPersistedState: loadPersistedState,
    savePersistedState: savePersistedState,
    patchProjectFields: patchProjectFields,
    mutateProjectArray: mutateProjectArray,
    addProjectDocument: addProjectDocument,
    updateProjectDocument: updateProjectDocument,
    deleteProjectDocument: deleteProjectDocument,
    isDocumentTombstoned: isDocumentTombstoned,
    mergeDocumentAdd: mergeDocumentAdd,
    mergeDocumentDelete: mergeDocumentDelete,
    deleteProjectFromFirestore: deleteProjectFromFirestore,
    clearProjectChat: clearProjectChat,
    appendProjectMessage: appendProjectMessage,
    appendQuoteMessage: appendQuoteMessage,
    clearQuoteChat: clearQuoteChat,
    loadPersistedProfiles: loadPersistedProfiles,
    savePersistedProfiles: savePersistedProfiles,
    getCurrentProject: getCurrentProject,
    getVisibleProjectKeys: getVisibleProjectKeys,
    uniqueClientValues: uniqueClientValues,
    joinClientNames: joinClientNames,
    assignedClientNames: assignedClientNames,
    clientDisplayName: clientDisplayName,
    assignedClientIds: assignedClientIds,
    assignedClientEmails: assignedClientEmails,
    assignedClientUids: assignedClientUids,
    currentClientDisplayName: currentClientDisplayName,
    isOwnClientMessage: isOwnClientMessage,
    getProjectStages: getProjectStages,
    normaliseProgress: normaliseProgress,
    getStageForProgress: getStageForProgress,
    getStageForPayment: getStageForPayment,
    getStageSnapPoints: getStageSnapPoints,
    snapProgressToStage: snapProgressToStage,
    getProgressForStage: getProgressForStage,
    getPaidProgress: getPaidProgress,
    getSiteLead: getSiteLead,
    getContractTotals: getContractTotals,
    normaliseVatRate: normaliseVatRate,
    getProjectVatRate: getProjectVatRate,
    vatFromNet: vatFromNet,
    grossFromNet: grossFromNet,
    vatSuffix: vatSuffix,
    vatLabel: vatLabel,
    formatGBP: formatGBP,
    formatGBPExact: formatGBPExact,
    renderBrandedQuoteHtml: renderBrandedQuoteHtml,
    renderBrandedInvoiceHtml: renderBrandedInvoiceHtml,
    isInvoiceDocument: isInvoiceDocument,
    invoiceJobNumber: invoiceJobNumber,
    allocateInvoiceLocal: allocateInvoiceLocal,
    issueInvoice: issueInvoice,
    renumberProjectInvoices: renumberProjectInvoices,
    normaliseInvoiceNumbers: normaliseInvoiceNumbers,
    openInvoicePreview: openInvoicePreview,
    openDocumentPreview: openDocumentPreview,
    downloadQuotePdf: downloadQuotePdf,
    getNowTime24: getNowTime24,
    formatUKDate: formatUKDate,
    escapeHtml: escapeHtml,
    showToast: showToast,
    compressImageFile: compressImageFile,
    compressImageDataUrl: compressImageDataUrl,
    dataUrlByteSize: dataUrlByteSize,
    validateChatAttachment: validateChatAttachment,
    chatAttachmentHtml: chatAttachmentHtml,
    uploadFileToFirebase: uploadFileToFirebase,
    fetchWeatherByPostcode: fetchWeatherByPostcode,
    refreshProjectSelector: refreshProjectSelector,
    provisionFirebaseAuthUser: provisionFirebaseAuthUser,
    seedProjectsToFirestore: seedProjectsToFirestore,
    loadBankDetails: loadBankDetails,
    saveBankDetails: saveBankDetails,
    attachImageFallbacks: attachImageFallbacks,
    isFinancialMessage: isFinancialMessage,
    isFinancialNotification: isFinancialNotification,
    visibleMessagesForRole: visibleMessagesForRole,
    queueNotification: queueNotification,
    getOwnerCardNotifications: getOwnerCardNotifications,
    markOwnerCardNotificationsSeen: markOwnerCardNotificationsSeen,
    markOwnerCardNotificationsSeenFor: markOwnerCardNotificationsSeenFor,
    getCardNotifications: getOwnerCardNotifications,
    markCardNotificationsSeen: markOwnerCardNotificationsSeen,
    markCardNotificationsSeenFor: markOwnerCardNotificationsSeenFor,
    notificationDeepLink: notificationDeepLink,
    goToNotification: goToNotification,
    applyDeepLink: applyDeepLink,
    parseDeepLink: parseDeepLink,
    renderAll: renderAll,
    updateAuthUI: updateAuthUI,
    setDemoSession: setDemoSession,
    clearDemoSession: clearDemoSession,
    initSharedUI: initSharedUI,
    authSlot: AUTH_SLOT,
    withAuthSlot: withAuthSlot,
    portalUrl: portalUrl,
    applyAuthPersistence: applyAuthPersistence,
    keepSignedInPreference: keepSignedInPreference,
    scopedCacheGet: scopedCacheGet,
    scopedCacheSet: scopedCacheSet
  };
})(window);
