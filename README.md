# HireTrainers

Firebase-backed browser application for jobs, applications, private chat, resume storage,
training courses, referrals, and staff moderation.

## Code layout

- `app.js`: browser screens, routing, and in-memory state.
- `auth.js`: registration, sign-in, email verification, and session cleanup.
- `api.js`: browser adapters for callable functions and live Firestore listeners.
- `interviews.js`: interview setup, live slot cards, booking, and rescheduling.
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
and can change to any remaining future slot. Booking and rescheduling update a shared
slot dictionary and the applicant's single booking in one Firestore transaction.
Failed changes preserve the original booking.

The schedule is fixed once invitations are sent. The same action can invite newly
accepted applicants without duplicating existing cards. The meeting link is kept in
server-only configuration; other applicants cannot read each other's booking records.

Deploy the `groups` functions codebase and Firestore rules before publishing the updated
browser assets. This adds `createJobInterview`, `getJobInterview`, and `bookJobInterview`
callables; it requires no Storage rules or IAM changes. Function tests cover concurrent
booking and rescheduling, UI tests cover date counts and compact cards, and rule emulator
tests cover availability access and private configuration.
