# Review fixes: 28 December 2026

Changes were implemented sequentially, with targeted regression tests after each fix.
No production data, functions, rules, or website assets were deployed.

## High-priority fixes

1. Firestore and Storage rules check the live account status. Disabled, deletion-pending,
   deleting, and missing accounts cannot access protected resources using existing tokens.
   Storage upload rules explicitly require a new object, preventing overwrites.
2. Scheduled deletion claims the account transactionally. Cancellation wins if committed
   first; it is refused after permanent deletion has started.
3. Deletion retains its retry record until data and Auth cleanup finish. Enrollment removal
   and membership counts update atomically. Leases prevent concurrent workers. A minimal,
   server-only deletion tombstone prevents stale tokens from recreating the profile.
4. Resume deletion checks all matching applications inside its transaction. Application
   creation updates the same resume document, serializing it against deletion.
5. Chat reads the latest 500 messages and exposes an older-history cursor and UI control.

## Medium-priority fixes

1. Jobs use 10-record pages. Timestamp/document-ID cursors preserve equal-timestamp jobs
   across cached and database pages. Refresh preserves previously loaded tied records.
   Cleanup uses document-snapshot cursors for the same reason.
2. Jobs has a persistent paging footer, a “Load next 10 jobs” button, and an explicit end state.
3. Notification reads and mark-read operations transact against the unread counter. Repeated
   IDs and concurrent requests cannot decrement a notification twice or overwrite increments.
4. External sign-out clears private state, cached lists, drafts, and listeners.
5. Pending synchronization responses are scoped to the current session state; old loads
   cannot reactivate a signed-out session. Shared pending loads reset on sign-out.
6. Normal users must save a valid phone and accept the current Terms before accessing
   backend features. Staff remain exempt. Incomplete accounts may still request deletion.
7. Staff reports and training requests page unresolved work separately from historical work.
   Both screens expose load-more controls.
8. IDs are validated without truncation. Composite job and report IDs have appropriate limits.
9. Personal postings reconcile the authoritative returned IDs while retaining job data needed
   by applications. New posts still appear immediately.
10. New training courses reject impossible dates and schedules exceeding 366 daily sessions.

## Validation

- 213 function/UI regression tests pass using local test doubles.
- 20 Firestore/Storage security-rule tests pass against the local emulators.
- Main JavaScript entry points pass syntax checks; Git reports no whitespace errors.
- Local browser fixture using the real Jobs renderer and CSS confirmed 10 → 20 → 23 loaded
  records, a reachable paging footer, and the final “All available jobs loaded” state.
  The fixture used simulated responses and made no Firebase connection.
- Existing tests for jobs, applications, decisions, withdrawal, chat permissions, training,
  referral rewards, wallet accounting, notifications, staff access, and cleanup pass.

The pre-existing failing tests were corrected to reflect 10-record pages, idempotent upload
registration, current orphan-cleanup cursor storage, and compound ordering in the test double.
These corrections preserve assertions rather than skipping tests.

Function tests model transaction conflicts, but they do not exercise deployed Cloud Functions
or real Auth/Storage failure modes. Live role-by-role acceptance testing remains outstanding.

## Rollout requirements

1. Deploy the added Firestore indexes for `reports` and `trainingRequests` (`status`, then
   `createdAt` descending); wait for them to finish building before releasing queue pagination.
2. Deploy all three function codebases, Firestore rules, and Storage rules together with the
   website assets. The HTML asset version was bumped to avoid stale browser scripts/CSS.
3. Storage rules now read `users/{uid}` from the default Firestore database. Firebase may
   request the Storage service account's cross-service Firestore permission on first deploy;
   see the [official cross-service rules guidance](https://firebase.google.com/docs/storage/security/rules-conditions#enhance_with_cloud_firestore).
   Review that setup before deploying these rules.
4. Existing profiles missing phone/Terms completion will be directed to complete their
   profile. Confirm current staff profiles retain their correct server-written role.
5. Verify user/admin/super-admin flows in the intended environment before release, including
   sign-out across tabs, locking an account, Jobs paging, chat history, and deletion recovery.

App Check enforcement, the intentional permanent resume-link policy, large-file modularization,
and replacing the Tailwind CDN were review improvement suggestions and are outside these fixes.
