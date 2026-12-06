---
name: task-test
description: |
  用 red-green-refactor 循环为子任务写并跑测试，测试挂了走排障流程。/task 链内它是排在编码之前的必跑 RED 步（只写失败测试）；独立调用时跑完整循环。
trigger_phrases:
  - "test this subtask"
  - "task-test workflow"
  - "Stage 3 test"
  - "TDD red-green-refactor"
  - "跑 task-test"
---

# task-test workflow (v3)

## 概述

单阶段子工作流，将用户 CLAUDE.md Stage ③.c 子任务测试 + TDD
强烈建议开启纪律映射到 harnessed 运行时，完整采用 `harnessed.workflow.v3`
schema（Phase v3.0-3.4 W0 T3.4.W0.8 — D-09 L0 Discipline Substrate + D-04 关卡引用
+ D-05 条件式 `invokes_tools` + D-13 tdd 能力别名）。

| phase | id | upstream | model | capability / invokes_tools | gate |
| ----- | -- | -------- | ----- | -------------------------- | ---- |
| 1 | `01-test` | superpowers | sonnet | `{{ capabilities.tdd.cmd }}` + `invokes_tools: [{if: test_fail == true, tool: diagnose}]` | `judgments.tdd-gate.tdd-strongly-suggested.fires` |

每阶段配置从 `workflows/task/test/workflow.yaml` 加载；engine.runRouting
通过 `@anthropic-ai/claude-agent-sdk` 0.3.142+ 将每个阶段作为 subagent 启动。

## TDD 关卡（D-04 + judgments/tdd-gate.yaml fires_when OR-chain — Phase 92 必跑）

关卡 `judgments.tdd-gate.tdd-strongly-suggested.fires` 机器化 TDD 必跑判据 OR-chain：
- `subtask.is_core_business_logic == true`
- `subtask.is_algorithm == true`
- `subtask.is_data_processing == true`
- `subtask.regression_risk == 'high'`
- `subtask.reliability_required == true`
- `subtask.type in ['core_logic', 'algorithm']`

Phase 92 — fires 即必跑（MANDATORY）：type 标签不再能否决任何东西（旧的
`skips_when: type in [crud, ui_polish, docs_only]` 已移除 —— 高风险 CRUD 照样跑 TDD）。
低风险 crud / ui_polish / docs_only 以诚实的方式保持豁免：没有任何必跑信号时上面这条
chain 本身就是 false，关卡不触发。

**两种模式。** 在 /task master 链内，本 sub 是 RED 步，排在 task-code 之前：只写失败
测试 —— 生产代码是 task-code 的职责。独立调用（`/task-test` 单独发起）保持完整
red-green-refactor 循环。必跑链内 `SKIPPED` 永不作数，`--force` 无法覆盖拦阻；绿色记录
由 task-code 在同一个 `tdd-evidence.md` 上追加（两侧齐全，文件相对红色验收时已变化）。

关卡 4 级引用由 `judgmentResolver`（T2.3.W0.4 SHIPPED）在 expr-eval 求值**前**预解析——
运行时引擎在关卡未触发时跳过该阶段。

## D-13 tdd 能力别名

能力 `tdd`（per capabilities.yaml L346-359）主 impl 为 `superpowers:test-driven-
development`，别名 `[{impl: mattpocock-skills, cmd: /tdd}]` — 两者可替代 per D-13
LOCKED 决策。`{{ capabilities.tdd.cmd }}` 默认 resolve 至 superpowers
SDK，用户发出明确信号时可切换至 mattpocock /tdd 别名路径。

## 条件式 diagnose 调用（D-05 invokes_tools）

阶段 01-test 在 `test_fail == true` 时条件性触发 `diagnose`（capabilities.yaml L55-64 mattpocock-skills
/diagnosing-bugs）— 对应 sister CLAUDE.md「系统化排错」模式；
测试失败时进入 diagnose 循环（reproduce → minimise → hypothesise → instrument →
fix → regression-test），测试通过则完全跳过 diagnose。

## 用 CodeGraph 收窄测试范围（opt-in，presence-conditional）

**仅当项目存在 `.codegraph/` 索引且 `codegraph` 在 PATH 上时生效。** 两者任一缺失就照旧跑
全量测试，**且静默 —— 不做安装提示**（与 `workflows/task/code` 的 CodeGraph 导航同一条既定
契约）。

两者都在时，从工作树 diff 推导出受影响的测试文件并优先跑它们（上游自带的 CI/hook 配方）：

```bash
AFFECTED=$(git diff --name-only HEAD | codegraph affected --stdin --quiet)
if [ -n "$AFFECTED" ]; then npx vitest run $AFFECTED; fi
```

`codegraph affected` 从改动的源文件出发，传递式追踪 import 依赖（默认深度 5）找到能触达它们
的测试文件。**不要**先重建索引或跑 `codegraph sync`：索引在每次文件变更时自动同步。

**affected 列表为空表示「跑全量套件」，绝不是「什么都不跑」。** 空的含义是「没追踪到边」，
而非「没有东西需要验证」：diff 可能触及图未建模的文件（配置、fixture、生成代码），也可能只是
图落后了。一个能悄无声息跑零个测试的收窄启发式会把绿色跑结果变成谎言，所以列表为空时直接
回退到全量套件。

**收窄跑只是快速首过，不能替代全量套件。** 它用于 red-green 内循环拿快速反馈。**本 sub 的完成
证据必须来自一次全量跑** —— `artifacts_expected` / `tdd-evidence.md` 中引用的测试日志、以及
支撑 `<promise>COMPLETE</promise>` 的那次运行，都是全量套件的结果。绝不允许仅凭一次收窄跑通
就把本 sub 标记为完成。

## 如何调用

!`harnessed checkpoint intent task-test`

> 上方 banner(如出现)表示本次调用已在引擎**登记**(intent 标记)——尚未合规:按下方步骤(prompt → spawn → checkpoint complete)完成即解除;在此之前每 turn 会持续注入 `<workflow-intent>` 提醒。

下面这套编号序列**就是** state machine —— 用 Bash 执行。**不要**从上方 Overview 自行演绎等价流程:
freestyle 会旁路引擎(无 ledger、无 evidence guard)。harnessed 给你 spawn-ready prompt;**你**用
{{ host.native }} {{ host.spawn_subagent.zh_tool }} spawn subagent(保持 session 响应 + 让澄清 round-trip 能回到用户)。

**不要** pipe 到 `harnessed run task-test` —— 那是 CI/headless 路径({{ host.harnessed_run_warning_note.execution_tail }}

1. Bash: `harnessed prompt task-test --task "$ARGUMENTS" --json` → 解析 `{prompt, max_iterations, model, result_file}`。
2. 用 {{ host.native }} subagent({{ host.spawn_subagent.zh_tool }})以该 `prompt` + `model` spawn。sub 自己把最终结果写入 `result_file`(prompt 里给出的那个路径)—— **完成信号是文件**,不是聊天消息:后台 / 被 re-parent 的 agent 消息可能永不到达,不要等它。然后用 harnessed 自己的完成闸门驱动交付:
   - 闸门是 `harnessed checkpoint complete task-test --result-file <result_file> --wait 60` —— 单次调用最多等 60 秒,sub 需要更久就重复**同一条**命令;它对声明的产物、TDD boundary、逐字 `<promise>COMPLETE</promise>` 三者 fail-closed。
   - 若被拦下,跑 `harnessed checkpoint fail task-test --failing-tests <n>` 记录本次尝试;命中停机条件时它会打印 BUDGET-EXHAUSTED / NO-PROGRESS / BREAK-LOOP。
   - **仅当**这三者都未触发时才允许重 spawn。任一触发即停:重新收敛子任务范围、修掉阻塞点,或上报用户。绝不越过停机指令继续重 spawn。
3. 若 sub 的输出含 `STATUS: NEEDS_CLARIFICATION` + 问题列表(从 `result_file` 读 —— 聊天消息可能永不到达):STOP,用 {{ host.ask_user }} 原样转达,把答案 append 进 spec,再重 spawn。
4. 当 `result_file` 携带完成标记时:Bash `harnessed checkpoint complete task-test --result-file <result_file> --wait 60 --summary "<one-line>"`。fail-CLOSED —— 除非声明的 `artifacts_expected` 文件全部存在、TDD boundary 通过(证据非空 / 所需的红色侧或红绿两侧齐全 / 测试文件未被删除)、且结果文件含逐字 `<promise>COMPLETE</promise>`(或结构化 COMPLETE 状态),否则拦下。必跑链内适用严格 RED 契约:`SKIPPED` 永不作数、其他 phase 的同名陈旧文件永不作数、`--force` **不能**覆盖拦阻。`--wait 60` 只约束**单次**调用为 60 秒 —— sub 需要更久就重复**同一条**命令,绝不无限等待。`--result <text>` 是内联变体;`--result-file` 优先且在 Windows 上引号安全。`result-wait-timeout` 退出码表示 sub 尚未发出完成信号 —— 重复同一条命令;必跑链之外 `--force` 记录可审计的覆盖(`evidence_status=overridden`),不是静默放行 —— 且下游永不拿它当必跑证据。
5. 若 complete 闸门拦下:Bash `harnessed checkpoint fail task-test --failing-tests <n>` 记录本次尝试。命中停机条件时会打印 `BUDGET-EXHAUSTED` / `NO-PROGRESS` / `BREAK-LOOP`。**仅当**三者都未触发时才允许重 spawn;任一触发即 STOP —— 重新收敛子任务范围、修掉阻塞点,或上报用户。

<!-- harnessed-generated:v4.13.1 -->

## 参考资料

- D-09 — L0 Discipline Substrate always-on
- D-04 — `gate` 4 级引用由 `judgmentResolver` 预解析
- D-05 — 阶段级 `invokes_tools` 条件工具触发
- D-13 — tdd 能力 2 impl 候选别名（superpowers 主 + mattpocock /tdd 备）
- D-02 — SKILL.md `name:` 裸斜杠命令（`task-test` 而非 `task/test`）per ADR 0030
- `workflows/judgments/tdd-gate.yaml` triggers.tdd-strongly-suggested
- `workflows/capabilities.yaml` — tdd（superpowers + mattpocock 别名）+ diagnose 条目
- `workflows/defaults.yaml` — ralph_max_iterations.task-test.* 值（T3.4.W2.2 followup）
- `docs/WORKFLOW.md` — 4-stage 工作流 mermaid + Stage ③ Execute 章节
