# Firebase data and index verification — 31 December 2026

> Historical audit snapshot. The subsequently approved implementation is documented
> in [DATA-RETENTION.md](DATA-RETENTION.md); use its
> [deployment guide](DEPLOY-RETENTION-AND-EDITS.md) for the current release.


Project: `hiretrainers-acatechnologies`, database `(default)`.

This review used read-only Firestore queries, live query plans, deployed function
metadata/source archives, Firebase Authentication lookups, Scheduler metadata and
the published GitHub Pages scripts. No Firebase records, indexes or deployments
were changed by the review. Counts are snapshots, not a transactionally frozen
export; live records changed between checks.

## Confirmed manual-removal decision

| Item | Verification | Decision |
| --- | --- | --- |
| Composite index `CICAgOjXh4EK` on `jobs`: `removed ASC, createdAt DESC, __name__ DESC` | No matching current query found in website/backend sources. Seven live query plans use the other seven composite indexes. The independent single-field `jobs.removed` index is also enabled. | Can remove this exact composite index for the current application. Its definition has been removed locally so a later index deployment will not recreate it. |
| `profiles` collection | The first check at 08:37 UTC found 3 legacy documents, all with matching `users` profiles, last updated 9 Nov 2026. Current website and inspected backend sources do not read or write `profiles`; account deletion only deletes an old copy if present. A fresh check at 12:23 UTC found no `profiles` documents and no collection in the top-level collection list. | Already absent on the latest check; no deletion remains to perform. This review did not delete it. |

Do not delete an entire `jobs` collection or its remaining indexes. Removing an
index does not remove application documents. This decision covers the current
application and inspected deployed sources; unknown external scripts are outside
the review.

## Composite indexes to keep

The live Query Explain planner selected each of these for its corresponding
current query. All eight composite indexes were READY during the review.

| Index ID | Collection and fields before `__name__` | Current use |
| --- | --- | --- |
| `CICAgNjp5ZMK` | `jobChats`: visible ASC, pinned DESC, lastMessageAt DESC | DM inbox sorting and paging |
| `CICAgJj7z4EK` | `jobs`: groupId ASC, updatedAt ASC | Refresh a group's cached posts |
| `CICAgJjF9oIK` | `jobs`: removed ASC, closed ASC, createdAt DESC | Staff's open-job listing |
| `CICAgNi47oMK` | `jobs`: posterId ASC, createdAt DESC | Posted jobs |
| `CICAgJjmiJEK` | `jobs`: groupId ASC, removed ASC, createdAt DESC | Group posts, search and pagination |
| `CICAgNiroIEK` | `reports`: status ASC, createdAt DESC | Staff report queue |
| `CICAgNiroIEJ` | `trainingRequests`: status ASC, createdAt DESC | Staff training-request queue |

Removing ordinary-user Browse did not remove the staff job listing.
`__name__` is Firestore's document-path ordering tie-breaker, not a duplicate
application field to delete.

Collection-group indexes are separate from that composite-index table:

| Field | Why it remains needed |
| --- | --- |
| `applications.applicantId` | Applied list and DM migration |
| `applications.posterId` | Applicants on posted jobs and DM migration |
| `applications.fileId` | Resume removal and upload reference checks |
| `jobChats.jobId` | Remove all DM inbox copies when deleting a whole job; confirmed READY |
| `enrollments.uid` | My Learning and account deletion |
| `applications.chatDeleteAfter` | Required by the deployed daily chat cleaner and reused by the local rejected/withdrawn cleanup. Keep. |

## Collection assessment

| Collection | Live observation | Decision |
| --- | --- | --- |
| `users` | 7 account profiles | Keep |
| `groups` | 3 groups | Keep |
| `jobs` | 10 existing job documents on the latest inventory | Keep; child applications, threads and interview records have distinct purposes |
| `driveFiles` | 0 owner-level documents, but 6 nested file documents | Keep: missing owner-level documents do not mean the nested files are unused |
| `notifications` | 4 owner documents; 72 nested notification items | Keep |
| `wallets` | 10 wallets; 34 ledger entries | Keep collection and ledger history. Three wallets have no matching `users` profile or Auth account; these individual orphan records need a retention decision, not blanket collection deletion. |
| `referralCodes` | 7 code records, including 3 unreferenced old-schema `ownerUid` records whose owners still exist in Auth | Keep the collection; reconcile/migrate the legacy codes rather than assuming they are ownerless |
| `auditLog` | 21 audit entries | Keep; operational/staff history, not duplicated job data |
| `trainingRequests` | 3 requests; 2 approved, with 1 linked published training already absent | Keep approval history; an ended training's removal does not currently erase its request history |
| `trainings` | 1 existing training | Keep |
| `groupNames` | 1 valid reservation, 0 dangling reservations; 2 groups lack a reservation | Keep; prevents duplicate names. Backfill missing reservations as a separate integrity fix. |
| `feeds` | 4 cache documents in the latest inventory; earlier there was 1 | Keep; rebuilt on demand and invalidated after changes. This is expected cache activity. |
| `system` | 2 cleanup cursor/checkpoint documents | Keep; prevents repeatedly starting file cleanup from the first page |
| `profiles` | Absent at the latest check | Legacy collection; no current dependency found |

Fourteen DM inbox entries were checked: all had a job ID and all pointed to an
existing job/application. No dangling DM entries were found in this snapshot.
The two inbox entries for a conversation hold different users' pin/mute/deletion
preferences and summaries. They are not duplicate copies of every message.

Other small records, when present, also have explicit purposes: `jobDeletions`
holds retry tasks until a job purge succeeds; `accountDeletions` prevents a stale
login token from recreating a deleted account; nested `dmState` tracks inbox
migration; `learningHistory` keeps Completed training history. Do not delete these
solely because they contain copied identifiers.

## Rejected/withdrawn entries remaining visible

Confirmed cause in the deployed code:

1. `deleteReadOnlyChats` deleted messages/thread records but retained the application
   document with `chatDeletedAt`.
2. `getMyJobApplications` returned these documents without excluding expired rows.
3. The Applied screen displayed every application it received.

Live example: the RPA application's messages were deleted at **03:00 IST on
28 December 2026**, but its withdrawn application row remained. The record had
zero remaining messages. The other three current rejected/withdrawn records had
not passed their old 5-day deadline at the first check. The screen's “Applied ...
ago” label is not the rejection/withdrawal time.

The final requested local fix uses 5 days from rejection/withdrawal, runs only in the
existing 15-minute `cleanupExpiredContent` schedule, and sends no cleanup notices.
It deletes messages/thread data and both users' inbox copies, and removes expired
rejected/withdrawn rows from the server's application-list response. Other closed or accepted conversations are excluded from this expiry. The remaining
application document is a minimal deduplication marker with identifiers, status and
deletion time, without a name, resume details, message body or job snapshot. This
keeps the existing one-application-per-job rule. Whole-job deletion purges these
markers too. Open-report protection and the 7-day account-deletion wait remain.

A bounded migration repairs old rows and deadlines at `system/rejectedWithdrawnCleanupV1`.
An interrupted purge is retryable. A newly opened chat report cannot race a chat
that has already been claimed for deletion.

The missing job `ZG9dCN6OzJP4MOwqjNLR` from the supplied screenshot was checked
directly at 12:16 UTC: the document did not exist and no subcollections remained.
Its console entry was stale at that check.

## Evidence and limits

- All 76 deployed function entrypoints are accounted for in the current code.
- Inspected source archives for `dailyCleanup`, `getMyJobApplications`,
  `syncMyAccount` and `createStaffAccount`, including their shared modules, matched
  commit `5a870cf` after normalizing line endings. `profiles` appeared only in the
  old-profile deletion statement, not a read or creation path.
- Inspected the live `index.html`, `app.js`, `api.js`, `auth.js`, `dms.js`,
  `group-tools.js` and `interviews.js`; no `profiles` collection dependency found.
  The local app/index files now differ because of the unreleased 5-day rejected/withdrawn change.
- All seven live Query Explain requests succeeded and selected the expected
  indexes. This proves present query planning, not every historical query.
- Scheduler showed the daily, hourly upload and 15-minute content cleanups enabled.
  An observed 08:30 UTC content-cleanup log reported 4 jobs and 1 training deleted,
  with no failed steps. A later logging read hit API quota; the final inventory
  skipped further log reads rather than treating missing logs as proof of success.
- The reusable read-only diagnostic is `scripts/audit-firestore.cjs`. It saves an
  aggregate report and downloaded source archives under the current user's Temp
  directory. It does not export emails, phone numbers, message bodies or auth tokens.

## Deployment and manual steps

1. In Firestore → Indexes → Composite, the one confirmed removable index is
   **`CICAgOjXh4EK`**. Verify the exact fields in the first table before deleting it.
   Its local definition is already removed. No collection deletion is required.
2. Deploy `firestore.indexes.json`. Keep the existing
   `applications.chatDeleteAfter` collection-group index; no new cleanup index is needed:

   ```powershell
   firebase deploy --only firestore:indexes
   ```

3. Deploy the groups codebase, including `lib/chat-cleanup.js` and the changed
   `index.js`. The command updates all functions sharing the retention helper:

   ```powershell
   firebase deploy --only functions:groups
   ```

4. Publish `app.js` and `index.html` through GitHub Pages. No rule deployment is
   required for this change.
5. After the next content-cleanup run, verify `chatsDeleted`/`failed`, the Applied
   list, inbox removal and `system/rejectedWithdrawnCleanupV1`. Large migration backlogs can take
   multiple runs. No new function deployment or production deletion was performed
   by this review.

Validation: 266 function/UI regression tests and 22 emulator rule tests passed.

The comprehensive schedule, retention and missing-cleanup analysis is in
[CLEANUP-REVIEW-2026-12-31.md](CLEANUP-REVIEW-2026-12-31.md).
