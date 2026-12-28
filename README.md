# HireTrainers

Firebase-backed browser application for jobs, applications, private chat, resume storage,
training courses, referrals, and staff moderation.

## Code layout

- `app.js`: browser screens, routing, and in-memory state.
- `auth.js`: registration, sign-in, email verification, and session cleanup.
- `api.js`: browser adapters for callable functions and live Firestore listeners.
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
