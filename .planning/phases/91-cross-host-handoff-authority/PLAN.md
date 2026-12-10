---
status: design-approved
---

# Phase 91: 同机跨宿主交接的单一落账权

## Context

Phase 90 (`912d5cb`, CI 9/9) 将完成结果绑定到一次派发，但普通 `checkpoint adopt` 仍是只读复制，源运行仍可保持 `active`。Phase 91 以显式交接补足同一次 workflow 的单一 harnessed 派发与落账权。

延续 [ADR-0043](../../../docs/adr/0043-cross-host-relay-shared-state-root.md)：宿主账本分离，目标端不锁或写源根。未参与显式交接的旧运行保留普通 `adopt` 行为。本期不提供进程终止、任意文件写入隔离、跨机器接管、自动超时抢占、自动解冻或发行。

## Tasks and acceptance criteria

1. **T1: 治理与 RED（无依赖）。** 完成新阶段治理、兼容性与架构检查，再锁实现计划。先复现普通复制后源仍可推进；对显式交接路径，断言源被冻结后不得派发、落账或发布 checkpoint，目标发出新凭据后能正常完成。主路径使用现有 `src/checkpoint/state.ts`、`src/checkpoint/adoptSlot.ts` 和 `tests/cli/checkpoint-adopt.test.ts`。
2. **T2: 源端冻结（依赖 T1）。** 在 `src/cli/checkpoint.ts` 增加拟定入口 `checkpoint handoff --to <host>`。经源本地写锁识别精确活动会话和运行，拒绝同宿主、别名根、会话不明、会留下可写副本的交接及未结算的受管派发。冻结和目标宿主/仓库绑定的随机 ID 一次写入；失败不返回 ID，同一请求重复得到同一 ID。`prompt`、`complete`、`fail`、`reopen` 等写路径在执行回调/产生副作用前检查冻结，`--force` 不授予旧执行权。另核对 `start`、底层发布、裸槽 fallback 和 GC，避免覆盖冻结记录或从旧副本继续。无在途记录不等于进程已经退出。
3. **T3: 目标接管（依赖 T2）。** 扩展 `checkpoint adopt --from <host> --transfer-id <id>`。严格读取冻结记录；坏账本不能视为空。目标在自己的写锁内一次持久化精确会话槽位和消费回执，不覆盖已有进度，不创建可自动分叉的裸槽。先核对回执再处理占用；同一接收会话重复提交返回原回执，另一会话抢收拒绝，旧冻结记录不得被普通 `adopt` 复制成 active。保留进度与证据引用，不继承旧派发或 intents。消费回执与冻结记录不随槽位正常修剪。两端须使用支持该契约的版本。
4. **T4: 恢复与验收（依赖 T3）。** `status --recover` 说明本地冻结或已接管状态，不登记未经核实的远端状态。冻结后、领取前中断，重试原 ID；写入后丢失确认，同一会话重试不重放快照。目标占用、错宿主、错仓库、根别名、过期派发、锁竞争和两会话重复接收都要失败且不污染状态。源文件内容与 mtime 在目标成功/拒绝/重试后保持不变。不得通过 `checkpoint start` 重置已接管运行。完成定向与全量 Vitest、类型检查、Biome、build/hooks 漂移检查及隔离双宿主 CLI 冒烟；如执行真实模型调用，单独记录其证据。共享工作树的其他文件不动，不发版。

## 准入决定

维护者确认：**首版只支持启动时显式登记的新运行**。通过 `checkpoint start` 的 opt-in 参数（暂定 `--handoff-ready`）从创建起登记精确会话、运行 ID 和受管资格，不在中途升级旧槽位。普通 `adopt` 从登记之刻起拒绝复制这条运行；未登记的旧运行维持普通 `adopt` 行为。禁止 headless 执行进入已登记槽位；不得用无在途凭据来替代准入检查。两端需使用兼容版本。详见 `findings.md`。

## Open Questions

无待确认的范围决策。先用 T1 的隔离 RED 固定准入和兼容性边界，再完成治理收口和执行交接。
