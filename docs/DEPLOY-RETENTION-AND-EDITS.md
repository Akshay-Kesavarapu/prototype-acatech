# Deploy approved retention and message editing

The first daily production run after a deploy applies the current rules to existing data
(see DATA-RETENTION.md). The run shares its time between steps; a step that runs out of time
stops safely, is listed as "unfinished" in the audit log, and continues the next night.

## Owner's deploy rules (always)

- Never run plain `firebase deploy`. Always use `--only` with one target type at a time:
  `firestore:rules`, `firestore:indexes`, `storage`, or `functions:<codebase>[:<function>]`.
- Never delete a deployed function unless the owner has approved that exact function.
  Approved so far: `cleanupOrphanUploads` (deleted 1 Jan 2027), `getReportedChat`
  (approved 1 Jan 2027) and `notifyGroupPost` (approved 1 Jan 2027). If a deploy asks to delete **any other** function, answer **No**.
- Deploy from an up-to-date copy: run `git pull` in the deploy folder first. A deploy from
  an old copy puts old code live.
- Deploy the server first, then publish the website straight after.

## Firebase backend

Run these from the deploy folder, one at a time, after `git pull`:

```powershell
firebase deploy --only firestore:rules --project hiretrainers-acatechnologies
```

```powershell
firebase deploy --only functions:groups --project hiretrainers-acatechnologies
```

```powershell
firebase deploy --only functions:accounts:syncMyAccount --project hiretrainers-acatechnologies
```

Only when `storage.rules` changed:

```powershell
firebase deploy --only storage --project hiretrainers-acatechnologies
```

Deploying the whole `groups` codebase updates about 75 functions. Firebase limits how many
functions can change per minute, so "429 Quota exceeded" lines and retries are normal; wait
for "Deploy complete!". When only a few functions changed, list them instead, for example
`--only functions:groups:createJob,functions:groups:repostJob`.

Relevant source files:

- `functions-accounts/index.js`
- `functions-groups/index.js`
- `functions-groups/lib/*.js` (retention, job lifecycle, chat/data/dependent/file clean-up,
  training deletion, interviews, DMs, group tools, message edits)
- `firestore.rules`
- `storage.rules`

In Cloud Scheduler verify the remaining schedules:

| Function | Schedule | Timezone |
| --- | --- | --- |
| `dailyCleanup` | `0 3 * * *` | Asia/Kolkata |
| `monthlyCleanup` | `0 4 1 * *` | Asia/Kolkata |
| `cleanupExpiredContent` | `*/15 * * * *` | Asia/Kolkata |

The second function now repairs only account job closure/restoration. Ordinary
content/upload cleanup must not retain another hourly or 15-minute job.

## Website

Publish the changed website files (see the `?v=` numbers in `index.html`) through the
existing GitHub Pages workflow straight after the backend is deployed.
Do not use plain `firebase deploy`; production frontend hosting is GitHub Pages.

## Indexes and records

Indexes and TTL are in `firestore.indexes.json`. Deploy them with:

```powershell
firebase deploy --only firestore:indexes --project hiretrainers-acatechnologies
```

- It adds the collection-group indexes the daily lookups need (`applications.status`,
  `files.deleting`). It also turns on the TTL policies (`items.expireAt` for notifications,
  `feeds.expireAt` for caches). New indexes and TTL policies can take some minutes to build.
- It turns off indexing for big text fields nobody searches by: job `template`, message
  `text`, training `content`/`schedule`, request `content`/`schedule`, report `details`,
  group `description`, and the cache arrays `items`/`entries`.
- Firebase may ask to delete indexes that are live but not in the file. The old
  `applications.chatDeleteAfter` override is no longer used, so deleting it is safe. If it
  lists anything else, answer **No** and check first.
- Deploy indexes **before** the functions, so the first daily run finds its indexes ready.

Existing application applicant/poster/file indexes and the DM indexes remain necessary. The `applications.chatDeleteAfter` collection-group
override is removed from `firestore.indexes.json` because the new source-driven
cleanup no longer queries that timer index. It becomes an optional manual removal
only **after all old cleanup functions are updated/retired**. This is separate from
the previously identified unused `jobs(removed, createdAt)` composite index.
Do not delete collections wholesale: the existing collections still support live
features. `paymentRecords` contains the independently preserved payment documents;
it is server-only and is not a copy of a deleted course.

## Verification after deployment

1. Confirm free Edit actions work for the author/sender within two hours and do not
   move the post/message, spend coins or send a new-post notice.
2. Withdraw an accepted applicant with a future booking: the slot becomes available
   to the remaining accepted applicants immediately.
3. Inspect the next daily summary and structured `overdue_purge` errors. Active staff
   receive an in-app cleanup-failure notification; investigate any overdue failures.
4. Confirm expired job/course trees and related inbox/attachment references disappear,
   while personal Drive files, limited Completed summaries and independent payments
   follow their separate rules.
5. Monitor run duration and Firestore/Storage read volume. The daily function's
   runtime limit remains 540 seconds; a platform timeout or sustained service failure
   needs operational intervention, and must not be treated as successful deletion.

Local verification: use `npm run test:functions` and `npm run test:rules`. These
tests use fakes/local emulators; production IAM, scheduler delivery and actual
production execution are verified only after deployment.
