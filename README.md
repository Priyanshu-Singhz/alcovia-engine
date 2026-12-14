# Alcovia: zero-touch onboarding & engagement engine

**Run:** Node ≥ 23.6 (uses built-in TypeScript stripping + `node:sqlite`, no `npm install` needed)
```bash
cp .env.example .env     # optional: add Razorpay TEST keys; without them a mock gateway is used
npm start                # http://localhost:4100/admin  ·  /pay  ·  /app
npm test                 # 8 tests: quiet hours, idempotency, reminder ladder, fallback, crash recovery, decision model
```
**Demo path:** `/pay` → pay (Razorpay test or mock) → admin shows the student → use the clock bar (**→ 8 PM**, **+4h**, **Next event**) to watch reminders get held to 08:00 → open the form link from the Outbox → `/app`, log in with the OTP → answer the questions → Active.
Test contacts: phone ending `000` = not on WhatsApp (falls back to SMS), `999` = invalid, `777` = flaky (retried), email containing `bounce` = hard bounce.

**Architecture:** one Node process, SQLite as the single source of truth. A stage change, its outbox rows and its next jobs are written in **one transaction**; a durable job queue (dedupe keys, leases) delivers them. A virtual clock (persisted offset) drives fast-forward through the same code paths as production.

**Assumptions**
- Send window 08:00–20:00 IST, end exclusive. Login OTPs are the only exception (user-initiated).
- Reminders every 4h inside the window; **CRO call task after 3** (≈1 working day), **stop after 6** (≈2 days). More pings stop converting and hurt WhatsApp sender quality. All of this is configurable.
- Parent: WhatsApp + email; WhatsApp falls back to SMS. CRO reminders go by email to keep WhatsApp for escalations. Known-dead contacts are skipped until an admin fixes them.
- "Installed" = first successful OTP login from the app (a sideloaded APK has no install referrer). APK link clicks are tracked as a weaker "downloaded" signal.
- Onboarding links: 32 random bytes, stored hashed, expire after 72h, single student, retired on submit. Each reminder carries a fresh link.
- Duplicate enrolments (same parent phone + child name, different payment) are flagged for a human, not auto-merged.
- Question flow is rule-based on purpose: conditions may only reference earlier questions, and changed answers prune dependent ones. Students are pinned to the flow version they started on.
- v1 cuts: real providers (interfaces are in `providers.ts`), admin auth, multi-instance workers (`SKIP LOCKED` on Postgres), per-parent timezones.
