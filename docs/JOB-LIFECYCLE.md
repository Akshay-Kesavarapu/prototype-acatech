# Job and training cleanup

The current approved policy and implementation map are in [DATA-RETENTION.md](DATA-RETENTION.md).
Deployment steps are in [DEPLOY-RETENTION-AND-EDITS.md](DEPLOY-RETENTION-AND-EDITS.md).
These replace the 15-minute content cleanup and hourly upload cleanup described in
historical notes.

- Jobs are removed after 60 days without activity (owner rule, 1 Jan 2027, which
  replaced the 31 Dec "60 days from first publication" rule). Activity = posting, repost,
  a new application, accept/reject, or sending interview slots. Chat messages and free
  edits do not count. The backend removal notifies nobody.
- Whole-job deletion removes applications, chat/interview data, inbox copies,
  poster attachments and cache references. Independent reports follow their own
  180-day period. The applicants' actual personal Drive files remain theirs.
- Rejection/withdrawal releases future interview slots immediately and purges the
  application payload, booking and conversation after five days. A small no-reapply
  receipt stays until the job itself is removed.
- Ended courses are removed with private links and enrollments, including duplicate
  course content in approved requests. Payment records are preserved separately;
  limited Completed summaries expire one year after completion.
- Routine clean-up runs daily at 03:00 IST, looking up only due items. A deep monthly check
  runs on the 1st at 04:00 IST, and Firestore TTL removes old notifications and caches. The existing
  `cleanupExpiredContent` name now performs only account job-state repair every
  15 minutes. The old hourly `cleanupOrphanUploads` deployment must be retired.
- Account deletion keeps its seven-day workflow. Completed-deletion security
  markers expire after 30 days, with live Auth verification preventing stale-token
  profile recreation.
- Failed items retain their original expiry, remain discoverable from source data
  and generate structured errors and staff notices. Other items continue.

Inspect records in Firebase Console > Firestore Database > Data. Inspect execution
summaries and `overdue_purge` errors in Functions/Cloud Logging. Local source code
is not deployed automatically.
