# Findings & Decisions

## Requirements
- Mandatory TDD for core/algorithm/data/high-risk/reliability work, not a blanket requirement for low-risk work.
- `/office-hours` and `/plan-ceo-review` use independent triggers. Preserve explicit invocation without cross-firing or treating passive mentions as requests.
- Remove duplicate workflow handbooks, not personal boundaries or repo-specific policy.

## Research Findings
- `workflows/task/auto/workflow.yaml` schedules test after code; `src/checkpoint/tddBoundary.ts` currently accepts reasoned SKIPPED without knowing the task requirement.
- Default strategic predicates are already separate; interactive guidance and user overrides still bind the pair.
- `HARNESSED_USER_LANG` and output disciplines govern harnessed prompt paths, not all native chat. `--lang` has a different scope.
- No public skills-only refresh was found. Do not invoke upstream updates, modify real settings, or replace the installed binary for this task.

## Technical Decisions
| Decision | Rationale |
|----------|-----------|
| Reuse existing ledger, dispatch attempts and TDD boundary | Avoid a second state machine or accepting old artifacts. |
| Evidence validates the record, not external command execution | Do not run commands found in result files. |

## Issues Encountered
| Issue | Resolution |
|-------|------------|
| Shared checkpoint sources are dirty and older than release | Start on the verified release snapshot in an independent local checkout. |
