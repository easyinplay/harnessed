---
name: discuss-strategic
description: |
  新功能、新里程碑或新产品方向启动前跑 gstack 战略治理关卡。用于商业范围或用户价值尚不明确的场合。
trigger_phrases:
  - "discuss strategic"
  - "战略层澄清"
  - "office hours"
  - "新功能启动"
  - "跑 discuss-strategic"
---

# discuss-strategic 工作流 (v3)

## 概述

本子工作流独立判断两个 gstack 治理关卡，然后持久化已有决策。
`/office-hours` 澄清商业范围和用户价值。`/plan-ceo-review` 审查产品定位和范围。

| 阶段 | id | upstream | model | 能力 / 调用 | 门控 / 产物 |
| ----- | -- | -------- | ----- | -------------------- | ---------------- |
| 1 | `01-office-hours` | gstack | opus | `{{ capabilities.gstack-office-hours.cmd }}` | `gate: judgments.strategic-gate.office-hours.fires` |
| 2 | `02-plan-ceo-review` | gstack | opus | `{{ capabilities.gstack-plan-ceo-review.cmd }}` | `gate: judgments.strategic-gate.plan-ceo-review.fires` |
| 3 | `03-persist` | planning-with-files | haiku | `{{ capabilities.planning-with-files.cmd }}` + `invokes: /plan` | `artifacts_expected: [findings.md]` |

## 能力引用

Sister `workflows/capabilities.yaml` 条目：
- `gstack-office-hours` — Bucket 3 治理关卡（impl: gstack, cmd: /office-hours）
- `gstack-plan-ceo-review` — Bucket 3 治理关卡（impl: gstack, cmd: /plan-ceo-review）
- `planning-with-files` — Bucket 4 核心能力（impl: claude-code-plugin, cmd: /plan）

## 门控引用

Sister `workflows/judgments/strategic-gate.yaml`:
- `office-hours.fires` — `phase.type in ['new_project', 'new_milestone', 'new_feature']`
- `plan-ceo-review.fires` — `phase.type == 'new_project' or phase.is_major_release == true`

## 调用方式

- Slash command: `/discuss-strategic <text>`（`harnessed setup` 后可用）

## 路由规则

跳过条件（sister CLAUDE.md "战略层 ❌ 跳过"）：
- bug 修复 / 技术债 / 实现细节
- scope 已在历史 `.planning/` 或 design doc 定义
- continuing 已有 phase 的执行
- 用户已给明确 ticket / spec

## 如何调用

澄清需要真实用户对话,所以本阶段直接在**本 session** 跑 —— **不要** spawn,也**不要**自行演绎:
按以下步骤走,把 locked spec 持久化给执行阶段。

1. 对 "$ARGUMENTS" 评估澄清判据:
   - **战略层：** 独立判断两个门。新项目、新里程碑或新功能跑 gstack `/office-hours`；新项目或重大发布跑 `/plan-ceo-review`。用户明确要求只覆盖点名的门；仅提及名称不算请求。两个门都触发才都跑。
   - **Phase 层** —— ≥2 个 open implementation decision / 跨 phase API contract 不清 → GSD `/gsd-discuss-phase`
   - **子任务层** —— ≥2 个不同方案 / 核心算法 / API contract 设计 / 高错误成本 → superpowers brainstorming
2. 对每个 fire 的层与用户对话(option 型决策用 {{ host.ask_user }}),锁定每个 open decision。
3. 不 fire 的层透明 skip —— 说明哪些被 skip 及原因。
4. 把 locked 决策持久化到 `.planning/`(planning-with-files 的 `findings.md` / `task_plan.md`)。

产出:一份 locked spec,执行阶段(`/plan` → `/task` → `/verify`)无需再问用户即可消费。

<!-- harnessed-generated:v4.13.1 -->

## 参考资料

- D-04 Stage ① Discuss 三层（战略层 / phase 层 / 子任务层）
- D-12 gstack 治理关卡强制
- workflows/capabilities.yaml — gstack-office-hours / gstack-plan-ceo-review / planning-with-files
- workflows/judgments/strategic-gate.yaml — office-hours / plan-ceo-review triggers
- workflows/defaults.yaml — ralph_max_iterations.discuss-strategic.* values (W2.2 backfill)
