# Checkpoint result attempt binding

## Scope
Implement the approved checkpoint freshness fix. Limit source changes to dispatch, artifact validation, ledger transitions, and checkpoint publication. Keep headless completion unchanged. Do not modify global planning files or run Git in the shared worktree.

### Phase 1: Behavioral reproduction
**Status:** complete

- Add a regression test that drives the real CLI handlers and ledger in `tests/cli/checkpoint-adopt.test.ts`. Generate a prompt, complete its result, reopen, and verify replay is rejected without marking the task done.
- Run and record the failing assertion before changing production code.

### Phase 2: Attempt binding
**Status:** complete

- Register or reuse a dispatch in `src/cli/prompt.ts` under the existing ledger lock. Bind result path and contents to it and capture its Git baseline.
- Invalidate on reopen, retry and adoption. Reject stale results without force bypass. Preserve legacy manual completion on never-retried, unarmed work.
- Recheck the attempt while holding the write lock. Fence terminal publication and checkpoint writes. Repeating the same accepted result must not duplicate writes.

### Phase 3: Verification
**Status:** complete

- Verify stale path, copied content, repeat prompt and completion, retries, wait races, adoption, legacy or unborn Git, descendant commits and unrelated history.
- Run focused tests, TypeScript, Biome, build, full Vitest, and an isolated built CLI smoke test. Check the schema generator scope before touching generated files.
