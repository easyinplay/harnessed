# Task Plan: Mandatory TDD and instruction deduplication

## Goal
Require attempt-bound RED before implementation and GREEN before delivery for high-risk managed tasks; keep strategic reviews independent and trim duplicate instructions.

## Next Step
No remaining local acceptance actions. See [VERIFICATION.md](./VERIFICATION.md) for evidence and the release boundary.

## Current Phase
Phase 5 (local delivery complete)

## Phases

### Phase 1: Requirements & Discovery
- [x] Identify actual TDD enforcement gaps and strategic coupling.
- [x] Verify language ownership and the host update boundary.
- **Status:** complete

### Phase 2: Planning & Structure
- [x] Obtain plan approval; isolate work from the shared tree.
- [x] Initialize phase-local planning artifacts.
- **Status:** complete

### Phase 3: Implementation
- [x] Implement mandatory TDD for new managed task flows, preserving standalone and legacy behavior.
- [x] Decouple the strategic prompts and explicit override logic.
- [x] Trim global and repo instructions without lowering still-needed fallbacks.
- **Status:** complete

### Phase 4: Testing & Verification
- [x] Verify RED ordering, attempt evidence, CLI/headless parity, and strategic independence.
- [x] Verify bilingual fixtures, isolated runtime and full suite.
- **Status:** complete

### Phase 5: Delivery
- [x] Inspect review findings, verify scope, record publish/local-install status separately.
- **Status:** complete

## Decisions Made
| Decision | Rationale |
|----------|-----------|
| Use independent detached checkout at release SHA `1e6fb47d0f3827aa2e3df8d8d594d4d0f9095b5a` | Shared tree contains unrelated active ownership. |
| Preserve host preferences and native fallbacks | Installed v5.1.0 skills are not all refreshed; ordinary chat is outside the managed prompt boundary. |

## Errors Encountered
| Error | Resolution |
|-------|------------|
| Local release checkout has no `main` branch to clone | Fetched the verified exact SHA into a new isolated repository and checked it out detached. |
