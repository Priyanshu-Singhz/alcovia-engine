# Alcovia: zero-touch onboarding & engagement engine

**Run** (Node ≥ 22.13, no dependencies): `npm start` → `localhost:4100/admin` · `/pay` · `/app`. Run `npm test` for the test suite. Optional `.env` (see `.env.example`): Razorpay **test** keys (otherwise a mock gateway sends the same signed webhook), `ADMIN_PASSWORD`, `DEMO_MODE=0` for public hosting.

**Demo:** pay on `/pay` → use the admin clock bar (**+4h**, **→ 8 AM**, **Next event**) to watch reminders held to 08:00 → open the form link from the Outbox → log in on `/app` with the OTP → answer the questions → Active. Test contacts: phone ending `000` has no WhatsApp (SMS fallback), `999` is invalid, `777` is flaky (retried); an email containing `bounce` hard-bounces.

**Design:** one process, SQLite as the only source of truth. A stage change, its outbox messages and its next jobs are written in one transaction. A durable job queue (unique dedupe keys + leases) delivers them, so a restart resumes and never re-sends. Every trigger carries an idempotency key. Quiet hours are computed in IST from a fixed offset, so the server's timezone never matters. Fast-forward moves a persisted virtual clock through the same production code paths.

**Assumptions & choices**
- Send window 08:00–20:00 IST (20:00 exclusive). Only login OTPs bypass it, because the user asked for them.
- Every 4h: **after 3 reminders the CRO gets a "call the parent" task; after 6 (~2 days) automation stops** and the CRO owns the student. More pings stop converting and hurt WhatsApp sender quality.
- "Installed" = the first OTP login from the app (a sideloaded APK has no install signal). APK link clicks are logged as "downloaded".
- Links: random, stored hashed, expire, single student. Opening an expired link automatically sends a fresh one.
- Questions are **rule-based on purpose** (predictable and safe for minors). I'd use an LLM to turn free-text answers into a CRO/mentor brief and to draft nudge copy variants, always human-reviewed.
- Out of v1: real providers, admin roles, per-parent quiet hours, multiple workers (Postgres `SKIP LOCKED`).
