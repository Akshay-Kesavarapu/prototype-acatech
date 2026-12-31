# Deploy approved retention and message editing

Local implementation only; this work does not deploy, push or mutate production.
The first daily production run applies the approved deadlines to existing data.

## Firebase backend

Deploy both codebases together with the rules:

```powershell
firebase deploy --only functions:groups,functions:accounts,firestore:rules,storage --project hiretrainers-acatechnologies
```

Relevant source files:

- `functions-accounts/index.js`
- `functions-groups/index.js`
- `functions-groups/lib/retention.js`
- `functions-groups/lib/job-lifecycle.js`
- `functions-groups/lib/chat-cleanup.js`
- `functions-groups/lib/data-cleanup.js`
- `functions-groups/lib/dependent-cleanup.js`
- `functions-groups/lib/file-cleanup.js`
- `functions-groups/lib/training-deletion.js`
- `functions-groups/lib/interview-release.js`
- `functions-groups/lib/message-edits.js`
- `functions-groups/lib/interviews.js`
- `functions-groups/lib/dms.js`
- `functions-groups/lib/group-tools.js`
- `firestore.rules`
- `storage.rules`

New callables: `editJobPost`, `editJobMessage`. The full groups deployment also
updates all job/application/chat/interview/report/training endpoints and triggers
that use the new deadlines. The accounts deployment updates `syncMyAccount`;
its runtime service account must be permitted to read Firebase Auth users.

Approve removal of the no-longer-exported **`cleanupOrphanUploads`** scheduled
function when the deployment prompts. If deploying selected functions instead,
remove that old hourly function explicitly after the new daily orchestrator is
deployed:

```powershell
firebase functions:delete cleanupOrphanUploads --region asia-south1 --project hiretrainers-acatechnologies
```

In Cloud Scheduler verify the remaining schedules:

| Function | Schedule | Timezone |
| --- | --- | --- |
| `dailyCleanup` | `0 3 * * *` | Asia/Kolkata |
| `cleanupExpiredContent` | `*/15 * * * *` | Asia/Kolkata |

The second function now repairs only account job closure/restoration. Ordinary
content/upload cleanup must not retain another hourly or 15-minute job.

## Website

Publish `index.html`, `api.js`, `app.js` and `styles.css` through the existing GitHub
Pages workflow after the backend is ready. Asset version parameters were bumped.
Do not use plain `firebase deploy`; production frontend hosting is GitHub Pages.

## Indexes and records

No new index is required. Existing application applicant/poster/file indexes and
the DM indexes remain necessary. The `applications.chatDeleteAfter` collection-group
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

Final local validation for this release: **291 function/UI tests and 25
Firestore/Storage rule tests passed**. JavaScript syntax checks and `git diff
--check` also passed. No production deployment was performed.
