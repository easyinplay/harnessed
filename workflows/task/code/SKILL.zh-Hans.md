---
name: task-code
description: |
  按锁定的 spec 写子任务代码，并把进度写回 progress.md 以便跨 session 续跑。/task 链内这是唯一生产实现步 —— 排在必跑 RED 步（task-test）之后并记录 GREEN。
trigger_phrases:
  - "code this subtask"
  - "task-code workflow"
  - "Stage 3 code"
  - "跑 task-code"
---

# task-code workflow (v3)

## Overview

2-phase 子工作流，将 CLAUDE.md Stage ③.b 子任务编码纪律映射到 harnessed runtime，
完整采用 `harnessed.workflow.v3` schema（Phase v3.0-3.4 W0 T3.4.W0.7 — D-09 L0
Discipline Substrate + D-05 conditional `invokes_tools` + D-15
planning-with-files plugin）。

| phase | id | upstream | model | capability / invokes_tools |
| ----- | -- | -------- | ----- | -------------------------- |
| 1 | `01-code` | karpathy | sonnet | `invokes_tools: [{if: phase.architecture_health_audit, tool: improve-codebase-architecture}, {if: subtask.bug_root_cause_unknown, tool: diagnose}]` |
| 2 | `02-progress` | planning-with-files | haiku | `{{ capabilities.planning-with-files.cmd }}` / `invokes: /plan` / `artifacts_expected: [progress.md]` |

每阶段配置从 `workflows/task/code/workflow.yaml` 加载；engine.runRouting 通过
`@anthropic-ai/claude-agent-sdk` 0.3.142+ 将每个阶段 spawn 为 sub-agent。

## Karpathy 4 心法 (L0 Discipline Substrate always-on)

Phase 01-code 的 upstream 是 `karpathy`——runtime engine 加载 `workflows/disciplines/
karpathy.yaml` discipline rules 横切应用（Think Before Coding / Simplicity
First / Surgical Changes / Goal-Driven Execution + ≤200L hard limit + no-feature-creep
+ trust-internal-code + no-comments-default）。不 invoke slash cmd，通过 hook 强制
behavioral rule，遵循 D-09 L0 Discipline Substrate。

## mattpocock conditional route (D-05 invokes_tools)

Phase 01-code 根据 phase fact context 条件性 fire 2 个 mattpocock 招式：
- `improve-codebase-architecture` — 周期架构健康审查（当 `phase.architecture_health_audit == true`）
- `diagnose` — bug 系统化排错（当 `subtask.bug_root_cause_unknown == true`）

2 个触发条件 OR-chain，任 1 触发即 invoke 对应招式——互不排斥（对应 CLAUDE.md
「mattpocock 招式按需召唤」模式，NOT exclusive）。无触发 = pure karpathy 心法 only。

## Phase 92 — TDD 必跑链内的 GREEN 步

这是 /task 链唯一生产实现步。链为 TDD 必跑时，RED 步（task-test）已写好失败测试：

1. `harnessed prompt task-code` 在 RED 步被验收（done + 证据 verified + 完成 claim
   complete + attempt-bound）之前**拒绝**发实现 prompt。失败 / 待定 / 未验收 /
   `--force` 覆盖的 RED 都不作数 —— 没有交互式捷径。
2. 对着失败测试写生产代码 —— 绝不改写 RED 步产出的测试文件来让它们通过。
3. 重跑**同一批**测试，把 GREEN 记录（命令 + 实际通过结果）追加到**同一个**
   `tdd-evidence.md`。`harnessed checkpoint complete task-code` 在证据文件同时携带
   红绿两侧、且相对红色验收已变化之前拦下 —— `--force` **不能**覆盖。任务若真被
   误判为必跑，逃生通道是 `harnessed checkpoint fail` + 用纠正后的 facts 重新规划，
   而不是覆盖。

低风险链整个跳过 task-test —— 以上都不适用。

## CodeGraph navigation (opt-in, v4.17.0)

项目存在 `.codegraph/` 索引时（opt-in 的 CodeGraph 语义索引 — 对应
`capabilities.yaml` 的 `codegraph` entry），符号查找 / 调用链 / 影响面分析优先用
codegraph MCP 工具（`codegraph_explore`），替代 grep/glob/逐文件 Read 爬取。
无 `.codegraph/` 则跳过（不做安装劝导）。

## Phase 02-progress planning-with-files plugin 直接对接 (Q-AUDIT-5a LOCKED Option A)

02-progress 调用 **Claude Code plugin** slash command `/plan` 更新
`.planning/phases/<NN>-<slug>/` 下的 `progress.md`——跟踪 subtask 完成 / blocked / next step，
遵循捆绑的「跨 session 恢复」模式 + R20.6 Manus-style 持久化。需要安装
`planning-with-files` Claude Code plugin（通过 Claude Code plugin marketplace 安装）。

## 如何调用

!`harnessed checkpoint intent task-code`

> 上方 banner(如出现)表示本次调用已在引擎**登记**(intent 标记)——尚未合规:按下方步骤(prompt → spawn → checkpoint complete)完成即解除;在此之前每 turn 会持续注入 `<workflow-intent>` 提醒。

下面这套编号序列**就是** state machine —— 用 Bash 执行。**不要**从上方 Overview 自行演绎等价流程:
freestyle 会旁路引擎(无 ledger、无 evidence guard)。harnessed 给你 spawn-ready prompt;**你**用
{{ host.native }} {{ host.spawn_subagent.zh_tool }} spawn subagent(保持 session 响应 + 让澄清 round-trip 能回到用户)。

**不要** pipe 到 `harnessed run task-code` —— 那是 CI/headless 路径({{ host.harnessed_run_warning_note.execution_tail }}

1. Bash: `harnessed prompt task-code --task "$ARGUMENTS" --json` → 解析 `{prompt, max_iterations, model, result_file}`。
2. 用 {{ host.native }} subagent({{ host.spawn_subagent.zh_tool }})以该 `prompt` + `model` spawn。sub 自己把最终结果写入 `result_file`(prompt 里给出的那个路径)—— **完成信号是文件**,不是聊天消息:后台 / 被 re-parent 的 agent 消息可能永不到达,不要等它。然后用 harnessed 自己的完成闸门驱动交付:
   - 闸门是 `harnessed checkpoint complete task-code --result-file <result_file> --wait 60` —— 单次调用最多等 60 秒,sub 需要更久就重复**同一条**命令;它对声明的产物、TDD boundary、逐字 `<promise>COMPLETE</promise>` 三者 fail-closed。
   - 若被拦下,跑 `harnessed checkpoint fail task-code --failing-tests <n>` 记录本次尝试;命中停机条件时它会打印 BUDGET-EXHAUSTED / NO-PROGRESS / BREAK-LOOP。
   - **仅当**这三者都未触发时才允许重 spawn。任一触发即停:重新收敛子任务范围、修掉阻塞点,或上报用户。绝不越过停机指令继续重 spawn。
3. 若 sub 的输出含 `STATUS: NEEDS_CLARIFICATION` + 问题列表(从 `result_file` 读 —— 聊天消息可能永不到达):STOP,用 {{ host.ask_user }} 原样转达,把答案 append 进 spec,再重 spawn。
4. 当 `result_file` 携带完成标记时:Bash `harnessed checkpoint complete task-code --result-file <result_file> --wait 60 --summary "<one-line>"`。fail-CLOSED —— 除非声明的 `artifacts_expected` 文件全部存在、TDD boundary 通过(证据非空 / 红绿两侧齐全 / 测试文件未被删除)、且结果文件含逐字 `<promise>COMPLETE</promise>`(或结构化 COMPLETE 状态),否则拦下。`--wait 60` 只约束**单次**调用为 60 秒 —— sub 需要更久就重复**同一条**命令,绝不无限等待。`--result <text>` 是内联变体;`--result-file` 优先且在 Windows 上引号安全。`result-wait-timeout` 退出码表示 sub 尚未发出完成信号 —— 重复同一条命令;`--force` 记录可审计的覆盖(`evidence_status=overridden`),不是静默放行。
5. 若 complete 闸门拦下:Bash `harnessed checkpoint fail task-code --failing-tests <n>` 记录本次尝试。命中停机条件时会打印 `BUDGET-EXHAUSTED` / `NO-PROGRESS` / `BREAK-LOOP`。**仅当**三者都未触发时才允许重 spawn;任一触发即 STOP —— 重新收敛子任务范围、修掉阻塞点,或上报用户。

<!-- harnessed-generated:v4.13.1 -->

## References

- D-09 — L0 Discipline Substrate always-on (karpathy 心法 4 条 cross-cutting)
- D-05 — phase-level `invokes_tools` conditional tool fire
- D-15 + Q-AUDIT-5a — planning-with-files = Claude Code plugin slash cmd `/plan`
- D-02 — SKILL.md `name:` bare slash cmd (`task-code` NOT `task/code`) per ADR 0030
- `workflows/disciplines/karpathy.yaml` — 4 心法 + ≤200L hard limit 等 rules (L0 substrate)
- `workflows/capabilities.yaml` — improve-codebase-architecture / diagnose / planning-with-files entries
- `workflows/defaults.yaml` — ralph_max_iterations.task-code.* values (T3.4.W2.2 followup)
- `docs/WORKFLOW.md` — 4-stage workflow mermaid + Stage ③ Execute 章节
