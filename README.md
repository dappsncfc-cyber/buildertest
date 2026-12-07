# Olive Tree Interiors — Project Portal

Production portal with 3 separate role-based pages backed by **Cloud Firestore** (real-time sync), **Firebase Authentication** (Email/Password & Google Sign-In), and **Firebase Cloud Messaging** (phone push notifications):

- `index.html` — **Client Portal** (homeowner progress, site diary, photos, documents, digital signature sign-offs, payments, chat) + role selector login gate.
- `builder.html` — **Builder / Site Lead Console** (stage/progress updates, diary, photo uploads, variations, documents, builder chat).
- `owner.html` — **Owner Console (Chris)** (create builder & client accounts with Firebase Auth login, create projects, assign builders, manage user roles).
- `app-core.js` — Shared state, Firestore sync, Firebase Auth, theme/notifications, and PWA install prompt.

---

## Complete Firebase Setup Guide (New Project)

### Step 1: Create Your Firebase Project
1. Go to the [Firebase Console](https://console.firebase.google.com/) and click **Add project**.
2. Name it (e.g. `olive-tree-interiors-portal`) and finish creation.

### Step 2: Enable Cloud Firestore & Security Rules
1. In the left sidebar, go to **Build → Firestore Database → Create database**.
2. Choose **Start in production mode** and select your closest region (e.g. `europe-west2` for London).
3. Open the **Rules** tab, paste the contents of [`firestore.rules`](./firestore.rules), and click **Publish**.

### Step 3: Enable Firebase Authentication
1. Go to **Build → Authentication → Get started**.
2. Under **Sign-in method**, enable:
   - **Email/Password** (required for Owner, Builder, and Client logins).
   - **Google** (optional, if you want Google Sign-In).
3. Create Chris's Owner account:
   - Go to **Authentication → Users → Add user** and add `chris@olivetreeinteriors.co.uk` (or add your chosen Owner email to `OWNER_EMAILS` in `app-core.js`).
   - When Chris signs in for the first time, `app-core.js` automatically assigns `role: "owner"` in `/users/{uid}`.

### Step 4: Register the Web App & Add Config
1. Go to **Project Settings** (gear icon) → **Your apps** → click the **Web (`</>`)** icon.
2. Register the app (e.g. `Olive Tree Portal`) and copy the `firebaseConfig` object.
3. **Permanent setup (recommended for live hosting):**
   - Paste your `firebaseConfig` into `DEFAULT_FIREBASE_CONFIG` at the top of [`app-core.js`](./app-core.js).
   - Paste the same `firebaseConfig` into `SW_FIREBASE_CONFIG` at the top of [`firebase-messaging-sw.js`](./firebase-messaging-sw.js).
4. **Quick browser setup (testing):**
   - Click **Firebase** in the top bar (or **Connect Firebase Project** on the login screen), paste `firebaseConfig`, and click **Save & Connect**.

### Step 5: Enable Phone Push Notifications (Optional, Recommended)
1. In Firebase Console → **Project Settings → Cloud Messaging → Web Push certificates**, click **Generate key pair** and copy the VAPID key.
2. Paste the VAPID key into `DEFAULT_VAPID_KEY` in [`app-core.js`](./app-core.js) (or into the **Firebase Setup** modal).
3. Upgrade the Firebase project to the **Blaze (pay-as-you-go)** plan (required for Cloud Functions), then deploy the notification function:
   ```bash
   npm install -g firebase-tools
   firebase login
   firebase init   # select Functions & Hosting, use existing project
   cd functions && npm install && cd ..
   firebase deploy --only functions,firestore:rules
   ```

### Step 6: Host the Portal & Create Your First Real Project
1. Host the repository on **Firebase Hosting** (`firebase deploy --only hosting`), **GitHub Pages**, or **Netlify/Vercel** (HTTPS is required for PWA install & push notifications).
2. Open `owner.html` (or select **Owner (Chris)** on `index.html`) and sign in with Chris's Owner email & password.
3. In the Owner Console:
   - **Add Builders** (with their login email & password — automatically creates their Firebase Auth account).
   - **Add Clients** (with their login email & password).
   - **Create New Project** (set address, postcode, contract sum, JCT payment stages, and assign builders).
4. Share the hosted URL with your clients (`index.html`) and builders (`builder.html`).
