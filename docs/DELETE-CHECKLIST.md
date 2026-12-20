# Deleting old functions: checklist

Functions to remove: `sendGroupMessage`, `getGroupMessages`, `spendCoins`.
They are still in the code (as disabled or unused stubs) on purpose. Deleting a live function cannot be undone, and I could not prove nothing still calls them.

## Why not yet
- `app.js` (group chat screens) still calls `API.sendGroupMessage` and `API.getGroupMessages`.
- `spendCoins` is only called by `deductCoins` in `api.js`, which nothing calls. But the live site may serve an older `api.js`.
- I cannot see the live invocation logs.

## Steps (do them in order; stop if any check fails)
1. Remove the group-chat screens and the two API methods from the website. Bump `?v=` in `index.html`. (Done in code on 18 Dec 2026, `?v=20261218_1`; the website goes on Hostinger later.)
2. Remove `deductCoins` from `api.js` (same push).
3. In the Firebase console, open Functions, then each of the three functions, then Logs / Metrics. Wait until you see **0 invocations for 7 days** after step 1.
4. Delete the three functions from `functions-groups/index.js` and the matching tests. Run `npm run test:functions`.
5. Delete them live (one command each; the CLI will ask you to confirm):

```powershell
firebase functions:delete sendGroupMessage --region asia-south1
firebase functions:delete getGroupMessages --region asia-south1
firebase functions:delete spendCoins --region asia-south1
```

6. Never run plain `firebase deploy`. Always `firebase deploy --only functions:groups` (or `:accounts`, `:default`).

## spendCoins: removed from the code on 20 Dec 2026 (Fix 21)
- Checked: nothing in `app.js`, `auth.js` or any other website file called `API.deductCoins`, on this branch and on `main` (which GitHub Pages serves). `deductCoins` was the only caller of `spendCoins`. Nothing on the server called it. Coins are charged inside `createJob` itself.
- Done in code: `exports.spendCoins` removed from `functions-groups/index.js`, `deductCoins` removed from `api.js`, tests and runbook deploy lists updated.
- **Still live in Firebase** until you run the delete command above. Before you run it, open Firebase console > Functions > `spendCoins` > Metrics and check it shows 0 calls.
- Until it is deleted live: if you ever deploy the whole `groups` codebase, the CLI will ask "delete spendCoins?". Answering **No** is safe; answering Yes deletes it.

## Also to delete later: `setUserRole`
Since 19 Dec 2026 it refuses every call (roles are never changed; staff accounts are created with `createStaffAccount`). Delete it the same way once the live website has been updated and the console shows no calls for 7 days:

```powershell
firebase functions:delete setUserRole --region asia-south1
```
