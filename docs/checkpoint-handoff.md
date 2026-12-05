# Same-machine checkpoint handoff

Use this flow to transfer a new workflow between Claude Code and Codex on the same machine. Both hosts must run harnessed 5.1.0 or newer, use separate configured state roots, and have a native session identity. Use the same repository and project directory on both sides.

1. In the source session, start a new workflow with the approved plan from `harnessed gates`. An existing run cannot opt in after it has started.

   ```bash
   harnessed checkpoint start "$MASTER" --plan "$PLAN_JSON" --handoff-ready
   ```

2. Stop the source worker and settle outstanding attempts before freezing. The command prints the transfer ID. The source stays frozen even if the receiver is unavailable.

   ```bash
   harnessed checkpoint handoff --to codex
   ```

3. In the receiving Codex session, claim the ID and check the next task. For Codex-to-Claude Code handoff, swap the two host names. Do not restart the imported workflow with `checkpoint start`.

   ```bash
   harnessed checkpoint adopt --from claude --transfer-id "$TRANSFER_ID"
   harnessed status --recover
   ```

4. In the receiving session, issue `harnessed prompt <sub> --json`. Use the newly issued result path and receipt with `harnessed checkpoint complete <sub> --result-file <path>`. A source result cannot complete a receiver's dispatch.

If interrupted, retry the same transfer ID from the same receiving session. A retry does not overwrite new progress, and a different session cannot claim a consumed transfer. `status --recover` reports local state only; source freeze is not proof of receipt. If a root is unreadable, aliased, or occupied, stop and inspect without deleting the ledger or switching to an older writer.

Ordinary `adopt` still copies runs that did not opt in; it does not transfer write authority. This release does not automatically thaw a frozen source, support a second onward transfer, or provide cross-machine recovery. The guard applies to harnessed dispatches and checkpoints, not writes made by an agent outside harnessed.
