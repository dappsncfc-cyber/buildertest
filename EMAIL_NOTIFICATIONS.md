# Email notifications — setup (one-time, Dan)

Portal events (message, quote chat, document/photo upload, invoice due,
payment sent/confirmed, sign-off/variation, diary, team, progress,
quote assigned/accepted) queue a generic email in the Firestore `mail`
collection from `sendPortalPushNotification`. The email only says there
is an update of a given type and asks the recipient to log in to view
it (login button + link). It never includes message text, amounts,
addresses, document names or bank details.

Recipients: the assigned client (project/quote `clientEmail`) for
owner/builder updates; Chris at enquiries@otinteriors.co.uk for
client-originated updates. Chat emails are throttled to one per
15 minutes per recipient/thread; duplicates are deduped per
notification. A user with `emailNotifications: false` on their
`users/{uid}` doc is skipped (the per-device Alerts toggle is push
only and does not affect email).

## Provider: Firebase Trigger Email extension (no secrets in code)

1. Firebase Console → project olivetreeinteriors-e7d23 → Extensions →
   install **Trigger Email from Firestore** (firebase/firestore-send-email).
2. Set **Email documents collection** to `mail`.
3. Configure SMTP with the mailbox/provider Chris wants to send from
   (e.g. the enquiries@otinteriors.co.uk mailbox SMTP details, or a
   provider such as SendGrid/Mailgun). Enter the SMTP password/app
   password only in the extension config in the Console — never in
   this repo or chat.
4. Set the default FROM address to enquiries@otinteriors.co.uk
   (must be authorised by the SMTP provider / SPF+DKIM for the domain,
   otherwise mail may land in spam).
5. Deploy the updated Cloud Function (`functions/index.js`) and
   publish `firestore.rules`.
6. Test: send a client message and an owner message; check a `mail`
   doc appears, then `delivery.state` becomes SUCCESS, and both
   inboxes receive the generic log-in email.

Until the extension is installed, `mail` docs simply queue harmlessly
and no email is sent; push/in-app alerts are unaffected.
