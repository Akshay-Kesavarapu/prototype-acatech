# Job and training cleanup

This is the current policy. It replaces the older 5-day job retention and 2-day
training retention described in the historical deploy notes.

| Action | Server behavior | Notifications |
| --- | --- | --- |
| Remove a job through the UI | Permanently purge its document, applications, all nested chat/interview data, DM inbox copies and job attachment during the request. | Poster and waiting/accepted applicants. Rejected/withdrawn applicants are excluded. |
| Remove an inactive job | Existing 60-day inactivity rule and advance warning remain. Physical deletion happens in the removal run. | No deletion notification. |
| Clean up an already removed job | Eligible immediately; no additional retention period, including reported jobs. Independent reports remain. | Silent. An interrupted UI removal can finish its original notification delivery once. |
| Clean up an ended training | Eligible after `endAt`, without an extra 2-day wait. Joined/paid learners retain their Completed history. Trainings with payment records remain protected. | Silent. |
| Clean up other read-only chats | Existing 5-day wait and open-report protection remain. | Unchanged. |
| Request account deletion | Lock the account, close its jobs and show waiting/accepted applicants a short 7-day waiting-period notice. Pause these conversations during the wait. | Active applicants receive the waiting-period notice. Existing trainer/staff notices remain. |
| Cancel account deletion | Restore only jobs closed by that deletion request; previously closed jobs stay closed. | Active applicants receive the cancellation notice. |

`cleanupExpiredContent` runs every 15 minutes in IST. It retries interrupted job
purges, cleans removed jobs/ended trainings, and repairs interrupted account-job
closure/restoration. Actual completion can take longer if a run fails or a backlog
exceeds the per-run limits. The daily 03:00 IST cleanup retains its existing account,
inactivity, chat and attachment duties; account deletion still waits 7 days.

## Where to inspect the implementation

- `functions-groups/index.js`: `createJob` creates job documents;
  `createJobApplication` creates applications; `sendJobMessage` creates messages.
- `functions-groups/lib/job-lifecycle.js`: `remove` records a durable purge task;
  `runDeletion` physically deletes the job and related data; `posterWaiting` closes
  or restores a poster's jobs during account deletion.
- `functions-groups/index.js`: `deleteEndedTrainings`, `deleteReadOnlyChats`,
  `deleteAccountData`, `dailyCleanup` and `cleanupExpiredContent` implement the
  other cleanup policies.
- Firebase console → Firestore Database → Data: inspect `jobs/{jobId}` and its
  subcollections, `users/{uid}/jobChats`, `trainings/{trainingId}`, `reports`, and
  `jobDeletions/{jobId}`. Purge tasks exist only until their work succeeds.
- Firebase/Google Cloud console → Functions → Logs: inspect `dailyCleanup` and
  `cleanupExpiredContent` results and failures. The code lives in this repository;
  the console shows deployed functions, records and execution logs.

Private Resume Drive files are user-owned and are retained when deleting a job.
Independent reports and notification history are retained.

## Deployment

These changes must be deployed before production uses this behavior. First deploy
the new `jobChats.jobId` collection-group index and wait until it is ready:

```powershell
firebase deploy --only firestore:indexes
firebase deploy --only functions:groups
```

Publish `app.js` and `index.html` through the existing GitHub Pages workflow.
No Firestore/Storage rule changes are required for this change. Do not run plain
`firebase deploy`; this application does not use Firebase Hosting.

Validation: 255 function/UI regression tests and 22 Firestore/Storage rule tests
passed locally. Production execution and scheduler delivery require deployment.
