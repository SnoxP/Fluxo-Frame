# Firestore Security Specification (`security_spec.md`)

## 1. Data Invariants
1. **Strict Ownership**: Every document in `/jobs/{jobId}` MUST contain `ownerUid == request.auth.uid`, and `ownerUid` MUST remain immutable after creation (`incoming().ownerUid == existing().ownerUid`).
2. **Verified Authentication Only**: Unauthenticated requests, unverified email tokens (`request.auth.token.email_verified != true`), and anonymous users MUST NEVER read, list, create, update, or delete `/jobs/{jobId}` records.
3. **Query Isolation**: `allow list` on `/jobs` MUST require `isSignedIn() && existing().ownerUid == request.auth.uid`, blocking cross-account reads or collection scraping even if the client is modified.
4. **Immutable Creation Timestamp & Server Time**: `createdAt` MUST equal `request.time` on creation and MUST remain immutable on update; `updatedAt` MUST equal `request.time` on both create and update.
5. **Bounded Payload & Strict Keys**: Every string has explicit `.size()` bounds, `logs` is bounded to `<= 60` entries (each validated on index 0 when non-empty), `id == jobId` matches `^job_[a-zA-Z0-9_\-]+$`, and `data.keys().hasAll(...) && data.keys().hasOnly(...)` blocks shadow/ghost fields.
6. **Action-Based Updates & Terminal State Guard**: Updates only allow whitelisted field mutations (`config_or_source`, `progress_update`, `reset_to_waiting`), and once `status == 'completed'`, progress/config mutations are blocked (only explicit reset or delete is permitted, or terminal lock on status transitions).

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Read (`get`)**: Read `/jobs/job_abc123` with `auth = null`.
2. **Unauthenticated List (`list`)**: Query `/jobs` without authentication.
3. **Cross-Tenant List Scraping**: Authenticated user `uid_B` queries `/jobs` without `where('ownerUid', '==', 'uid_B')` or with `where('ownerUid', '==', 'uid_A')`.
4. **Unverified Email Spoof**: Create `/jobs/job_abc123` with `email_verified: false`.
5. **Identity Spoofing on Create**: User `uid_B` creates `/jobs/job_abc123` with `ownerUid: "uid_A"`.
6. **Shadow / Ghost Field Injection**: Create `/jobs/job_abc123` with valid fields plus `"isAdmin": true`.
7. **Path ID Poisoning**: Create `/jobs/bad$id..slash` with invalid ID characters or length > 64.
8. **Doc-ID Mismatch**: Create `/jobs/job_abc123` with `data.id: "job_other999"`.
9. **Client Timestamp Forgery**: Create `/jobs/job_abc123` with a client-supplied `createdAt` or `updatedAt` not equal to `request.time`.
10. **Owner Transfer on Update**: User `uid_A` attempts to update `ownerUid` to `"uid_B"`.
11. **Oversized String / Unbounded Logs Attack**: Update `title` to > 200 chars or `logs` array to > 60 items.
12. **Terminal Completed State Tampering**: Attempt to mutate `progressPercent` or `codec` on a document whose `existing().status == 'completed'` without transitioning via an allowed reset action.
