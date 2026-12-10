# Phase 91 handoff runbook

Use this flow to move one registered workflow between Claude Code and Codex on the same machine. Both hosts need a compatible `harnessed` writer, configured separate state roots, and a native session identity. Use the same repository and project directory on both sides. Do not simulate a session ID or change the state roots to work around a refusal.

## Prepare and claim

1. In the source session, start a **new** workflow with the approved gates plan. `PLAN_JSON` below is the verbatim plan returned by `harnessed gates` for `MASTER`. Do not use this flag to retrofit an already running workflow.

   ```bash
   harnessed checkpoint start "$MASTER" --plan "$PLAN_JSON" --handoff-ready
   ```

2. Stop the source worker and settle outstanding managed attempts through the normal workflow before freezing. Freeze only when ready to hand off: this first version does not automatically thaw or change the destination.

   ```bash
   harnessed checkpoint handoff --to codex
   ```

3. Open the receiving Codex session in the same project directory, then claim the returned transfer ID. For the reverse direction, swap the two host names. Use `status --recover` to find the next task; do not run `checkpoint start` on the imported workflow.

   ```bash
   harnessed checkpoint adopt --from claude --transfer-id "$TRANSFER_ID"
   harnessed status --recover
   ```

4. Issue a new `harnessed prompt <sub> --json` from the receiving session. The resulting file and receipt are specific to this dispatch; do not reuse the source result. Finish through `harnessed checkpoint complete <sub> --result-file <path>`.

## If interrupted

- After freeze but before claim, retry the same transfer ID on the configured receiving host. The source remains frozen, even if a target is unavailable.
- If claim may have succeeded but its response was lost, retry from the **same** receiving session. The original receipt is returned without restoring or overwriting progress. A different session does not take ownership.
- If either state root is unreadable, aliased, or occupied, stop and inspect it. Do not delete a ledger, retarget a frozen run, or use an old binary to bypass the guard.
- `status --recover` reports local evidence only. A source freeze is not proof that the target has claimed it.

Ordinary `adopt` remains a copy operation for unregistered workflows, not a transfer of write authority. This feature guards harnessed dispatch and checkpoint writes; it cannot stop a worker from changing source files outside harnessed. A second onward handoff, cross-machine recovery, and power-loss durability are outside this version.
