# Functional review

## Scope

The APP-SCAN checklist is the primary record. The browser app supports users, admins and super-admins through shared job, group and training screens, with additional staff and governance views.

## Main changes

- Refresh visible lists while preserving active editing. Improve loading and retry states.
- Correct training link, schedule and empty-state displays, including trainer access and missing links.
- Improve profile and wallet labels, theme controls, referral signup routing and admin tab behavior.
- Prevent duplicate enrollment and training-request panels. Preserve chat drafts typed while a message is sending.
- Reset drafts and transient state on sign-out.
- Preserve audit entries when multiple entries share a timestamp.
- Persist explicit profile photo removal and reject unsupported photo URL formats in the editor.
- Prompt for resume reselection after a signup reload, retry upload registration, and schedule 24-hour orphan cleanup.
- Keep the account-deletion decision visible until sign-out or cancellation succeeds.

## Verification

JavaScript syntax checks and targeted functional tests passed, including simulated orphan cleanup and signup reloads. The local browser preview timed out, so interactive verification across all roles remains outstanding. No production data was changed.

## Remaining work

See the unchecked entries in APP-SCAN. Audit pagination was tested with a simulated query. Live service and role-specific behavior remain unverified. The scheduled cleanup covers uploaded files and Drive file documents. Other business records require a definition of when they are orphaned.
