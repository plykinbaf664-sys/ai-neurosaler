# CONTENT OS archive in Telegram

## Goal and current behavior

A [private-chat start link](https://t.me/neurocloserBot?start=content_os) and a button in the existing Telegram main menu deliver the supplied CONTENT OS ZIP with its caption and a button back to the main menu. The webhook already routes other start parameters and menu callbacks through the existing product flows. The Telegram transport accepts binary documents, and Next.js packages webhook files through its file trace.

## Scope and approach

- Route the CONTENT OS start parameter and menu callback before lead and scenario handling. Use the same archive message for both.
- Add the archive button to the main menu and reuse the menu renderer for the return button.
- Include the original ZIP in the webhook file trace. Keep its filename and bytes intact.

The download does not create or update a lead, advance any stage, or call an AI provider. The return button uses the existing menu renderer in library mode. With both library and AI map disabled, it presents the pending quiz question, a prompt to continue the conversation for an existing user, or a menu with an explicit onboarding action for a new user. Archive actions preserve pending admin broadcast drafts. Each download request can send another copy. There are no schema changes or new environment variables.

## Verification and rollout

- Check both entry points, exact ZIP bytes, file caption, return navigation and the existing start flows with simulated webhook updates.
- Run the project tests, lint and build, then inspect the webhook file trace for the ZIP.
- Application deployment is required to activate the link. Verify delivery from the deployed bot only after rollout is authorized.

## Local result

All 112 tests, ESLint and the production build passed. The webhook trace includes the original ZIP, which passed the integrity check. The simulated webhook delivered the supplied archive and caption through both paths. Returning to the main menu kept the pending AI-map question and profile. With both features disabled, the return button kept the current quiz question and provided the correct answer buttons. It also offered new users a choice between the archive and ordinary onboarding. The regression suite covers admin broadcast drafts across all three archive actions. Live Telegram delivery remains unverified.
