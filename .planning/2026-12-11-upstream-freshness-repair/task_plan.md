# Task Plan: Upstream freshness repair

## Goal
Re-verify all 13 stale third-party manifest rows against authoritative upstream evidence, update only evidence-backed `last_known_good_version` values plus today's `last_check`, then commit and push the CI repair.

## Next Step
Collect the three upstream evidence reports and reconcile them into the manifest edits.

## Current Phase
Phase 1

## Phases

### Phase 1: Requirements & Discovery
- [x] Read the CI freshness gate contract: stamp today only after re-verification; npm rows use registry versions, marketplace rows use the published marketplace manifest version, git rows use tags or HEAD evidence.
- [ ] Collect authoritative evidence for all 13 stale rows.
- [ ] Document every observed version and UNKNOWNs in findings.md.
- **Status:** in_progress

### Phase 2: Planning & Structure
- [ ] Decide exact per-manifest values; do not guess unavailable evidence.
- [ ] Limit edits to the 13 stale manifests and this planning directory.
- **Status:** pending

### Phase 3: Implementation
- [ ] Apply evidence-backed manifest edits.
- [ ] Record skipped or unresolved rows without masking them.
- **Status:** pending

### Phase 4: Testing & Verification
- [ ] Run the freshness gate and schema/diff checks.
- [ ] Confirm no unrelated files changed.
- **Status:** pending

### Phase 5: Delivery
- [ ] Commit and push only the scoped repair after verification.
- [ ] Watch the pushed CI quality gate and report the result.
- **Status:** pending

## Decisions Made
| Decision | Rationale |
|----------|-----------|
| Repair in the shared main checkout | Worktree is clean after the archive commits; the change is a small scoped CI repair. |
| Do not install or update third-party components | The gate asks for provenance evidence, not host mutation. |

## Errors Encountered
| Error | Resolution |
|-------|------------|
| Inline Python heredoc/quoting broke twice during earlier cleanup | Use temporary script files or PowerShell/Bash native checks instead. |
