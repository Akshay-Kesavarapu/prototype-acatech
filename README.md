# HireTrainers

Firebase-backed browser application for jobs, applications, private chat, resume storage,
training courses, referrals, and staff moderation.

## Code layout

- `app.js`: browser screens, routing, and in-memory state.
- `auth.js`: registration, sign-in, email verification, and session cleanup.
- `api.js`: browser adapters for callable functions and live Firestore listeners.
- `interviews.js`: interview setup, live slot cards and booking (no rescheduling).
- `group-tools.js`: group menu, search, pinning, mute, and exit controls.
- `dms.js`: server-loaded job chat inbox and chat controls.
- `functions/`: staff account administration.
- `functions-accounts/`: profile synchronization.
- `functions-groups/`: jobs, groups, applications, chat, training, notifications, and cleanup.
- `firestore.rules`, `storage.rules`, `firestore.indexes.json`: access rules and indexes.

## Local tests

Use Node 24 (the deployed runtime), Java 21 or newer, and the locked development dependencies:

```powershell
npm ci
npm run test:functions
npm run test:rules
```

Set `JAVA_HOME` and prepend its `bin` directory to `PATH` when your default Java is older.
The first emulator run downloads the Firebase emulator runtimes. The rule-test command uses
the `demo-hiretrainers-rules` project and never connects to the production project.
Rule test files run sequentially because Storage rules read account status from Firestore.
`npm test` runs both suites. Test runners enumerate files explicitly on Windows and fail
when a test directory is empty.

Function tests use Firebase test doubles; rule tests use the real local Firestore and Storage
emulators. Neither substitutes for authenticated, role-by-role production acceptance testing.

See [review fixes and rollout notes](docs/REVIEW-FIXES-2026-12-28.md) and the
[deployment runbook](docs/DEPLOY-RUNBOOK.md) before deploying.

## Interview booking

Job posters can invite accepted applicants to select a 30-minute slot across 1–3
selected dates. All times use IST. Applicants receive the interview link after booking
Each applicant books once and the booking is final: there is no rescheduling (owner
rule, 1 Jan 2027). Booking updates a shared slot dictionary and the applicant's single
booking in one Firestore transaction. If either person has blocked the other, or the chat
is closed, no invitation card, slot list, link or booking goes through.

The schedule is fixed once invitations are sent. The same action can invite newly
accepted applicants without duplicating existing cards. The meeting link is kept in
server-only configuration; other applicants cannot read each other's booking records.

Deploy the `groups` functions codebase and Firestore rules before publishing the updated
browser assets. This adds `createJobInterview`, `getJobInterview`, and `bookJobInterview`
callables; it requires no Storage rules or IAM changes. Function tests cover concurrent
booking, final bookings and blocks, UI tests cover date counts and compact cards, and rule emulator
tests cover availability access and private configuration.

## Group controls

The group header has a separate search button and a menu ordered as Group info,
Search, Mute notifications, Pin group, Exit group. Pinning sorts a user's groups to
the top. Pin/mute preferences are stored privately on the account and cleared on exit.
Staff can pin and mute, but do not exit groups because they see all groups without joining.
Mute supports 8 hours, 1 week and Always; the server checks expiry when delivering an
alert or returning group preferences. Group info is fetched through `getGroupInfo`.

Search works like WhatsApp (owner rule, 1 Jan 2027): the search bar replaces the group
header, the group's posts load once (200 per request, reused for 2 minutes), and results
filter instantly as you type. Every word typed must appear in the post's title, text,
skills, location, pay, poster name or Job ID. Matches are highlighted, results are newest
first, and tapping one jumps to that post in the group (loading older posts if needed).

New posts do not send bell notices (owner rule, 1 Jan 2027). Like WhatsApp, a group with
posts newer than the newest one you have seen shows a "New" marker on its row (grey when the
group is muted). Each user record keeps `groupSeenAt` per group; it is written only when the
group actually has something new (when the group opens, or when you post or repost there),
so opening a group with nothing new costs nothing. Private application, chat and interview
notices stay in the bell. The old per-member `notifyGroupPost` trigger was removed.

Deploy `functions:groups` before publishing `index.html`, `app.js`, `api.js`,
`group-tools.js` and `styles.css`. New functions: `setGroupPreferences`,
`searchGroupJobs`, `getGroupInfo` (`notifyGroupPost` since removed); updated: `getGroups`, `leaveGroup`,
`getMyNotifications`, `dailyCleanup`, `adminDeleteAccount`. Existing Firestore rules
and indexes cover this feature; no Storage changes are needed.

New jobs store `jobId` equal to their server document ID. Titles are displayed with the
full ID in group posts, job lists/details, applications, search and private chat headers.
Existing jobs use their existing document IDs without changing their identity. Job
search accepts IDs as well as text. Normal and interview chat messages retain job ID
and title context on the server. Deploy `functions:groups` (including `getGroupInfo`,
`createJob`, `sendJobMessage` and interview functions) before publishing the updated UI.

## Job DMs

The user Jobs screen contains DMs, Applied and Posted. Browse is no longer exposed;
users discover/apply through groups, including group search results. Staff job moderation
continues to use its existing job list. DMs include only existing job conversations.
The server returns pinned chats first, then latest-message order, with cursor pagination.
Cost plan (1 Jan 2027): after the first load the DM list listens live to the person's own
inbox rows (`users/{uid}/jobChats`, owner-readable), so only changed rows are read; if live
updates are blocked it falls back to a server check every 30 seconds while visible. An open
chat loads the newest 50 messages ("Load older messages" pages back). While live updates work
it only checks the chat's status once a minute (`stateOnly`, no messages), and the fallback
asks only for messages newer than the newest one it has.
Existing threads are indexed in batches of 100 applications, without a 500-item cutoff.
The UI checks for new inbox activity every five seconds, pausing while a menu/dialog is open.
On desktop the inbox and selected conversation share a split view. On phones the selected
conversation fills the screen; Back returns to the inbox. Switching conversations preserves
each draft. Inbox refreshes update the list independently of the open chat.

Pin and mute preferences belong to one participant and one job conversation. Blocking
still blocks the person across job conversations. "Delete my chat" permanently removes
access to that participant's existing history via a server deletion cutoff; the other
participant and existing moderation records retain their copies. New messages bring the
chat back, and only messages after the cutoff are readable. Firestore rules enforce the
cutoff for direct reads/queries as well as callable reads. Deletion does not withdraw an
application or cancel an interview booking.

Deploy Firestore rules and indexes, then `functions:groups`, before publishing the UI:
`firebase deploy --only firestore:rules,firestore:indexes` then
`firebase deploy --only functions:groups`. Wait for the `jobChats` index to finish building.
New callables: `getMyJobChats`, `getJobChat`, `setJobChatPreference`, `deleteJobChat`.
Updated chat/interview functions write both inboxes atomically. Publish `dms.js` along
with `index.html`, `app.js`, `api.js`, `group-tools.js` and `styles.css`.

See [the approved data lifecycle](docs/DATA-RETENTION.md) and
[deployment instructions for retention and editing](docs/DEPLOY-RETENTION-AND-EDITS.md).
Permanent rule: job deletion removes applicant resume references, **never the actual
files in their personal Drive**. Drive files have no age cap and are removed by
their owner, including through the owner's account-deletion workflow.
