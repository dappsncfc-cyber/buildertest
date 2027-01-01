const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');

admin.initializeApp();

/**
 * Triggers whenever the portal writes a notification event to /notifications/{notificationId}.
 * Looks up registered FCM device tokens for the targetRole ('client',
 * 'builder' or 'owner') scoped to the notification's project, plus the
 * owner, and dispatches a push notification to those phones/browsers.
 */
const PORTAL_BASE_URL = 'https://otinteriors.co.uk/';
const ROLE_PAGES = { client: 'client.html', builder: 'builder.html', owner: 'owner.html' };
const OWNER_EMAIL = 'enquiries@otinteriors.co.uk';
// Notification deep links: clicking push/email lands on the relevant
// tab/thread in the recipient's own portal, not the home page.
const DEEP_LINK_VIEWS = {
  chat: 'chat', 'quote-chat': 'quote-chat', document: 'documents',
  photo: 'photos', payment: 'payments', invoice: 'payments',
  variation: 'variations', quote: 'quotes', diary: 'photos',
  progress: 'photos', team: 'chat', update: 'photos', enquiry: 'quotes'
};
function deepLinkUrl(role, type, projectId, quoteId) {
  const page = ROLE_PAGES[role] || 'index.html';
  const view = (quoteId && type !== 'quote' && type !== 'enquiry') ? 'quote-chat' : (DEEP_LINK_VIEWS[type] || 'photos');
  const q = ['open=' + encodeURIComponent(view)];
  if (projectId) q.push('project=' + encodeURIComponent(projectId));
  if (quoteId) q.push('quote=' + encodeURIComponent(quoteId));
  q.push('type=' + encodeURIComponent(type || 'update'));
  return PORTAL_BASE_URL + page + '?' + q.join('&');
}

// Generic labels only. Dan's rule: the email tells the recipient there
// is an update and to log in to view it — it must NOT carry the actual
// content (no message text, amounts, addresses or document names).
const EMAIL_TYPE_LABELS = {
  chat: 'a new message',
  'quote-chat': 'a new message about a quote',
  document: 'a new document or upload',
  photo: 'new site photos',
  invoice: 'an invoice / payment update',
  payment: 'a payment update',
  variation: 'a sign-off / variation update',
  diary: 'a site diary update',
  team: 'a team update',
  progress: 'a progress update',
  enquiry: 'a new project enquiry',
  quote: 'a quote update',
  update: 'an update'
};

function validEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
}

// Every client assigned to a project/quote. The singular fields are
// the primary client (backwards compatibility); the arrays hold all
// assigned clients on multi-client records.
function assignedClientEmails(record) {
  if (!record) return [];
  const out = [];
  const values = (Array.isArray(record.clientEmails) ? record.clientEmails : [])
    .concat([record.clientEmail || '']);
  values.forEach((v) => {
    const email = String(v || '').trim().toLowerCase();
    if (email && !out.includes(email)) out.push(email);
  });
  return out;
}
function assignedClientIds(record, isQuote) {
  if (!record) return [];
  const out = [];
  const values = (Array.isArray(isQuote ? record.clientIds : record.clientProfileIds)
    ? (isQuote ? record.clientIds : record.clientProfileIds) : [])
    .concat([isQuote ? record.clientId : record.clientProfileId]);
  values.forEach((v) => {
    const id = String(v || '').trim();
    if (id && !out.includes(id)) out.push(id);
  });
  return out;
}
function assignedClientUids(record) {
  if (!record) return [];
  const out = [];
  const values = (Array.isArray(record.clientUids) ? record.clientUids : [])
    .concat([record.clientUid || '']);
  values.forEach((v) => {
    const uid = String(v || '').trim();
    if (uid && !out.includes(uid)) out.push(uid);
  });
  return out;
}

/**
 * Queue generic update emails in the Firestore `mail` collection for
 * the Firebase "Trigger Email from Firestore" extension
 * (firebase/firestore-send-email). No mail credentials in code: the
 * extension is configured once in the Firebase Console with the SMTP
 * provider — see EMAIL_NOTIFICATIONS.md.
 *
 * Recipients: every assigned client (project/quote clientEmails)
 * for owner/builder-originated updates and for the co-client copy
 * of a client update; Chris at OWNER_EMAIL for client-originated
 * updates targeted at the owner/builder and anything targeted at
 * the owner.
 * Deduped per notification+recipient via deterministic doc IDs, and
 * chat emails throttled to one per 15 minutes per recipient+thread.
 */
async function queueUpdateEmails(db, event, data, project, quote) {
  const type = String(data.type || 'update');
  const label = EMAIL_TYPE_LABELS[type] || EMAIL_TYPE_LABELS.update;
  const createdByUid = data.createdByUid || '';

  let senderRole = '';
  let senderEmail = '';
  if (createdByUid && createdByUid !== 'anonymous') {
    const senderSnap = await db.collection('users').doc(createdByUid).get().catch(() => null);
    if (senderSnap && senderSnap.exists) {
      senderRole = senderSnap.data().role || '';
      senderEmail = String(senderSnap.data().email || '').toLowerCase();
    }
  }

  const clientEmails = assignedClientEmails(quote || project);
  const clientUids = assignedClientUids(quote || project);

  // A builder who self-signed up before assignment can have a stale
  // users doc saying role=client (they cannot self-promote). Trusting
  // that made builder chat look client-originated, so the client was
  // never emailed. Chris's assignment is the authority: sender uid /
  // email in the project's assigned-builder arrays (or the directory)
  // means builder, whatever the stale role says.
  let senderIsBuilder = senderRole === 'builder';
  if (!senderIsBuilder && project) {
    const uids = Array.isArray(project.assignedBuilderUids) ? project.assignedBuilderUids : [];
    const emails = (Array.isArray(project.assignedBuilderEmails) ? project.assignedBuilderEmails : [])
      .map((e) => String(e || '').toLowerCase());
    senderIsBuilder = (!!createdByUid && uids.includes(createdByUid))
      || (!!senderEmail && emails.includes(senderEmail));
  }
  if (!senderIsBuilder && (createdByUid || senderEmail)) {
    const dirSnap = await db.collection('profiles').doc('directory').get().catch(() => null);
    const builders = (dirSnap && dirSnap.exists && Array.isArray(dirSnap.data().builders))
      ? dirSnap.data().builders : [];
    senderIsBuilder = builders.some((b) => b
      && ((createdByUid && b.authUid === createdByUid)
        || (senderEmail && String(b.email || '').toLowerCase() === senderEmail)));
  }

  const recipients = new Map(); // email -> portal role
  const clientOriginated = !senderIsBuilder && (senderRole === 'client'
    || (senderEmail && clientEmails.includes(senderEmail))
    || (createdByUid && clientUids.includes(createdByUid)));
  // Builder chat (and any builder update) goes to BOTH every assigned
  // client and Chris; client activity targeted at owner/builder goes
  // to Chris, and its co-client copy (targetRole client) goes to the
  // other assigned clients; owner activity goes to every client.
  if ((clientOriginated && data.targetRole !== 'client')
      || senderIsBuilder || data.targetRole === 'owner') {
    recipients.set(OWNER_EMAIL, 'owner');
  }
  if ((data.targetRole === 'client'
      || (!clientOriginated && data.targetRole !== 'owner'))) {
    clientEmails.forEach((email) => {
      if (validEmail(email)) recipients.set(email, 'client');
    });
  }
  // Never email the sender about their own action.
  if (senderEmail) recipients.delete(senderEmail);
  if (!recipients.size) return { queued: 0, skipped: 'no_recipients' };

  // Respect an explicit opt-out on the user doc if present
  // (users/{uid}.emailNotifications === false). The in-app Alerts
  // toggle is per-device push only and does not silence email.
  const optedOut = new Set();
  for (const email of clientEmails) {
    if (!recipients.has(email)) continue;
    const q = await db.collection('users').where('email', '==', email).limit(5).get()
      .catch(() => null);
    if (q) q.forEach((d) => { if (d.data().emailNotifications === false) optedOut.add(email); });
  }

  const threadKey = String(data.quoteId || data.projectId || 'portal');
  const isChat = type === 'chat' || type === 'quote-chat';
  let queued = 0;

  for (const [email, role] of recipients.entries()) {
    if (optedOut.has(email)) continue;
    if (isChat) {
      const since = Date.now() - 15 * 60 * 1000;
      const recent = await db.collection('mail')
        .where('to', '==', email)
        .where('meta.threadKey', '==', threadKey)
        .where('meta.createdAtMs', '>', since)
        .limit(1).get().catch(() => null);
      if (recent && !recent.empty) continue; // throttled
    }
    const loginUrl = deepLinkUrl(role, type, data.projectId || '', data.quoteId || '');
    const subject = 'You have an update — Olive Tree Interiors portal';
    const text = [
      'Hello,',
      '',
      'There is ' + label + ' waiting for you in your Olive Tree Interiors portal account.',
      '',
      'Please log in to your account to view it:',
      loginUrl,
      '',
      'For your security, the details are only shown inside your account, not in this email.',
      '',
      'Olive Tree Interiors'
    ].join('\n');
    const html = '<p>Hello,</p>'
      + '<p>There is <strong>' + label + '</strong> waiting for you in your '
      + 'Olive Tree Interiors portal account.</p>'
      + '<p>Please log in to your account to view it:</p>'
      + '<p><a href="' + loginUrl + '" style="display:inline-block;padding:12px 24px;'
      + 'background:#92400e;color:#ffffff;text-decoration:none;border-radius:8px;'
      + 'font-weight:bold;">Log in to view your update</a></p>'
      + '<p>Or copy this link into your browser:<br>' + loginUrl + '</p>'
      + '<p>For your security, the details are only shown inside your account, '
      + 'not in this email.</p><p>Olive Tree Interiors</p>';
    // Deterministic ID = dedupe if this trigger ever retries.
    const mailId = 'notif_' + event.params.notificationId + '_'
      + Buffer.from(email).toString('hex').slice(0, 24);
    try {
      await db.collection('mail').doc(mailId).create({
        to: email,
        message: { subject, text, html },
        meta: {
          notificationId: event.params.notificationId,
          type, threadKey, createdAtMs: Date.now()
        }
      });
      queued += 1;
    } catch (e) {
      if (!e || e.code !== 6) throw e; // 6 = ALREADY_EXISTS (dedupe)
    }
  }
  return { queued };
}

/**
 * A new landing-page enquiry must alert Chris on the owner portal.
 * The public form writes /quoteEnquiries/{id} anonymously and cannot
 * queue a notification itself (rules require a signed-in creator), so
 * this trigger writes the owner-targeted notification server-side.
 * That single doc drives everything Chris sees: the owner-portal
 * toast/device alert and quote-card badge (owner listener reads all
 * notifications, badge keyed by quoteId = enquiry id, which the owner
 * quotes list already merges in), plus push and the generic email via
 * sendPortalPushNotification above. Deterministic ID dedupes retries;
 * the signed-in copy written to /quotes does not retrigger this.
 */
exports.notifyOwnerOfNewEnquiry = onDocumentCreated('quoteEnquiries/{enquiryId}', async (event) => {
  const snap = event.data;
  if (!snap) return;
  const enquiry = snap.data() || {};
  const enquiryId = event.params.enquiryId;
  const ref = String(enquiry.ref || enquiryId).slice(0, 60);
  const who = String(enquiry.clientName || 'A new customer').slice(0, 120);
  const what = [enquiry.projectType, enquiry.address]
    .map((v) => String(v || '').trim()).filter(Boolean).join(' — ').slice(0, 200);
  const db = admin.firestore();
  try {
    await db.collection('notifications').doc('enquiry_' + enquiryId).create({
      projectId: '',
      quoteId: enquiryId,
      projectName: String(enquiry.title || what || ref).slice(0, 300),
      type: 'enquiry',
      targetRole: 'owner',
      title: ('New Enquiry — ' + ref).slice(0, 300),
      body: (who + (what ? ' — ' + what : '')).slice(0, 2000),
      createdAtMs: Date.now(),
      createdByUid: 'anonymous',
      sent: false
    });
  } catch (e) {
    if (!e || e.code !== 6) throw e; // 6 = ALREADY_EXISTS (retry dedupe)
  }
});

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
  const projectClientEmails = assignedClientEmails(project);
  const projectClientIds = assignedClientIds(project, false);
  const projectClientUids = assignedClientUids(project);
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
  const quoteClientEmails = assignedClientEmails(quote);
  const quoteClientIds = assignedClientIds(quote, true);
  const quoteClientUids = assignedClientUids(quote);

  // Email first, independent of push tokens: a client with no phone
  // alerts still gets the generic "log in to view" email.
  let emailResult = { queued: 0 };
  try {
    emailResult = await queueUpdateEmails(db, event, data, project, quote);
  } catch (e) {
    console.error('queueUpdateEmails failed', e);
    emailResult = { queued: 0, error: String(e && e.message || e) };
  }

  function isProjectRecipient(userData, userId) {
    if (quoteId) {
      if (targetRole !== 'client' || !quote) return false;
      return quoteClientUids.includes(userId)
        || quoteClientEmails.includes((userData.email || '').toLowerCase())
        || (!!userData.profileId && quoteClientIds.includes(userData.profileId));
    }
    const projectIds = Array.isArray(userData.projectIds) ? userData.projectIds : [];
    if (projectId && (projectIds.includes(projectId) || userData.projectId === projectId)) return true;
    if (targetRole === 'client') {
      return projectClientEmails.includes((userData.email || '').toLowerCase())
        || projectClientUids.includes(userId)
        || (!!userData.profileId && projectClientIds.includes(userData.profileId));
    }
    if (targetRole === 'builder') {
      const uids = (project && Array.isArray(project.assignedBuilderUids)) ? project.assignedBuilderUids : [];
      const emails = ((project && Array.isArray(project.assignedBuilderEmails)) ? project.assignedBuilderEmails : [])
        .map((e) => String(e || '').toLowerCase());
      return (!!userData.profileId && assignedBuilders.includes(userData.profileId))
        || uids.includes(userId)
        || (!!userData.email && emails.includes(String(userData.email).toLowerCase()));
    }
    return false;
  }

  // Is this the co-client copy of a client's own update? Then push
  // goes to the other assigned clients only: Chris already gets the
  // owner/builder-targeted copy, so adding him here would duplicate.
  let senderIsClient = false;
  if (createdByUid && createdByUid !== 'anonymous') {
    const allClientEmails = quoteId ? quoteClientEmails : projectClientEmails;
    const allClientUids = quoteId ? quoteClientUids : projectClientUids;
    if (allClientUids.includes(createdByUid)) senderIsClient = true;
    if (!senderIsClient) {
      const senderSnap = await db.collection('users').doc(createdByUid).get().catch(() => null);
      if (senderSnap && senderSnap.exists) {
        const sd = senderSnap.data() || {};
        senderIsClient = sd.role === 'client'
          || allClientEmails.includes(String(sd.email || '').toLowerCase());
      }
    }
  }

  // Target-role users on this project, plus the owner (so client activity
  // reaches the owner even when a builder is assigned). Never the sender.
  const rolesWanted = targetRole === 'owner' ? ['owner']
    : (targetRole === 'client' && senderIsClient ? ['client'] : [targetRole, 'owner']);
  const recipientDocs = new Map();
  for (const role of rolesWanted) {
    const usersSnap = await db.collection('users').where('role', '==', role).get();
    usersSnap.forEach((userDoc) => {
      if (userDoc.id === createdByUid) return;
      if (role !== 'owner' && !isProjectRecipient(userDoc.data(), userDoc.id)) return;
      recipientDocs.set(userDoc.id, userDoc);
    });
  }

  // Linkage-based recipients, regardless of a stale users-doc role:
  // a builder who self-signed up before assignment can still say
  // role=client (they cannot self-promote), so the role query above
  // missed them entirely and client chat alerted nobody on the
  // builder side. Same for a client linked by email/uid/profile and
  // for owner accounts whose doc role lags the owner-email list.
  const OWNER_EMAILS = ['chris@olivetreeinteriors.co.uk', 'info@whitehorsecromer.co.uk'];
  const extraQueries = [];
  if (targetRole === 'builder' && project) {
    (Array.isArray(project.assignedBuilderUids) ? project.assignedBuilderUids : [])
      .forEach((uid) => { if (uid) extraQueries.push(db.collection('users').doc(uid).get().catch(() => null)); });
    (Array.isArray(project.assignedBuilderEmails) ? project.assignedBuilderEmails : [])
      .forEach((email) => {
        const e = String(email || '').trim().toLowerCase();
        if (e) extraQueries.push(db.collection('users').where('email', '==', e).limit(5).get().catch(() => null));
      });
  }
  if (targetRole === 'client') {
    const emails = quoteId ? quoteClientEmails : projectClientEmails;
    const uids = quoteId ? quoteClientUids : projectClientUids;
    emails.forEach((e) => {
      if (e) extraQueries.push(db.collection('users').where('email', '==', e).limit(5).get().catch(() => null));
    });
    uids.forEach((uid) => {
      if (uid) extraQueries.push(db.collection('users').doc(uid).get().catch(() => null));
    });
  }
  if (rolesWanted.includes('owner')) {
    OWNER_EMAILS.forEach((e) => {
      extraQueries.push(db.collection('users').where('email', '==', e).limit(5).get().catch(() => null));
    });
  }
  for (const snapOrQuery of await Promise.all(extraQueries)) {
    if (!snapOrQuery) continue;
    const docs = snapOrQuery.docs || (snapOrQuery.exists ? [snapOrQuery] : []);
    docs.forEach((userDoc) => {
      if (userDoc.id === createdByUid) return;
      const ud = userDoc.data() || {};
      const email = String(ud.email || '').toLowerCase();
      const isOwnerAccount = OWNER_EMAILS.includes(email) || ud.role === 'owner';
      if (!isOwnerAccount && !isProjectRecipient(ud, userDoc.id)) return;
      if (!recipientDocs.has(userDoc.id)) recipientDocs.set(userDoc.id, userDoc);
    });
  }

  // NOTE: do NOT exclude tokens that also appear under the sender.
  // One browser/phone token is routinely registered under several
  // accounts (per-tab sign-ins, shared device); excluding every
  // token the sender holds meant the recipient copy on that same
  // device was dropped and nobody was alerted. The sender's own
  // uid is already excluded above and tokens are deduped below, so
  // the device gets exactly one alert, for the recipient.

  const seenTokens = new Set();
  const staleCleanup = [];
  const STALE_MS = 90 * 24 * 60 * 60 * 1000;
  // Group tokens by recipient role so each person lands on their own
  // portal page (previously the owner copy of a client alert opened
  // client.html).
  const tokensByRole = new Map();
  for (const [uid, userDoc] of recipientDocs.entries()) {
    const ud = userDoc.data() || {};
    const udEmail = String(ud.email || '').toLowerCase();
    // Effective role for the deep link: owner-email accounts land on
    // the owner portal even if their doc role lags, and a stale-role
    // builder/client found by project linkage lands on theirs.
    const role = (OWNER_EMAILS.includes(udEmail) || ud.role === 'owner') ? 'owner'
      : (ud.role === targetRole ? ud.role : targetRole);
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
      if (seenTokens.has(entry.token)) return;
      seenTokens.add(entry.token);
      if (!tokensByRole.has(role)) tokensByRole.set(role, []);
      tokensByRole.get(role).push(entry);
    });
  }

  const totalTokens = [...tokensByRole.values()].reduce((n, arr) => n + arr.length, 0);
  if (!totalTokens) {
    await snap.ref.update({
      sent: false, status: 'no_tokens_found',
      emailQueued: emailResult.queued || 0
    });
    return;
  }

  let successCount = 0;
  let failureCount = 0;
  const errorCodes = [];
  const deliveryLog = [];
  const cleanupPromises = [];

  for (const [role, entries] of tokensByRole.entries()) {
    const url = deepLinkUrl(role, data.type || 'update', projectId, quoteId);
    // Notification + data payload (not data-only): Android may defer
    // data-only web pushes when the app is closed, and iOS installed
    // PWAs only reliably surface a real notification payload. The SW
    // still handles the push event and dedupes by tag, so the browser
    // auto-display and SW display cannot stack duplicates (same tag
    // replaces). Urgency high + TTL wake the device promptly.
    const tag = 'oti-' + event.params.notificationId;
    const message = {
      notification: { title: String(title), body: String(body) },
      // FCM requires every data value to be a string; a non-string
      // (e.g. numeric projectId) rejects the whole multicast silently.
      data: {
        title: String(title),
        body: String(body),
        projectId: String(projectId),
        quoteId: String(quoteId),
        type: String(data.type || 'update'),
        url: String(url),
        tag,
        icon: PORTAL_BASE_URL + 'icon-192.png'
      },
      webpush: {
        headers: { Urgency: 'high', TTL: '86400' },
        notification: {
          title: String(title),
          body: String(body),
          icon: PORTAL_BASE_URL + 'icon-192.png',
          badge: PORTAL_BASE_URL + 'icon-192.png',
          tag,
          renotify: true,
          data: { url: String(url), projectId: String(projectId), quoteId: String(quoteId), type: String(data.type || 'update') }
        },
        fcmOptions: { link: url }
      },
      tokens: entries.map((e) => e.token)
    };
    const response = await admin.messaging().sendEachForMulticast(message);
    successCount += response.successCount;
    failureCount += response.failureCount;
    response.responses.forEach((res, idx) => {
      deliveryLog.push({
        role, success: !!res.success,
        messageId: res.messageId || null,
        errorCode: res.error ? (res.error.code || 'unknown') : null
      });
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

  console.log('[push] notification', event.params.notificationId, JSON.stringify(deliveryLog));
  await snap.ref.update({
    sent: successCount > 0,
    status: failureCount === 0 ? 'sent' : (successCount > 0 ? 'partial' : 'failed'),
    successCount,
    failureCount,
    tokenCount: totalTokens,
    recipientCount: recipientDocs.size,
    errorCodes: [...new Set(errorCodes)],
    deliveryLog,
    emailQueued: emailResult.queued || 0,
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
