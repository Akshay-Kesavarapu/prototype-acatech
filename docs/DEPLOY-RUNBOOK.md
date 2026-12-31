# Deploy runbook

Current job/training deletion policy and deployment steps are in
[JOB-LIFECYCLE.md](JOB-LIFECYCLE.md). That policy supersedes the retention periods
in the historical fix notes below.

## Where things run (read this first)
- **Firebase = the backend only**: sign-in (Authentication), database (Firestore), file storage (Storage) and the server functions. Every `firebase deploy --only …` command in this file updates the backend. Firebase Hosting is **not** used. Never run plain `firebase deploy`.
- **The website now = a prototype on GitHub Pages**, used to build and check the backend. After a fix, push the website files to GitHub as usual; each fix lists its website version (the `?v=` number in `index.html`, which makes browsers load the new files).
- **The real website = Hostinger, later.** See "Putting the website on Hostinger" at the end when the time comes.

# Fixes 1 and 2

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
- Website files changed: `api.js`, `index.html` (upload to Hostinger once the website is live).
- Old function deletion: see `docs/DELETE-CHECKLIST.md`.

## Rollback
Rules: re-publish the old text in the console (Firestore, Rules, History). Functions: `git revert` and redeploy that codebase only.

## Fix 3: job loop (18 Dec 2026)
New functions in the `groups` codebase: `getMyJobApplications`, `decideApplication`, `withdrawApplication`, `closeJob`, `removeJob`, `getResumeLink`. A new index lets the server list applications sent to a poster's jobs.

```powershell
firebase deploy --only firestore:indexes
firebase deploy --only functions:groups
```
Wait until the new index shows **Enabled** (Firestore, Indexes, Single field) before testing "My postings". Then website version `?v=20261218_2`.

Notes:
- Resume links do not expire (owner decision). Anyone who gets a link can open the file until the file is deleted.
- Applications made before this fix have no applicant name or job title stored; they show "Applicant" / the live job title.
- In-app notifications are written by the server, but the website's bell still reads only its own memory. Wiring the bell is a separate fix.
- Removing a job with more than about 450 waiting or accepted applicants would exceed Firestore's 500-writes limit for one transaction. Fine for now.

## Fix 4: job chat (18 Dec 2026)
New functions in the `groups` codebase: `sendJobMessage`, `getJobMessages`. Changed: `decideApplication`, `withdrawApplication`, `closeJob`, `removeJob` now start the 5-day countdown for chats that become read-only.

```powershell
firebase deploy --only functions:groups
```
The website reads messages live using the Firestore rules from Fix 1 (`jobs/{jobId}/threads/{applicantId}/messages`), so those rules must be the deployed ones. Website version `?v=20261218_3`.

Notes:
- Chat is free and is not 90-day activity. One message per second per person.
- Read-only chats get `chatReadOnlyAt` and `chatDeleteAfter` (5 days later) on the application. Nothing deletes them yet: the scheduled clean-up fix will, and it must skip chats with an open report.
- No notification is sent per message yet (the bell is not wired).

## Fix 5: caching and paging (18 Dec 2026)
New functions in `groups`: `getGroupJobs`, `getGroups`, `getMyJobs`. Changed: `getPublicJobs` (20 per page + cursor), `createJob`/`removeJob` (keep each group's latest post and post count), every job write now sets `updatedAt`. New collection `feeds` (server only; clients have no access). Five job indexes.

```powershell
firebase deploy --only firestore:indexes
firebase deploy --only functions:groups
```
Wait until all indexes show **Enabled** (Firestore, Indexes, Composite) before testing. Website version `?v=20261218_4`.

Freshness (owner decision): job posts within 2 minutes (1 min server + 1 min browser), groups list within 5 minutes (2 + 3). Your own new post shows immediately.

Notes:
- Jobs created before this fix have no `updatedAt`, so a change to them only shows after a full feed rebuild. Test data only.
- Groups created before this fix show 0 posts and no preview until their next post.
- Search on the Jobs page searches the jobs loaded so far (20 per page). Searching all jobs needs a search service later.
- The staff Jobs screen lists only jobs already loaded on that device.

## Fix 6: staff rules, staff accounts, 10 MB per user (19 Dec 2026)
Changed functions:
- `default` codebase: new `createStaffAccount`; `setUserRole` now refuses every change (people are never moved between roles).
- `groups` codebase: staff post for free and have no wallet (`createJob`, `ensureMyWallet`, `getMyWallet`); `grantCoins` refuses staff; `saveDriveFileMetadata` enforces 10 MB per user; new `deleteDriveFile`, `getDriveUsage`, and the upload trigger `enforceDriveQuota` (Storage, asia-south1).

```powershell
firebase deploy --only functions:groups
firebase deploy --only functions:default
```
The first deploy of `enforceDriveQuota` may ask to enable Eventarc / grant the Storage service account a role: answer yes. Website version `?v=20261219_1`.

Notes:
- New staff: Roles page, "Add an admin or super-admin". The email must never have been used on HireTrainers. They get Firebase's set-password email, then verify their email on first sign-in.
- Super-admins switch between the console and the normal app with "Post & chat" / "Console".
- Existing test staff accounts keep any old wallet document; it is simply no longer used.
- `setUserRole` is now on docs/DELETE-CHECKLIST.md (delete only after you confirm).

## Fix 7: join groups, repost, growing message boxes (19 Dec 2026)
Changed functions, all in the `groups` codebase:
- New: `joinGroup`, `leaveGroup`, `repostJob`.
- Changed: `getGroups` (says which groups you joined, plus member counts), `getGroupJobs` (members and staff only), `createJob` (posting in a group needs membership; staff exempt).

`enforceDriveQuota` still can't deploy until the IAM roles from Fix 6 are granted, so deploy these six by name:

```powershell
firebase deploy --only "functions:groups:joinGroup,functions:groups:leaveGroup,functions:groups:repostJob,functions:groups:getGroups,functions:groups:getGroupJobs,functions:groups:createJob"
```
No new indexes or rules. Website version `?v=20261219_3`.

Owner decisions:
- Users join a group to read and post in it. Joining is free and instant, and they can leave any time; their own jobs and applications stay. Staff see and post in every group without joining.
- The Jobs page still lists every open job to everyone.
- Repost = the same job (same applicants and chats) moves to the newest place, its 90-day clock restarts, 1 coin (free for staff). Open or closed jobs (a closed job reopens and its waiting applicants' chats open again); never removed jobs. At most once every 24 hours.
- Message boxes start at one line and grow up to about a third of the screen. Job cards in groups are at most 560px wide.

Notes:
- Nobody has joined any group yet, so after this deploy every user (including people who already posted) sees all groups under "Other groups" and must join. Test data only.
- Because the Jobs page lists every open job, a group's OPEN jobs can still be read there by non-members. Joining hides only the group feed (which also shows closed jobs).
- A repost changes the job's `createdAt` (its place in the lists). `firstPostedAt` keeps the original time; `repostCount` and `lastRepostAt` are stored too.

## Fix 8: repost as a new message, attachments, group info, link blocking, optional KYC (19 Dec 2026)
Changed functions, all in the `groups` codebase:
- New: `updateGroupInfo` (staff set a group's description and icon).
- Changed: `createJob` (no duplicates when the same post is sent twice, attachment, invite-link check), `repostJob` (free, every 2 hours, new message), `removeJob` (deletes the attachment at once), `createGroup` (description), `getGroups` (description and icon), `sendJobMessage` (invite-link check), `getResumeLink` (shares the download-link code).

Storage rules changed: new `jobFiles/{uid}/{requestId}` (attachments) and `groupIcons/{groupId}/{fileName}` (icons).

```powershell
firebase deploy --only storage
```
```powershell
firebase deploy --only "functions:groups:createJob,functions:groups:repostJob,functions:groups:removeJob,functions:groups:createGroup,functions:groups:getGroups,functions:groups:updateGroupInfo,functions:groups:sendJobMessage,functions:groups:getResumeLink"
```
If Fix 7 is not deployed yet, also add `functions:groups:joinGroup,functions:groups:leaveGroup,functions:groups:getGroupJobs` to the list. Website version `?v=20261219_4`.

Owner decisions:
- Repost: free, once every 2 hours, from the Repost button beside the job title in the group (picks one of your jobs in that group). The job appears again as a new message at the bottom; earlier messages stay. Not offered under Jobs > Posted. Removing the job removes every one of its messages.
- Attachment: one PDF, JPG, PNG, XLSX, DOC or DOCX per post, at most 5 MB, not counted in the 10 MB drive. Anyone who can see the post can open it. Deleted as soon as the job is removed.
- Group info: tap the group name to see icon, description, members, posts and created date. Staff set description (500 characters) and icon (JPG/PNG, 1 MB) when creating a group or later with "Edit info".
- Invite links to WhatsApp, Telegram, Discord, Signal and similar groups are refused in job posts, group descriptions and job chat. Ordinary links are allowed.
- KYC is optional everywhere. A KYC-verified user gets a blue tick; it changes nothing they can do.
- Long posts and chat messages show "Read more" (limits unchanged).
- On reload a loading ring shows until the sign-in is checked.

Notes:
- Only the newest 50 posting times of a job are kept, so a job reposted more than 49 times loses its oldest messages.
- A removed job's messages disappear at once, and its attachment file is deleted at once. The job record itself stays hidden until the scheduled clean-up (not built yet) deletes it after its 5-day chat window.
- An attachment uploaded for a post that was never sent stays in Storage until the scheduled clean-up removes it.
- Attachments are not scanned, so a link inside a PDF can't be blocked.
- The blue tick shows for the signed-in person only. Showing it next to other people's names needs the server to send each poster's KYC status, which comes with the KYC feature itself.
- An expanded "Read more" in job chat collapses again when a new message arrives.

## Fix 9: notifications bell (19 Dec 2026)
Changed functions, all in the `groups` codebase:
- New: `getMyNotifications`, `markNotificationsRead`.
- Changed: every function that writes a notification now also keeps the unread count (`createJobApplication`, `decideApplication`, `withdrawApplication`, `removeJob`, `deleteDriveFile`, `grantCoins`); `sendJobMessage` notifies the other person (one notice per chat); `getJobMessages` clears that notice when the chat is opened.

Firestore rules changed: `notifications/{uid}` (the unread count) can be read by its owner; nobody writes notifications from the app any more (marking read goes through a function).

```powershell
firebase deploy --only firestore:rules
```
```powershell
firebase deploy --only "functions:groups:getMyNotifications,functions:groups:markNotificationsRead,functions:groups:createJobApplication,functions:groups:decideApplication,functions:groups:withdrawApplication,functions:groups:removeJob,functions:groups:deleteDriveFile,functions:groups:grantCoins,functions:groups:sendJobMessage,functions:groups:getJobMessages"
```
Website version `?v=20261219_5`; this version also moves the Repost button beside the job title and fixes the "-1m" time.

Owner decisions:
- The bell shows: new application, accepted or rejected, withdrawn, job removed, new chat messages (one notice per conversation, cleared when the chat is opened) and coins granted.
- The newest 50 per person are kept. Tapping one opens its screen and marks it read; "Mark all as read"; red unread count on the bell.

Notes:
- Notifications written before this fix stored their time differently; they may sort below new ones. Test data only.
- The red count updates live; if an ad blocker stops the live connection it refreshes every minute.

## Fix 10: reports, block and mute (19 Dec 2026)
Changed functions, all in the `groups` codebase:
- New: `submitReport`, `getReports`, `getReportedChat`, `resolveReport`, `setBlocked`, `setMuted`, `getMyBlockList`.
- Changed: `sendJobMessage` and `getJobMessages` (block, staff-closed chats, mute), `createJobApplication`, `withdrawApplication`, `deleteDriveFile` (mute), `removeJob` (its code is now shared with `resolveReport`; same behaviour).

No rule or index changes: the new `reports` collection is server-only (the catch-all rule already denies the app).

```powershell
firebase deploy --only "functions:groups:submitReport,functions:groups:getReports,functions:groups:getReportedChat,functions:groups:resolveReport,functions:groups:setBlocked,functions:groups:setMuted,functions:groups:getMyBlockList,functions:groups:sendJobMessage,functions:groups:getJobMessages,functions:groups:createJobApplication,functions:groups:withdrawApplication,functions:groups:deleteDriveFile,functions:groups:removeJob"
```
Website version `?v=20261219_6`.

Owner decisions:
- Job posts and chats can be reported (Report on a job; ⋮ → Report in a chat). One open report per person per item.
- Staff (admin and super-admin) see reports on the Reports page, read the whole reported chat while the report is open (each look is audited), and close every report with a note: chat → make read-only or leave it; job → keep or remove (reason required).
- Only the reporter is told the outcome (bell). The reported person is not told about the report.
- Block (chat ⋮ menu, undo from Me → Blocked and muted people): every chat between the two becomes read-only; applying is still allowed; the other person only sees "This chat is closed."
- Mute notifications: no bell notices caused by that person (messages, applications, withdrawals). Messages still arrive.

Notes:
- The scheduled clean-up (not built yet) must skip chats whose application has `openReports` above 0.
- A chat closed by a block has no 5-day deletion countdown, so unblocking restores it.
- A staff-closed chat (`chatClosedByStaff`) does get the normal 5-day countdown.
- Reports made before this fix existed only on the device that made them; they are not on the server.

## Fix 11: trainings step 1 and 60-day jobs (19 Dec 2026)
New functions, all in the `groups` codebase: `submitTrainingRequest`, `getMyTrainingRequests`, `getTrainingRequests`, `decideTrainingRequest`, `createTraining`, `getTrainings`, `joinTraining`, `getMyLearning`, `getTrainingLink`, `setTrainingLink`.

Index change: My Learning looks up a person's enrolments across all trainings, which needs a single-field override for `enrollments.uid`. Deploy the index first and wait until the Firebase console shows it as Enabled (a few minutes).

```powershell
firebase deploy --only firestore:indexes
```
```powershell
firebase deploy --only "functions:groups:submitTrainingRequest,functions:groups:getMyTrainingRequests,functions:groups:getTrainingRequests,functions:groups:decideTrainingRequest,functions:groups:createTraining,functions:groups:getTrainings,functions:groups:joinTraining,functions:groups:getMyLearning,functions:groups:getTrainingLink,functions:groups:setTrainingLink"
```
No rule changes: `trainingRequests`, `trainings` and their `enrollments` and `private` parts are server-only. Website version `?v=20261219_8`.

Owner decisions:
- Users send a training request (Trainings → Request a training). The trainer's name, email and mobile are taken from their account by the server, never typed. The trainer fills: course title, LinkedIn profile, demo video link (optional), course content, fee, start date, end date (last session) and session times.
- Staff review on Trainings → Requests. Approve opens the New training form filled in from the request: the trainer's name is locked (from their account), the other details can be corrected, staff add the private session link (optional) and press "Approve and publish". The server checks the details again (a start date that has passed is refused) and records in the audit log which fields staff changed. Reject needs a reason. Decisions are final; the trainer is told in the bell. Corrections happen outside the app.
- Staff can publish a training directly (Trainings → New training) and add or change the private link later (training ⋮ menu).
- Free trainings can be joined now. Paid trainings show "Payments open soon" until PhonePe (step 2). No seat limit.
- The private session link is shown only to people who joined, the trainer and staff.
- Refunds: payments are final; if HireTrainers cancels a training, everyone who paid is refunded. The 48-hour refund promise is removed.
- Trainers are paid outside the app.
- Jobs are now removed after 60 days without activity (was 90). Activity = posting, repost, new application, decision. The old website-side 30-day hiding and the "Simulate 26 quiet days" test button are removed.

Notes for the scheduled clean-up (not built yet):
- Remove jobs after 60 quiet days; delete read-only chats 5 days later except those with `openReports` above 0; delete trainings 2 days after `endAt`.
- Trainings and enrolments made before this fix existed only on the device that made them; they are not on the server.

## Fix 12: daily clean-up (19 Dec 2026)
New function in the `groups` codebase: `dailyCleanup`, a scheduled function that runs every day at 03:00 India time. Changed: `removeJob` and `resolveReport` (applicant notices, shared removal code), `getMyLearning` (Completed records).

Index change: the clean-up finds chats due for deletion across all jobs, which needs a single-field override for `applications.chatDeleteAfter`. Deploy the index first and wait until it shows as Enabled.

```powershell
firebase deploy --only firestore:indexes
```
```powershell
firebase deploy --only "functions:groups:dailyCleanup,functions:groups:removeJob,functions:groups:resolveReport,functions:groups:getMyLearning"
```
The first deploy of a scheduled function may ask to turn on the Cloud Scheduler API; answer yes. (Cloud Scheduler gives 3 jobs a month free per billing account; this is one.) Website version `?v=20261219_9`.

To check it: Google Cloud console → Cloud Scheduler shows the job `firebase-schedule-dailyCleanup-asia-south1`; "Force run" runs it now. Each run writes one `dailyCleanup` entry in the audit log with the counts, and the function logs show "Daily clean-up finished".

Owner decisions:
- Day 57 without activity: the poster gets a bell notice "Your job will be removed in 3 days. Repost it to keep it." Day 60 (and at least 3 days after that notice): the job is removed; the poster and applicants are told. Jobs that are already older than 60 days get the warning first, then go 3 days later.
- When any job is removed (poster, staff or clean-up), applicants still connected to it (waiting or accepted) are told that the job and its chat will be deleted in 5 days. Rejected and withdrawn people are not told: their chat already became read-only when they were rejected or withdrew, with its own 5-day countdown.
- Read-only chats are deleted 5 days after they became read-only, unless a report on them is open. Chats closed by a block have no countdown.
- Removed jobs, with all their applications and chats, are deleted 5 days after removal, unless a report about the job or one of its chats is open.
- Trainings are deleted 2 days after the last session. People who joined keep the title, trainer and dates in My Learning under "Completed".
- Job attachments that no live job uses (uploaded but never posted) are deleted after one day.
- Runs at 03:00 India time.

Notes:
- Each step handles at most 200 items a run; anything left over goes the next day. One step failing does not stop the others (the audit entry lists failed steps).
- A training that has payment records (step 2) is never deleted by the clean-up. Payment records must be kept for accounts and tax; decide with step 2 how long and where.

## Fix 13: delete account (19 Dec 2026)
New functions in the `groups` codebase: `requestAccountDeletion`, `cancelAccountDeletion`. Changed: `dailyCleanup` (deletes accounts whose 7 days are over), `removeJob` and `resolveReport` (shared removal code). Changed in the `accounts` codebase: `syncMyAccount` (tells the app the deletion date).

`lib/guards.js` changed (a locked account is refused with "This account is set to be deleted"). Almost every `groups` function uses it, so redeploy all of them. They are listed by name because `enforceDriveQuota` still cannot be deployed (missing IAM permissions); it is left out on purpose. The `default` codebase does not need redeploying (its functions are staff-only, and staff accounts cannot be deleted). In `accounts`, only `syncMyAccount` changed.

```powershell
firebase deploy --only "functions:groups:createGroup,functions:groups:updateGroupInfo,functions:groups:joinGroup,functions:groups:leaveGroup,functions:groups:ensureMyWallet,functions:groups:getMyWallet,functions:groups:grantCoins,functions:groups:createJob,functions:groups:getPublicJobs,functions:groups:getGroupJobs,functions:groups:getGroups,functions:groups:getMyJobs,functions:groups:sendGroupMessage,functions:groups:getGroupMessages,functions:groups:saveDriveFileMetadata,functions:groups:createJobApplication,functions:groups:getMyJobApplications,functions:groups:decideApplication,functions:groups:withdrawApplication,functions:groups:closeJob,functions:groups:repostJob,functions:groups:removeJob,functions:groups:getResumeLink,functions:groups:sendJobMessage,functions:groups:getJobMessages,functions:groups:deleteDriveFile,functions:groups:getDriveUsage,functions:groups:getMyNotifications,functions:groups:markNotificationsRead,functions:groups:setBlocked,functions:groups:setMuted,functions:groups:getMyBlockList,functions:groups:submitReport,functions:groups:getReports,functions:groups:getReportedChat,functions:groups:resolveReport,functions:groups:submitTrainingRequest,functions:groups:getMyTrainingRequests,functions:groups:getTrainingRequests,functions:groups:decideTrainingRequest,functions:groups:createTraining,functions:groups:getTrainings,functions:groups:joinTraining,functions:groups:getMyLearning,functions:groups:getTrainingLink,functions:groups:setTrainingLink,functions:groups:requestAccountDeletion,functions:groups:cancelAccountDeletion,functions:groups:dailyCleanup"
```
```powershell
firebase deploy --only "functions:accounts:syncMyAccount"
```
No rule or index changes. Website version `?v=20261219_10`. Fix 11 and Fix 12 must be deployed first.

Owner decisions:
- Me → Delete account: the user types DELETE (no password). Staff accounts cannot be deleted this way.
- The account is locked at once and signed out on every device. It is deleted for good after 7 days by the daily clean-up.
- Signing in during the 7 days shows "Keep my account" or "Sign out" (chosen instead of cancelling silently, so signing in just to look does not cancel it).
- On deletion: jobs they posted are removed (applicants told; deleted 5 days later); their open applications are withdrawn (posters told) and their name and resume are taken off every application; chats get the normal 5-day countdown; resume drive, job attachments, wallet and coins, notifications, My Learning records, enrolments, training requests, their profile and their sign-in are deleted. Reports stay for staff with the name replaced by "Deleted user".
- Signing up again with the same email starts fresh, with 30 welcome coins again.
- If they are the trainer of a training that has not ended, every admin and super-admin gets a bell notice when deletion is asked for, cancelled, and done. The training stays listed under the trainer's name; staff take it over.

Notes:
- An account that staff disable during the 7 days is not deleted (staff are dealing with it).
- While locked, the person's jobs stay listed until deletion; applicants can still apply.


## Fix 14: App Check, step 1 = watch (19 Dec 2026)
App Check proves that calls come from the HireTrainers website, so a script elsewhere that copies the public Firebase settings cannot use the functions, database or storage.

What changed:
- `firebase.js`: starts App Check with reCAPTCHA Enterprise once `APP_CHECK_SITE_KEY` is filled in. While it is empty, App Check is off and nothing changes.
- `lib/guards.js` (all three folders) and every `index.js`: every callable function goes through `appCheckedCall`. `APP_CHECK_MODE = "watch"`: calls without a valid token still work, but each is logged as "App Check: call without a valid token".

Deploy all callable functions (the wrapper changed in every codebase). This list already includes everything from Fix 13. `enforceDriveQuota` is left out on purpose (still blocked; it is a Storage trigger, App Check does not apply to it).
```powershell
firebase deploy --only "functions:groups:createGroup,functions:groups:updateGroupInfo,functions:groups:joinGroup,functions:groups:leaveGroup,functions:groups:ensureMyWallet,functions:groups:getMyWallet,functions:groups:grantCoins,functions:groups:createJob,functions:groups:getPublicJobs,functions:groups:getGroupJobs,functions:groups:getGroups,functions:groups:getMyJobs,functions:groups:sendGroupMessage,functions:groups:getGroupMessages,functions:groups:saveDriveFileMetadata,functions:groups:createJobApplication,functions:groups:getMyJobApplications,functions:groups:decideApplication,functions:groups:withdrawApplication,functions:groups:closeJob,functions:groups:repostJob,functions:groups:removeJob,functions:groups:getResumeLink,functions:groups:sendJobMessage,functions:groups:getJobMessages,functions:groups:deleteDriveFile,functions:groups:getDriveUsage,functions:groups:getMyNotifications,functions:groups:markNotificationsRead,functions:groups:setBlocked,functions:groups:setMuted,functions:groups:getMyBlockList,functions:groups:submitReport,functions:groups:getReports,functions:groups:getReportedChat,functions:groups:resolveReport,functions:groups:submitTrainingRequest,functions:groups:getMyTrainingRequests,functions:groups:getTrainingRequests,functions:groups:decideTrainingRequest,functions:groups:createTraining,functions:groups:getTrainings,functions:groups:joinTraining,functions:groups:getMyLearning,functions:groups:getTrainingLink,functions:groups:setTrainingLink,functions:groups:requestAccountDeletion,functions:groups:cancelAccountDeletion,functions:groups:dailyCleanup"
```
```powershell
firebase deploy --only "functions:accounts:syncMyAccount"
```
```powershell
firebase deploy --only "functions:default:setUserRole,functions:default:createStaffAccount,functions:default:listAuthUsers,functions:default:setUserDisabled"
```
Website version `?v=20261219_11`.

### Your steps in the console (once)
1. Firebase console → your project → **Build → App Check** → **Get started** → **Apps** tab → click your web app → choose **reCAPTCHA Enterprise**. If asked, turn on the reCAPTCHA Enterprise API.
2. It asks for a site key. Open **Google Cloud console → Security → reCAPTCHA** → **Create key**:
   - Display name: `HireTrainers website`; Application type: **Web**.
   - Domains: the GitHub Pages address of the prototype (`<name>.github.io`) now; add the Hostinger addresses (for example `hiretrainers.in`, `www.hiretrainers.in`) when the real website goes live. Do not add `localhost`.
   - Leave the checkbox challenge OFF (score-based, invisible to users). Create, then copy the **key ID**.
3. Paste that key ID in App Check and press **Save** (leave the token time at the default).
4. Send me the key ID. It is a public site key, safe to share and to put in Git (not like the PhonePe keys). I put it in `firebase.js`; you push the prototype to GitHub Pages as usual.
5. Local testing on your computer: open the site on `localhost`, open the browser console (F12), copy the line "App Check debug token: …", then in App Check → Apps → ⋮ → **Manage debug tokens** → add it. Never send this debug token to anyone or put it in code.

### Watching (about a week after the key is live)
- Firebase console → App Check → **APIs** tab: Cloud Firestore and Cloud Storage show verified and unverified requests. Most should be verified.
- Google Cloud console → **Logging** → search `App Check: call without a valid token` to see function calls that would be refused.

### Step 2 = enforce (later, after the week)
- Firestore and Storage: App Check → APIs → each → **Enforce**.
- Functions: I change `APP_CHECK_MODE` to `"enforce"` in `lib/guards.js`, and you redeploy the three commands above.
- Old browser tabs from before the key went live will need a reload.

Cost: reCAPTCHA Enterprise has a free monthly allowance (check the reCAPTCHA pricing page in Google Cloud). One check happens about once an hour per open browser, so a small site stays within it.

## Fix 15: post on behalf of someone, preview before posting (20 Dec 2026)
Changed functions in the `groups` codebase: `createJob` (stores the "on behalf of" contact), `createJobApplication` (refuses applications to such posts).

```powershell
firebase deploy --only "functions:groups:createJob,functions:groups:createJobApplication"
```
No rule or index changes. Website version `?v=20261220_1` (the website is a prototype for testing the backend and is not hosted for now).

Owner decisions:
- Under the message box in a group, and at the end of the form: a tick box "Post on behalf of" (off by default). Ticked, it shows "Name (optional)" and "Phone number".
- Such a post has no Apply button (and no spots). It shows "Contact {name} on {phone} for the training and details." to everyone who sees it, with tap-to-call; the Jobs list shows "Contact to apply" and the job page a Call button.
- Indian mobile numbers only: 10 digits starting 6 to 9; +91, 91 or a leading 0 are accepted. Stored as +91XXXXXXXXXX.
- No permission tick for sharing the number.
- Every post (message box or form) first shows a preview, "Check your post", with Post and Edit. Nothing is sent until Post.
- Costs the same as any post (1 coin; free for staff). Repost, remove, report and the 60-day clean-up work as for any job.

Also fixed: the form's "Post role" button did nothing (it read the job title from a name that did not exist). It is now "Preview".

## Fix 16: "Post on behalf of" moved into the preview, wrong-group fix, no counts on groups (20 Dec 2026)
Changed function in the `groups` codebase: `createJob`.

```powershell
firebase deploy --only "functions:groups:createJob"
```
Website version `?v=20261220_2`.

Owner decisions:
- The "Post on behalf of" tick box (with Name (optional) and Phone number) is now in the "Check your post" preview, for posts from the message box and from the form. It is no longer under the message box or in the form. The preview updates as the number is typed.
- The groups list no longer shows a count bubble on each group; the post count is in the group info.

Wrong-group fix: a post keeps one ID until it is published (so a retry never posts twice). That ID was shared across groups, so after a failed try, posting again in another group could return the post from the first group. Now the ID belongs to one group (message box and form), and `createJob` refuses an ID that was already used in another group ("This post was already published in another group").


## Putting the website on Hostinger (when you are ready)
1. **Upload only the website files** to `public_html` (hPanel → File Manager, or FTP): `index.html`, `app.js`, `api.js`, `auth.js`, `firebase.js`, `styles.css` and the images/logo files. Do **not** upload `functions*`, `tests`, `docs`, `node_modules`, `.claude`, `firebase.json`, `.firebaserc` or any `*.rules` file.
2. **HTTPS**: in hPanel turn on the free SSL certificate and "Force HTTPS". Google sign-in and App Check need HTTPS.
3. **Firebase sign-in must know the domain**: Firebase console → Authentication → Settings → **Authorized domains** → Add domain: `hiretrainers.in` and `www.hiretrainers.in`. Without this, Google sign-in on the live site fails with "unauthorized domain". Keep the `github.io` entry while the prototype is still used; remove it when the prototype is retired.
4. **App Check**: add the Hostinger domains to the reCAPTCHA key (Fix 14, step 2).
5. **Caching**: Hostinger may cache files (LiteSpeed Cache / CDN). The `?v=` number makes browsers fetch the new `app.js`, `api.js`, `auth.js` and `styles.css`, but `firebase.js` has no `?v=`: after changing it, purge the cache in hPanel (Website → Cache Manager / CDN → Purge all).
6. **Check after upload**: open the site in a private window, sign in, open Groups and Jobs. If something fails, open the browser console (F12) and send me the red error lines.

## Fix 17: the poster's real name on posts (20 Dec 2026)
Changed: `createJob` (`groups`) stores the poster's name on the job; `syncMyAccount` (`accounts`) copies a changed name onto the person's live jobs.

```powershell
firebase deploy --only "functions:groups:createJob,functions:accounts:syncMyAccount"
```
Website version `?v=20261220_3` (push the prototype to GitHub Pages).

Owner decision: posts show the poster's real (display) name instead of the made-up "user-1234" handle, which was random per browser (other people's posts showed "user-unknown"). Posts with no saved name show "HireTrainers user". Removed posts keep the old name.

Notes: posts made before this fix have no stored name and keep showing "HireTrainers user" (test data only; delete them or post again). When someone changes their name, their live posts get the new name the next time the app saves their profile (sign-in or profile save).

## Fix 18: staff screens on the server (20 Dec 2026)
New functions in the `groups` codebase: `getStaffOverview`, `getAuditLog`, `adminDeleteAccount`. Changed: `grantCoins` (finds the person by email). The Users page uses the existing `listAuthUsers` (`default` codebase).

```powershell
firebase deploy --only "functions:groups:getStaffOverview,functions:groups:getAuditLog,functions:groups:adminDeleteAccount,functions:groups:grantCoins"
```
No rule or index changes. Website version `?v=20261220_4` (push the prototype to GitHub Pages).

What changed (these screens used browser-only data before; nothing reached the server):
- **Grant coins** (super-admin): enter the user's email, amount and reason. The server adds the coins, writes the coin history and the audit log, and tells the user in the bell. The same grant is never paid twice on a retry.
- **Users** (super-admin): the real list of user accounts (staff accounts stay on the Roles page), with search. **Delete account** needs a reason and typing DELETE, and deletes at once: jobs removed (applicants told), applications withdrawn (posters told), files, coins, notifications and sign-in deleted. Staff accounts cannot be deleted here.
- **Overview** (staff): counts from the server: users, open jobs, groups, open reports, training requests waiting, trainings listed, removed jobs; plus the last 5 audit lines.
- **Audit log** (staff): the server's audit log, newest first, 50 at a time with "Load older entries".

## Fix 19: referral on the server (20 Dec 2026)
New functions in the `groups` codebase: `getMyReferral`, `checkReferralCode`, `applyReferralCode`. Changed: `ensureMyWallet` (pays a waiting referral once the email is verified), `dailyCleanup` (account deletion also removes the person's code).

```powershell
firebase deploy --only "functions:groups:getMyReferral,functions:groups:checkReferralCode,functions:groups:applyReferralCode,functions:groups:ensureMyWallet,functions:groups:dailyCleanup"
```
No rule or index changes (`referralCodes` and `referrals` are server-only). Website version `?v=20261220_5` (push the prototype to GitHub Pages).

Owner decisions:
- Each user (never staff) gets one code based on their first name, e.g. PRIYA42 (HT + digits if the name has no usable letters). The server makes it the first time Me is opened; it never changes, even if the name changes.
- A code can be entered ONLY on the sign-up screen (checked live while typing; the server accepts it only within 60 minutes of creating the account). One code per account; never your own; staff cannot use codes.
- When the new user's email is verified, BOTH get 10 coins (Google sign-ups are verified at once, so they are paid at once). The referrer is paid for at most 20 referrals; after that the new user still gets 10.
- Coins appear in both wallets' history ("referral") and as a bell notice.
- Me → Refer & Earn shows the code, Copy code / Copy link, and counts only: friends joined, rewarded (x/20), coins earned. No names.

Note: the old browser-only referral code is replaced; any codes made before this fix existed only in a browser.

## Fix 20: remove browser-only leftovers (20 Dec 2026)
Website only; no server deploy. Website version `?v=20261220_6` (push the prototype to GitHub Pages).

Removed (none of it reached the server, and the screens now use the server instead):
- Fake API methods: `getUsers`, `updateUserRole`, `getJobs`, `getJob`, `getEnrollment`, `getEnrolledCount`, `duplicateTraining`, `toggleHideTraining`, `deleteTraining`, `deleteAccount`, `logAudit`, and an old browser-only `getAuditLog`.
- **Bug fixed:** that old `getAuditLog` had the same name as the new server one and, being later in the file, replaced it, so the Audit log page would still have shown browser data. Now only the server version exists.
- The browser's own audit log and its notices list, the KYC "waiting actions" queue (KYC no longer blocks anything), the 48-hour expiry timer, and the local job-removal notices.
- The old training form and "paste a template" screens (replaced by the request form and the staff publish form in Fix 11).

Kept on purpose: the KYC screen (owner: leave it for now).

## Fix 21: small backend fixes, and spendCoins removed from the code (20 Dec 2026)
Website: `api.js` changed. It goes out with Fix 22 as `?v=20261220_8` (push both together to GitHub Pages).

What changed:
- **Daily clean-up can no longer get stuck.** Before, it looked only at the oldest 200 to 600 items. If those all had to be skipped (reported jobs or chats, trainings with payments, jobs warned but not yet due), nothing behind them was ever cleaned. Now it reads page after page (up to 10 pages of 200) until it has done 200 items.
- **Unused job attachments:** the clean-up now lists the storage folder 500 files at a time (up to 2,000 a day) and remembers where it stopped in `system/cleanup`, so the next day carries on from there. Before, the first 1,000 files (all in use) could hide every unused one.
- **Deleting an account** now lowers group member counts and training seat counts in one safe step, so a join at the same moment is not lost.
- **Training requests:** the "at most N waiting" check and saving the request now happen together, so two clicks at the same moment cannot get past the limit.
- **Reports:** reporting the same thing again after staff closed the first report no longer wipes staff's outcome and note. The closed report is kept under its own ID.
- **Referral:** an account that is waiting to be deleted (or is staff) cannot use a code and is not paid.
- **spendCoins removed from the code.** Nothing called it (checked on this branch and on `main`). It is **still live** in Firebase until you delete it: see `docs/DELETE-CHECKLIST.md`.
- Not changed yet: job attachment uploads still have no per-person limit. See "Still open" below.

Deploy (from `C:\develop\frontend(acatech)\prototype-acatech-foundation-rules-and-guards`):

```powershell
firebase deploy --only "functions:groups:dailyCleanup,functions:groups:adminDeleteAccount,functions:groups:submitTrainingRequest,functions:groups:submitReport,functions:groups:applyReferralCode,functions:groups:ensureMyWallet"
```

No index or rules change. Do **not** deploy the whole `groups` codebase until `spendCoins` is deleted live; if you ever do, answer **No** when it asks to delete `spendCoins`.

Check after deploy: Firebase console > Firestore > `system` > `cleanup` appears after the next daily clean-up (it holds `orphanCheckedAt`).

Still open: a signed-in, verified user can upload many 5 MB job attachments in one day (they are deleted after a day if never posted). A real limit needs either Storage rules that read Firestore (one extra permission in Google Cloud) or uploads through a function. Waiting for the owner's choice.

## Fix 22: Terms, Privacy Policy and the sign-up tick box (20 Dec 2026)
Website version `?v=20261220_8` (push the prototype to GitHub Pages). New files: `terms.html`, `privacy.html`, `legal.css`.

What changed:
- **Terms and Conditions** (`terms.html`) and **Privacy Policy** (`privacy.html`): one page each for everyone. Based on the old hiretrainers.in terms (liability, accuracy, Tamil Nadu law), rewritten for the new app (coins, job posts, chats, reports, trainings, 7-day account delete). The old "no direct contact" and "we pay trainers" rules were dropped (owner decision). The Privacy Policy lists what the app really stores and when it is deleted.
- **Sign-up page 2** (email and Google) has a required tick box: "I am 18 or older and I agree to the Terms and Conditions and the Privacy Policy". Sign-up stops with a message if it is not ticked.
- **The server records consent:** `syncMyAccount` saves `termsVersion` and `termsAcceptedAt` (the server's time) on `users/{uid}`. It accepts only the current version.
- No "Download my data" (owner decision).

Before launch (not done, needs you):
- Fill in the highlighted placeholders in both pages: company name and postal address, Grievance Officer name and email.
- Have a lawyer check both pages.
- Accounts made before this fix have no consent record. They are test accounts; if any real ones exist at launch, they will need to agree once (not built).
- If the pages change, change the version date in four places together: `terms.html`, `privacy.html`, `TERMS_VERSION` in `auth.js` and in `functions-accounts/index.js` (a test checks they match).

Deploy:

```powershell
firebase deploy --only "functions:accounts:syncMyAccount"
```

Order: deploy the function first, then push the website. (The old function ignores the new field, so nothing breaks in between; the consent is just not saved until the function is deployed.)

Check after deploy: sign up a test account, then in Firebase console > Firestore > `users` > that account, see `termsVersion: "2026-12-20"` and `termsAcceptedAt`.
