const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');

admin.initializeApp();

/**
 * Triggers whenever the portal writes a notification event to /notifications/{notificationId}.
 * Looks up registered FCM device tokens for the targetRole ('client',
 * 'builder' or 'owner') scoped to the notification's project, plus the
 * owner, and dispatches a push notification to those phones/browsers.
 */
const PORTAL_BASE_URL = 'https://dappsncfc-cyber.github.io/buildertest/';
const ROLE_PAGES = { client: 'client.html', builder: 'builder.html', owner: 'owner.html' };

exports.sendPortalPushNotification = onDocumentCreated('notifications/{notificationId}', async (event) => {
  const snap = event.data;
  if (!snap) return;

  const data = snap.data();
  const targetRole = data.targetRole || 'client';
  // FCM web push payloads are capped at 4096 bytes total. queueNotification
  // allows title 300 + body 2000 chars, which with multi-byte characters
  // and headers can exceed that and fail the ENTIRE multicast with
  // messaging/invalid-argument — nobody gets the alert. Truncate hard.
  const truncateBytes = (str, max) => {
    let out = String(str || '');
    while (Buffer.byteLength(out, 'utf8') > max) out = out.slice(0, -1);
    return out;
  };
  const title = truncateBytes(data.title || 'Olive Tree Interiors Update', 120);
  const body = truncateBytes(data.body || 'You have a new update in your project portal.', 500);
  const projectId = data.projectId || '';
  const createdByUid = data.createdByUid || '';

  const db = admin.firestore();

  // Scope recipients to this project. Previously every user with the target
  // role received every push, including other clients' addresses/messages.
  let project = null;
  if (projectId) {
    const projSnap = await db.collection('projects').doc(projectId).get();
    if (projSnap.exists) project = projSnap.data();
  }
  const clientEmail = ((project && project.clientEmail) || '').toLowerCase();
  const assignedBuilders = (project && Array.isArray(project.assignedBuilders))
    ? project.assignedBuilders : [];

  // Quote chat (before conversion): scope to the quote's assigned
  // client only — by auth uid, email, or client profile id.
  const quoteId = data.quoteId || '';
  let quote = null;
  if (quoteId) {
    const quoteSnap = await db.collection('quotes').doc(quoteId).get();
    if (quoteSnap.exists) quote = quoteSnap.data();
  }
  const quoteClientEmail = ((quote && quote.clientEmail) || '').toLowerCase();
  const quoteClientId = (quote && quote.clientId) || '';
  const quoteClientUid = (quote && quote.clientUid) || '';

  function isProjectRecipient(userData, userId) {
    if (quoteId) {
      if (targetRole !== 'client' || !quote) return false;
      return (quoteClientUid && userId === quoteClientUid)
        || (!!quoteClientEmail && (userData.email || '').toLowerCase() === quoteClientEmail)
        || (!!quoteClientId && userData.profileId === quoteClientId);
    }
    const projectIds = Array.isArray(userData.projectIds) ? userData.projectIds : [];
    if (projectId && (projectIds.includes(projectId) || userData.projectId === projectId)) return true;
    if (targetRole === 'client') {
      return !!clientEmail && (userData.email || '').toLowerCase() === clientEmail;
    }
    if (targetRole === 'builder') {
      return !!userData.profileId && assignedBuilders.includes(userData.profileId);
    }
    return false;
  }

  // Target-role users on this project, plus the owner (so client activity
  // reaches the owner even when a builder is assigned). Never the sender.
  const rolesWanted = targetRole === 'owner' ? ['owner'] : [targetRole, 'owner'];
  const recipientDocs = new Map();
  for (const role of rolesWanted) {
    const usersSnap = await db.collection('users').where('role', '==', role).get();
    usersSnap.forEach((userDoc) => {
      if (userDoc.id === createdByUid) return;
      if (role !== 'owner' && !isProjectRecipient(userDoc.data(), userDoc.id)) return;
      recipientDocs.set(userDoc.id, userDoc);
    });
  }

  // Exclude the sender's own device tokens too, not just their uid: the
  // same phone is often signed in under two accounts (owner + client
  // test), and uid-only exclusion still pushed to that device.
  const senderTokens = new Set();
  if (createdByUid && createdByUid !== 'anonymous') {
    const senderTokensSnap = await db.collection('users').doc(createdByUid)
      .collection('fcmTokens').get().catch(() => null);
    if (senderTokensSnap) senderTokensSnap.forEach((t) => {
      const td = t.data(); if (td && td.token) senderTokens.add(td.token);
    });
  }

  const seenTokens = new Set();
  const staleCleanup = [];
  const STALE_MS = 90 * 24 * 60 * 60 * 1000;
  // Group tokens by recipient role so each person lands on their own
  // portal page (previously the owner copy of a client alert opened
  // client.html).
  const tokensByRole = new Map();
  for (const [uid, userDoc] of recipientDocs.entries()) {
    const role = userDoc.data().role || targetRole;
    const tokensSnap = await userDoc.ref.collection('fcmTokens').get();
    // Token docs accumulate: every forced re-register (new VAPID key,
    // Alerts tap) wrote a NEW doc and old tokens were never deleted, so
    // we sent to dead tokens forever and successCount looked healthy
    // while the live phone got nothing. Prune >90d, send newest 5/user.
    const entries = [];
    tokensSnap.forEach((tDoc) => {
      const tData = tDoc.data();
      if (!tData || !tData.token) return;
      const updatedMs = tData.updatedAt && tData.updatedAt.toMillis
        ? tData.updatedAt.toMillis()
        : Date.parse(tData.updatedAt || '') || 0;
      if (updatedMs && Date.now() - updatedMs > STALE_MS) {
        staleCleanup.push(tDoc.ref.delete().catch(() => {}));
        return;
      }
      entries.push({ token: tData.token, ref: tDoc.ref, updatedMs });
    });
    entries.sort((a, b) => b.updatedMs - a.updatedMs);
    entries.slice(0, 5).forEach((entry) => {
      if (seenTokens.has(entry.token) || senderTokens.has(entry.token)) return;
      seenTokens.add(entry.token);
      if (!tokensByRole.has(role)) tokensByRole.set(role, []);
      tokensByRole.get(role).push(entry);
    });
  }

  const totalTokens = [...tokensByRole.values()].reduce((n, arr) => n + arr.length, 0);
  if (!totalTokens) {
    await snap.ref.update({ sent: false, status: 'no_tokens_found' });
    return;
  }

  let successCount = 0;
  let failureCount = 0;
  const errorCodes = [];
  const cleanupPromises = [];

  for (const [role, entries] of tokensByRole.entries()) {
    const page = ROLE_PAGES[role] || 'index.html';
    const url = PORTAL_BASE_URL + page;
    // Data-only payload: the service worker displays it manually via
    // showNotification in onBackgroundMessage, which wakes a killed SW
    // when the app is fully closed. (The notification-payload variant
    // relied on SDK auto-display and did not arrive closed-app on Dan's
    // phone; data-only was never tested closed-app with the function
    // deployed.) Unique tag per notification so a second alert does not
    // silently replace an unread one. Urgency high + TTL make FCM wake
    // the device promptly instead of batching until the phone next wakes.
    const message = {
      // FCM requires every data value to be a string; a non-string
      // (e.g. numeric projectId) rejects the whole multicast silently.
      data: {
        title: String(title),
        body: String(body),
        projectId: String(projectId),
        quoteId: String(quoteId),
        type: String(data.type || 'update'),
        url: String(url),
        tag: 'oti-' + event.params.notificationId,
        icon: PORTAL_BASE_URL + 'icon-192.png'
      },
      webpush: {
        headers: { Urgency: 'high', TTL: '86400' },
        fcmOptions: { link: url }
      },
      tokens: entries.map((e) => e.token)
    };
    const response = await admin.messaging().sendEachForMulticast(message);
    successCount += response.successCount;
    failureCount += response.failureCount;
    response.responses.forEach((res, idx) => {
      if (!res.success && res.error) {
        errorCodes.push(res.error.code || 'unknown');
        if ([
          'messaging/registration-token-not-registered',
          'messaging/invalid-registration-token',
          'messaging/invalid-argument',
          'messaging/sender-id-mismatch',
          'messaging/third-party-auth-error'
        ].includes(res.error.code)) {
          cleanupPromises.push(entries[idx].ref.delete());
        }
      }
    });
  }
  await Promise.all([...cleanupPromises, ...staleCleanup]);

  await snap.ref.update({
    sent: successCount > 0,
    status: failureCount === 0 ? 'sent' : (successCount > 0 ? 'partial' : 'failed'),
    successCount,
    failureCount,
    tokenCount: totalTokens,
    recipientCount: recipientDocs.size,
    errorCodes: [...new Set(errorCodes)],
    sentAt: admin.firestore.FieldValue.serverTimestamp()
  });
});

/**
 * Automatically removes a user's Firestore /users/{uid} document and any matching
 * builder/client profile in /profiles/directory when deleted in Firebase Auth.
 */
exports.cleanupDeletedFirebaseUser = require('firebase-functions/v1').auth.user().onDelete(async (user) => {
  const db = admin.firestore();
  const uid = user.uid;
  const emailLower = (user.email || '').toLowerCase();

  await db.collection('users').doc(uid).delete().catch(() => {});

  const dirRef = db.collection('profiles').doc('directory');
  const dirSnap = await dirRef.get();
  if (dirSnap.exists) {
    const data = dirSnap.data() || {};
    const builders = Array.isArray(data.builders) ? data.builders : [];
    const clients = Array.isArray(data.clients) ? data.clients : [];
    const nextBuilders = builders.filter((b) => b.authUid !== uid && (!emailLower || (b.email || '').toLowerCase() !== emailLower));
    const nextClients = clients.filter((c) => c.authUid !== uid && (!emailLower || (c.email || '').toLowerCase() !== emailLower));
    if (nextBuilders.length !== builders.length || nextClients.length !== clients.length) {
      await dirRef.set({ builders: nextBuilders, clients: nextClients }, { merge: true });
    }
  }
});
