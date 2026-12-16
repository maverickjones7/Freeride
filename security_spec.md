# Firestore Security Specification — Sunbreak Mt. Komorebi

## 1. Data Invariants
1. **Owner-Exclusive Read/Delete for Analytics (`/telemetry/{eventId}`)**: Only an authenticated Google account with verified email `heymaverick7@gmail.com` (`request.auth != null && request.auth.token.email == 'heymaverick7@gmail.com' && request.auth.token.email_verified == true`) may `get`, `list`, or `delete` telemetry records. Non-owners and unauthenticated callers are strictly denied reads, updates, and deletes.
2. **Single-Session Monotonic Leaderboard Entries (`/leaderboard/{runId}`)**: Public visitors on any device may `get`, `list`, `create`, and monotonically `update` (strictly higher score/tie-breaker, or non-decreasing update with new riderName, landmark progress, or daily challenge badge completion `dailyBadgeDay`) strictly validated `LeaderboardRun` documents containing zero PII with immutable `createdAt` and server `updatedAt`. Only the verified owner (`heymaverick7@gmail.com`) may `delete` entries.
3. **Strict Key & Boundary Enforcement**: Every `create` and `update` on `/leaderboard/{runId}` and `/telemetry/{eventId}` must pass `isValidId()` on the document ID, exact `hasAll` + `hasOnly` key checks, exact type and min/max length or numeric bounds (including `landmarks <= 50`, `weather in ['DAWN', 'GOLDEN', 'RAIN', 'FOG', 'NIGHT']`, and `dailyBadgeDay` matching `^$|^[0-9]{4}-[0-9]{2}-[0-9]{2}$`), enum checks, regex patterns from `firebase-blueprint.json`, and server timestamps (`request.time`).
4. **Zero PII Exposure**: Neither `/leaderboard`, `/meta/deviceCounter`, nor `/telemetry` stores email addresses, IP addresses, or user credentials.
5. **Strict +1 Sequential Counter (`/meta/deviceCounter`)**: Public callers may `get`, `create` (`nextNumber == 1` only), and atomically increment (`nextNumber == existing().nextNumber + 1` only) `/meta/deviceCounter`, with `list` denied and `delete` restricted strictly to `isOwnerAdmin()`.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Be Denied)
1. **Ghost Field Shadow Create (Leaderboard)**: `{ ...validRun, isAdmin: true }` -> Rejected by `data.keys().hasOnly(...)`.
2. **Client-Spoofed Timestamp (Leaderboard)**: `{ ...validRun, createdAt: "2020-01-01T00:00:00Z" }` -> Rejected by `data.createdAt == request.time`.
3. **Impossible Score Overflow (Leaderboard)**: `{ ...validRun, score: 999999999 }` -> Rejected by `data.score <= 1000000`.
4. **Negative Air/Distance Injection (Leaderboard)**: `{ ...validRun, bestAirM: -12, distanceKm: -5 }` -> Rejected by `>= 0` range checks.
5. **Oversized Rider Name String (Leaderboard)**: `{ ...validRun, riderName: "A".repeat(200) }` -> Rejected by `riderName.size() <= 18`.
6. **HTML/XSS Rider Name Pattern (Leaderboard)**: `{ ...validRun, riderName: "<script>alert(1)</script>" }` -> Rejected by `riderName.matches('^[A-Za-z0-9 _\\-.]+$')`.
7. **Unauthorized Leaderboard Delete**: Unauthenticated or non-owner Google user attempts `delete /leaderboard/run1` -> Rejected by `isOwnerAdmin()`.
8. **Leaderboard Score Downgrade / `createdAt` Tampering**: Caller attempts `update /leaderboard/run1` with a lower score or modified `createdAt` -> Rejected by `isStrictlyBetterLeaderboardRun()` and `incoming().createdAt == existing().createdAt`.
9. **Path ID Poisoning**: Caller attempts `create /leaderboard/bad$id..slash` -> Rejected by `isValidId(runId)`.
10. **Non-Owner Telemetry Read / Scrape**: Signed-in non-owner Google user (`attacker@gmail.com`) attempts `list /telemetry` or `get /telemetry/ev1` -> Rejected by `isOwnerAdmin()`.
11. **Unverified Email Claim Spoof**: Auth token with `email == 'heymaverick7@gmail.com'` and `email_verified == false` attempts `list /telemetry` -> Rejected by `request.auth.token.email_verified == true`.
12. **Telemetry / Counter Tampering**: `{ ...validTelemetry, type: "ADMIN_OVERRIDE", extra: 1 }` or updating `/meta/deviceCounter` with `nextNumber: existing().nextNumber + 50` -> Rejected by `type in [...]`, `hasOnly(...)`, and `nextNumber == existing().nextNumber + 1`.
