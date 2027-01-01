# Approved data lifecycle

This is the current implementation policy approved on 31 December 2026. It applies
to existing and new records. Already-expired data becomes eligible on the next
daily run; there is no deployment-date grace period.

## Permanent file rule

**Deleting a job must never delete an applicant's actual personal Drive file.**
Delete the poster's job attachment and the applications' resume pointers with the
job. Personal Drive files have **no age cap**: their owner deletes them. An owner's
account-deletion workflow also removes that owner's files. Never introduce an age
limit for registered personal Drive files without a new, explicit owner decision.
Reusing a resume on another job does not transfer ownership to that job.

Unregistered/abandoned uploads are different: they become eligible after 24 hours.
A registered Drive file is retained even when no job currently uses it.

## Retention periods

| Data | Deadline and behavior |
| --- | --- |
| Active accounts, active groups, wallet balances | Existing behavior; no new age-based deletion. |
| Jobs | Removed after **60 days without activity** (owner rule, 1 Jan 2027). Activity = posting, repost, a new application, the poster accepting/rejecting an applicant, or the poster sending interview slots. Chat messages, free edits and account restoration are not activity. Each activity sets `lastActivity` and `expiresAt = lastActivity + 60 days`; older records use their latest date. Reported jobs follow the same rule. The clean-up removal notifies nobody. |
| Applications, conversations, interview plans/bookings/private links, inbox copies, poster attachments | Inherit the job deadline. Whole-job removal recursively purges descendants, attachment, inbox copies and affected feed caches, including reported jobs. |
| Rejected/withdrawn applications | Release a future interview reservation atomically with the transition. Purge the application payload, conversation, booking and both inbox copies after five days, or sooner with job deletion. Existing terminal records are reconciled daily. |
| No-reapplication receipt | `jobs/{jobId}/applicationReceipts/{uid}` retains only final status and the job deadline after application content is purged. This preserves the existing rule against reapplying. It disappears with the job, and is unreadable to clients. |
| Notifications | 30 days from arrival and at most the newest 50 per account, including inactive accounts. Reading does not restart the clock. A newly consolidated chat/group notification represents a new arrival. Unread counts are reconciled. |
| Moderation reports | No age limit (owner rule, 1 Jan 2027). Staff deal with them, or they are deleted together with their job (by staff, the poster or the 60-day clean-up). When a person removes the job, reporters with an open report are told; the clean-up is silent. The daily run also deletes reports whose job no longer exists. Chats can no longer be reported. |
| Ended trainings | After the last session (`endAt`, else the last scheduled date, else `endDate`; a training with no end date is never cleaned up by guess). The training document is replaced by a summary (owner rule, 1 Jan 2027): title, a short description (300 characters), first and last date, fee, trainer, enrolled count and `status: completed`. Enrollments and payments stay under it; the session link, full content, schedule and links are deleted. Approved requests lose duplicate course content, preserving only request/decision history. |
| Completed learning summaries | Kept (no age limit). Title, trainer name and first/last date only. |
| Training payments | Stay under the completed training, and are also copied to `paymentRecords/{trainingId.length}_{trainingId}_{paymentId}`. No full course snapshot is copied. No new financial-record expiry was approved; existing financial retention is unchanged. |
| Feed cache documents | One-day maximum per cache instance. Refreshes preserve its original cache birth; expired caches are rebuilt from current sources. |
| Temporary processing records | 30 days from original creation; completed work is eligible after seven days, whichever comes first. Covers known cleanup checkpoints, DM migration state, group delivery checkpoints, legacy pending intents and job deletion tasks. Repeated retries do not reset the source deadline. Financial idempotency receipts and account preferences are not temporary work records. |
| Deleted-account security markers | 30 days after deletion completes. Remove only after confirming Auth is gone. A mismatch raises a staff alert. `syncMyAccount` independently checks live Auth, so expiring the marker cannot let an old token recreate the profile. In-progress deletion markers remain part of the unfinished account workflow. |
| Abandoned uploads | Eligible at 24 hours; checked daily in `drive/`, `jobFiles/` and `groupIcons/`. Registered personal Drive files and valid current group icons remain. Missing-upload metadata is removed with its obsolete application references. |

The previously proposed additional periods for audit history, financial history,
independent pending/rejected training requests and other omitted categories were
not accepted. This release does not invent retention deadlines for them.

## Schedules and failures

- `dailyCleanup`: **03:00 Asia/Kolkata**, once daily. Cost rule (1 Jan 2027): it only looks
  up items that are due and never scans whole collections:
  - expired jobs (`expiresAt <= now`)
  - ended published trainings
  - rejected/withdrawn applications
  - Drive records marked for deletion
  - uploads from the last 3 days
  - due account deletions
- `monthlyCleanup`: **04:00 Asia/Kolkata on the 1st**. The deep safety check: full scans for
  records from older versions, interrupted deletes, children whose parent is gone, older
  abandoned uploads, reports whose job is gone, stale processing records and notifications
  without an expiry.
- Firestore **TTL policies** on `expireAt` delete notifications 30 days after creation and
  feed caches 1 day after they were first built, with no reads and no function time. TTL
  usually acts within about a day of the expiry time. The unread counter repairs itself when
  the bell list is opened.
- `cleanupExpiredContent`: legacy function name retained, **every 15 minutes**,
  exclusively for interrupted account job closure/restoration. Request/cancellation
  still attempts that work immediately.
- `cleanupOrphanUploads`: retired. Remove the old deployed function when deploying.

Scheduled content purges are silent. Manual UI job removal retains the existing
poster/applied/accepted applicant notices, with rejected/withdrawn applicants
excluded. Interrupted UI removal may finish its original notices once. The existing
account waiting-period and trainer/staff workflow notices remain.

Eligibility is not a promise of deletion at the exact expiry second: a daily
scheduler normally acts at the next 03:00 run. Operational failures can delay a
physical purge and require investigation. Original deadlines remain unchanged.
An eight-minute runtime watchdog also alerts staff before the 540-second platform limit.
The run shares its time (1 Jan 2027): account deletions and finishing removals go first and
may use the run up to its last two minutes; every later step then gets a fair slice of the
time left. A step that runs out of time stops safely, is listed as `unfinished` in the
audit log and continues the next night. Upload and Drive-record scans keep their position
between runs, and one upload area failing to list no longer stops the other areas.
Individual failures are logged as structured `overdue_purge` errors, recorded in
the cleanup summary/audit, and generate a consolidated in-app notice to active
staff. Other items and cleanup categories continue.

Source scans do not depend on a migration cursor or retry document surviving.
Removed flags, immutable job dates, terminal application dates, training end dates
and upload creation times independently identify due data. Expired bookkeeping
cannot exempt its source from another attempt. Large scans page through the source
instead of repeatedly stopping after the first fixed number of items.

Firestore, Auth and Storage do not share one transaction. Flags/leases block new
work during cross-service deletion, and idempotent daily reconciliation repairs
missing-parent job/training children, inbox copies and notification remnants.
Missing grouping documents such as `driveFiles/{uid}` are normal Firestore paths;
they are different from a missing business owner or job/course root.

Direct console changes and legacy corrupt data can still violate ownership
invariants. Reconciliation does not erase wallet balances or registered personal
Drive files merely because an owner lookup fails. Those require the approved
account workflow or a separately reviewed recovery action.

## Free message editing

- Group job cards: author only, within two hours of the **latest publication or
  repost**. All occurrences reference the same job and update in place.
- Personal chat text: sender only, within two hours of original `sentAt`, while the
  conversation permits writing. Generated interview cards cannot be edited.
- No coin writes, republishing, new-message notification, ordering timestamp
  changes or expiry extensions. The UI marks edited messages.
- Job titles propagate to application/inbox labels. Failed propagation stays
  discoverable on the source job; list APIs also read the canonical title.
- DM previews update without changing `lastMessageAt`. Editing cannot resurrect
  the other participant's deleted history. Live and fallback polling deliver edits,
  including to older loaded messages beyond the newest 500.

## Implementation map

| Implementation | Responsibility |
| --- | --- |
| `functions-groups/lib/retention.js` | Original dates, hard deadlines, pagination and per-item failure logging. |
| `functions-groups/lib/job-lifecycle.js` | Whole-job cascade, durable retry and account closure/restoration. |
| `functions-groups/lib/chat-cleanup.js` | Five-day terminal application/conversation/booking purge. |
| `functions-groups/lib/interview-release.js` | Atomic future reservation release. |
| `functions-groups/lib/file-cleanup.js` | Upload/metadata/reference deletion and attachment cap enforcement. |
| `functions-groups/lib/training-deletion.js` | Independent payment preservation and removal of duplicate course content. |
| `functions-groups/lib/data-cleanup.js` | Notifications, reports of deleted jobs, caches, processing/security records and staff alerts. |
| `functions-groups/lib/dependent-cleanup.js` | Independent missing-parent reconciliation. |
| `functions-groups/lib/message-edits.js` | Authorized in-place edits and title propagation. |
| `functions-groups/index.js` | Daily orchestration, account workflow, course and upload cleanup. |
| `functions-accounts/index.js` | Live Auth check before profile synchronization. |
| `firestore.rules` | Block direct writes, expired-job reads and reads of partially purged conversations. Application lists use server endpoints. |

See [deployment instructions](DEPLOY-RETENTION-AND-EDITS.md) before publishing.

Storage rules also prevent re-uploading into a Drive file ID while its metadata
exists, closing the gap between deleting the upload and deleting its metadata.
