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
  const title = data.title || 'Olive Tree Interiors Update';
  const body = data.body || 'You have a new update in your project portal.';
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

  function isProjectRecipient(userData) {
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
      if (role !== 'owner' && !isProjectRecipient(userDoc.data())) return;
      recipientDocs.set(userDoc.id, userDoc);
    });
  }

  const seenTokens = new Set();
  // Group tokens by recipient role so each person lands on their own
  // portal page (previously the owner copy of a client alert opened
  // client.html).
  const tokensByRole = new Map();
  for (const [uid, userDoc] of recipientDocs.entries()) {
    const role = userDoc.data().role || targetRole;
    const tokensSnap = await userDoc.ref.collection('fcmTokens').get();
    tokensSnap.forEach((tDoc) => {
      const tData = tDoc.data();
      if (tData && tData.token && !seenTokens.has(tData.token)) {
        seenTokens.add(tData.token);
        if (!tokensByRole.has(role)) tokensByRole.set(role, []);
        tokensByRole.get(role).push({ token: tData.token, ref: tDoc.ref });
      }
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
    // Notification payload (not data-only): the browser displays it even
    // when the app/tab is fully closed and the service worker has been
    // killed, which is the reliable closed-app route on Android Chrome.
    // The SW onBackgroundMessage guard skips manual display when a
    // notification title is present, so it is not shown twice.
    // Urgency high + TTL make FCM wake the device promptly instead of
    // batching delivery until the phone next wakes.
    const message = {
      notification: { title, body },
      data: {
        title,
        body,
        projectId,
        type: data.type || 'update',
        url
      },
      webpush: {
        headers: { Urgency: 'high', TTL: '86400' },
        notification: {
          title,
          body,
          icon: PORTAL_BASE_URL + 'icon-192.png',
          badge: PORTAL_BASE_URL + 'icon-192.png',
          tag: projectId || 'oti-portal-update',
          renotify: true,
          data: { url, projectId }
        },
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
        if (
          res.error.code === 'messaging/registration-token-not-registered' ||
          res.error.code === 'messaging/invalid-registration-token'
        ) {
          cleanupPromises.push(entries[idx].ref.delete());
        }
      }
    });
  }
  await Promise.all(cleanupPromises);

  await snap.ref.update({
    sent: successCount > 0,
    status: failureCount === 0 ? 'sent' : (successCount > 0 ? 'partial' : 'failed'),
    successCount,
    failureCount,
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
