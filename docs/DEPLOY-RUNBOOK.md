# Deploy runbook for fixes 1 and 2

Nothing here is deployed yet. Function tests pass (38/38). Rules tests are written but **never run** (they need Java 21+ and the Firebase CLI).

## 0. Before you start
- Your own account must have a **verified email**. Staff actions now refuse unverified people.
- Existing admin and super-admin test accounts must **sign in once** after deploy so `syncMyAccount` creates their `users/{uid}` record. Until then other functions answer `PROFILE_MISSING`.
- `grantCoins` callers must now send a `requestId` (8-64 letters, digits, `_` or `-`).
- Uploads where the browser gives no content type are now refused by Storage rules.
- `groupNames` only protects groups created after this change.
- The project lives in OneDrive. Git and `node_modules` inside OneDrive can corrupt or slow sync. Moving the repo to `C:\dev\` is recommended.

## 1. Install and test
```powershell
npm install
npm run test:functions
```
Optional (needs Java 21+): `npm run test:rules`

## 2. Commit on the branch
```powershell
git add --renormalize .
git add -A
git status
git commit -m "Rules, shared guards, audit log, single users collection"
git push -u origin foundation/rules-and-guards
```

## 3. Deploy in this order (check the app after each)
```powershell
firebase deploy --only firestore:rules,firestore:indexes,storage
firebase deploy --only functions:groups
firebase deploy --only functions:accounts
firebase deploy --only functions:default
```
Indexes take a few minutes to build. Wait for them in the console before testing job lists.

## 4. Afterwards
- Sign in with each admin and super-admin test account once.
- Delete old `admins` and `superAdmins` documents by hand in the console, only after the matching `users/{uid}` exists.
- Push the website files (`api.js`, `index.html`) to GitHub Pages.
- Old function deletion: see `docs/DELETE-CHECKLIST.md`.

## Rollback
Rules: re-publish the old text in the console (Firestore, Rules, History). Functions: `git revert` and redeploy that codebase only.
