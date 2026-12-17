# HireTrainers audit (17 Dec 2026)

Read: 3 flow workbooks, 6 reference docs, both rules files, `functions` (214 lines), `functions-groups` (629), `functions-accounts` (121), `firebase.js`, `index.html`, and `api.js` (first 260 of 1,535 lines) plus targeted searches of `api.js`, `auth.js` and `app.js` (7,310 lines).
Not done: I did not run the app, the emulator or any test. I have not seen the live Firebase project. Everything below comes from reading the files you sent.

Severity: **P0** = fix before real users or real money. **P1** = fix soon. **P2** = improve.

---
## A. The zip and your documents disagree (resolve first)

| # | Finding | Sev |
|---|---|---|
| A1 | The docs say the email-verification gate is "code ready" in `functions-groups` and `functions`. The zip contains **no** `email_verified` check in either folder. `requireAuth` only checks `request.auth`. `auth.js` does contain the client side of the gate. | P0 |
| A2 | `firebase.json` has only `functions`. No `firestore`, `storage` or `hosting` entry. The rules are therefore not deployed from this repo, and `04-security-rules.md` says they are "text pasted in chat", not a console copy. Nobody can say what rules are live. | P0 |
| A3 | Eight backup files sit in the repo (`index.js.backup-before-wallet`, `auth.js.before-account-sync`, ...). The repo is public. Old versions may hold old insecure code. Git history is the backup. | P2 |
| A4 | No `.git` folder in the zip, and the first super-admin bootstrap script (`scripts-bootstrap-super-admin.js`) is not in any of the three folders. | P1 |

## B. Firestore rules

| # | Finding | Fix | Sev |
|---|---|---|---|
| B1 | `isAdmin()` reads `token.admin`. `setUserRole` sets only `role`. No admin can ever read `auditLog`. | Check `token.role in ['admin','super-admin']`. Do not maintain two claims. | P1 |
| B2 | `isPoster()` reads `posterUid`. Jobs store `posterId`. A poster cannot read applicants or messages. | Stop using `get()` for applications: the application document already holds `posterId`. Rule: `resource.data.applicantId == uid \|\| resource.data.posterId == uid`. One fewer read per request and it works for list queries. | P0 |
| B3 | Chat rule needs status `applied` or `accepted`. The function writes `Under review`. | One status vocabulary in data (`applied`, `accepted`, `rejected`, `withdrawn`), and a label map in the UI. | P1 |
| B4 | Rules say `wallets/{uid}/transactions`. Code writes `ledger`. | Rename the rule. | P1 |
| B5 | `admins/{uid}` and `superAdmins/{uid}` have no rule, so staff cannot read their own profile record. | Best fix is one `users/{uid}` collection with a `role` field (see E1). | P1 |
| B6 | `signedIn()` does not require a verified email. Unverified users can read every job and group directly through Firestore, bypassing the function gate. | `signedIn() && request.auth.token.email_verified == true`. | P0 |
| B7 | `jobs` readable by any signed-in user, including `removed: true`. Today `removed` is also never set on the server. | `allow read: if verified && (resource.data.removed == false \|\| isStaff() \|\| resource.data.posterId == uid)`. The query must then include `where('removed','==',false)`. | P1 |
| B8 | Chat creates are direct client writes. No rate limit, no recipient notification, no server-side bookkeeping, and no thread document to hold `lastMessageAt` or unread counts. | Decide (question Q5). I lean towards a `sendJobMessage` function. | P1 |
| B9 | The `read`-only update rule for notifications does not check the type. | Add `request.resource.data.read is bool`. | P2 |
| B10 | No rules for membership when join/leave is built. | Plan `groups/{gid}/members/{uid}`, function-written, owner-readable. | P2 |

## C. Storage rules

| # | Finding | Fix | Sev |
|---|---|---|---|
| C1 | No content-type check. Only the function checks the file name extension. A `.pdf` name can hold any bytes. | Rule: `request.resource.contentType.matches(...)` for pdf, jpeg, png, doc, docx. Function: also compare `objectMetadata.contentType` to the allowed list. | P1 |
| C2 | No per-user limit. One user can upload unlimited 10 MB files, and files that are never registered stay forever (cost abuse). | Issue upload permission through a function that enforces a file-count cap, plus a scheduled sweep of unregistered objects older than 1 hour. | P1 |
| C3 | `fileId` is any string. | Rule: `fileId.matches('[A-Za-z0-9_-]{1,128}')`. | P2 |
| C4 | The poster can never open an applicant's resume (read is owner only). Hiring cannot work. | `getApplicantResumeUrl` function: checks caller is the job's poster and the application exists, returns a signed URL that expires in 5 minutes. Audit log entry. | P0 for the job loop |
| C5 | Storage rules do not require a verified email. | Add it. | P1 |
| C6 | Bucket name hard-coded in `saveDriveFileMetadata`. | `getStorage().bucket()` uses the project default. | P2 |
| C7 | Legacy `.doc` can carry macros. Resume files are not malware-scanned. | Decide whether to allow only PDF and DOCX (question Q9). | P2 |

## D. Cloud Functions

| # | Finding | Fix | Sev |
|---|---|---|---|
| D1 | No email gate (A1). | Shared `guards.js`: `requireVerified`, `requireNotDisabled`, `requireRole`. | P0 |
| D2 | Roles and disabled state come from the token and live up to about 1 hour. | Staff functions: `getAuth().getUser(uid)` and check `disabled` and the claim. Money functions: read `users/{uid}.status` inside the same transaction. `setUserDisabled` must also call `revokeRefreshTokens`. | P0 |
| D3 | `getPublicJobs` returns 500 full documents per call, including removed and closed jobs. Each call costs 500 reads. | Direct paginated query (20 per page, `startAfter`) with an index on `removed` + `createdAt`. | P0 (cost) |
| D4 | `spendCoins` lets the client choose the amount and note. Today only `createJob` charges, but any future priced feature would trust the browser. | Delete it or make it internal. Add one function per priced action with a server-side price table. | P1 |
| D5 | Free-coin farming: every verified email gets 30 coins, enough for 30 job posts, and phone numbers are not OTP-verified. | Phone OTP before the bonus, or a daily post limit plus a review step for new accounts (question Q8). | P1 |
| D6 | `createJob`: `groupId` optional although "groups hold job posts only". `spotsTotal` 0 is allowed but treated as 1 when applying. `endDate` is free text, never enforced. Each skill is unlimited length. `parseInt("12abc")` is accepted. | Require a group, make `spotsTotal` 1 to 10,000, store `endDate` as a timestamp and enforce it, cap skills at 40 characters, staff (admin, super-admin) may post but not apply or use the drive. | P1 |
| D7 | `createJobApplication`: `lastActivity` written as a server timestamp (job uses a number), `spotsFilled` never changes (no accept flow), no applicant counter, super-admins allowed. | Store numbers, add `applicantCount` in the same transaction, add `decideApplication`. | P1 |
| D8 | `grantCoins` has no request ID (a double click pays twice), no audit entry, and duplicates the welcome-bonus code from `ensureMyWallet`. | `requestId` document `coinGrants/{requestId}` created in the transaction. Shared `ensureWalletTx` helper. | P1 |
| D9 | `setUserRole`: no audit entry, no `admin` claim, `getUser` called twice, no check that the target email is verified before giving staff power. | Fix with the shared staff check. | P1 |
| D10 | `listAuthUsers` loads every account into memory and sends all emails to the browser. | 100 per page, server-side search. Audit every call. | P2 |
| D11 | `syncMyAccount` stores `photoURL` of any form. When public profiles arrive, anyone's browser would load that URL (tracking). | Accept `https:` only, or host avatars yourself. | P2 |
| D12 | Three codebases repeat `initializeApp`, `setGlobalOptions` and the guards. | One codebase with modules. You can still deploy one function at a time with `--only functions:name`. | P2 |
| D13 | No App Check. The site and the Firebase key are public. Any script can call your functions. | Turn on App Check (reCAPTCHA Enterprise) in monitor mode, then enforce with `enforceAppCheck: true`. Restrict the browser API key by HTTP referrer. | P1 |
| D14 | `package.json` says `"node": "24"`. | Confirm that Cloud Functions supports it in your region today; if not, deploys will fail. | P2 |

## E. Data model

1. **One `users/{uid}` collection with a `role` field instead of `users` / `admins` / `superAdmins`.** Removes the carry-over and delete logic in `syncMyAccount`, the three reads in `grantCoins`, rule gap B5, and makes deletion simpler. The role claim stays the authority.
2. **Public profile `profiles/{uid}`** (handle, display name, avatar). Fixes "poster shown only as user". Written by a function, never contains phone or email.
3. **Thread documents** `jobs/{jobId}/threads/{applicantId}` holding `participants`, `lastMessageAt`, `unread`. Needed for an inbox and for the 90-day clean-up.
4. **Counters**: `applicantCount`, `acceptedCount` on the job.
5. **Retention**: store `expireAt` on jobs and trainings. Firestore TTL can delete the parent document but not its subcollections, so a daily function with `recursiveDelete` is needed for jobs.

## F. Browser code

| # | Finding | Sev |
|---|---|---|
| F1 | `api.js` is an in-memory mock database next to the real calls. Payment, KYC, trainings, reports and the private session link all "succeed" locally. If shipped, a learner sees "paid" without paying. | P0 before launch: show "Coming soon" instead of fake success. |
| F2 | `cdn.tailwindcss.com` is a development tool: it compiles styles in the browser on every page load, slows first paint and cannot work with a Content Security Policy. | Build the CSS once (Tailwind CLI). P1 |
| F3 | `Cache-Control` meta tags do nothing on GitHub Pages. Cache busting relies on you editing `?v=` by hand in three places. | A build step with hashed file names, or Firebase Hosting. P1 |
| F4 | `app.js` is 7,310 lines with 78 `innerHTML` uses. In a sample I found user data escaped with `escHtml`, so I found no live XSS, but `escHtml` does not escape `'`, and one missed spot is enough. | Safe `html` template helper that escapes by default; split the file into modules. P1 |
| F5 | Leftover group-chat code: a 5-second `setInterval` is created after every send. Chat is off, so this is dead code. | Delete. P2 |
| F6 | `Math.random()` builds file IDs and the handle changes on every load. | `crypto.randomUUID()`, and create the handle once on the server. P2 |
| F7 | KYC: `kycVerified = true` is set in the browser in five places (`api.js:136`, `app.js:4567, 4572, 5816, 5820`). The docs already flag a verified email counting as KYC. | Remove client writes; keep `emailVerified` and `kycStatus` separate. P1 |

## G. Suggested order

0. **Foundation (1 to 2 days):** put the code in git with rules, indexes and the bootstrap script; add `firestore`/`storage` to `firebase.json`; compare live rules with the console; delete backup files; restrict the API key; confirm A1 (deployed or not).
1. **Make the rules true (B1 to B7, C1, C5)** with emulator tests, then deploy.
2. **Shared guards + audit helper + unified `users` collection (D1, D2, D9, E1).**
3. **Finish the hiring loop:** `getMyApplications`, `getJobApplicants`, `decideApplication`, `withdrawApplication`, `closeJob`, `removeJob`, resume URL, notifications, job chat.
4. **Profile, delete-account, reports, group join/leave, pagination.**
5. **Money:** PhonePe server-side (order, signed webhook, status re-check, idempotent), trainings, KYC.
6. **Scheduled clean-up, referrals, App Check enforcement, CI, tests.**
