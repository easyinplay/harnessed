# 下一阶段：同机跨宿主交接的单一落账权

## Context

Phase 90 已集成在 `main` 的 `912d5cb`，CI 9/9。它拒绝旧尝试结果，但不会退休 `checkpoint adopt` 的来源。真机 smoke 已看到目标成功接管、源仍为 `active`；两个本地账本可以继续推进同一次运行。下一阶段只解决同机 Claude Code / Codex 之间、同一次 workflow 的**单一 harnessed 派发与落账权**。

`docs/adr/0043-cross-host-relay-shared-state-root.md:83` 的普通 `adopt` 是只读复制，不是转移；保持它的兼容语义，且目标始终不写源根。不承诺阻止已启动 agent 继续改工作树，也不涵盖旧版本 CLI、直接编辑账本、跨机器执行、Rust、MCP 或自动进程终止。

## 推荐设计：显式、双步骤、只向前的交接

1. **源端准备。** 设计入口 `harnessed checkpoint handoff --to <host>`（新）。仅从可确认的活动会话精确槽位准备；不要从裸键 fallback 猜来源。当前宿主和目标必须不同，拒绝未结算的受管派发，不能把账本无在途记录解释成 agent 已停。复用 `src/checkpoint/state.ts` 的本地写锁，在一笔源账本原子替换中冻结源运行、失效派发记录，持久化随机交接 ID、目标宿主、仓库键和冻结快照；同一次重复准备返回同一 ID。无效输入或写盘失败不发票。记录不含凭据。
2. **目标端接管。** 扩展 `src/checkpoint/adoptSlot.ts` 和 `src/cli/checkpoint.ts` 的 `checkpoint adopt --from <host> --transfer-id <id>`。只读核对源冻结记录、目标宿主和仓库身份；在目标写锁内检查目标空闲、ID 未被消费；原子写入目标**精确会话槽位**及消费回执，不创建可被其它会话自动分叉的裸槽。只允许当前目标会话对同一已消费 ID 幂等重试，不得重写现有进度。重复接收、目标竞争、错宿主和错仓库拒绝。生成目标的新派发凭据；Phase 90 的源结果不可复用。
3. **在写边界实施冻结。** 复用 `readCurrentWorkflow`、`mutateWorkflow`、`mutateStore`，对 `prompt`、`complete`、`fail`、`reopen` 和其他可推进同一运行的写路径逐一对账。在持对应宿主锁时核对**精确槽位、运行身份和冻结状态**，不要仅在读路径预判；`--force` 不恢复操作权。检查裸槽派生、`start` 覆盖、`gc`/压缩及普通 `adopt` 是否可能丢失或绕过冻结/消费记录；本期宁可保留记录，不引入不安全的自动清理。正常新运行不能冒用已交出的运行身份；普通 `adopt` 不得把已冻结的源快照拷成新的活跃副本。
4. **可诊断恢复。** `status --recover` 区分「已冻结、等待目标接收」「目标已接管」「旧副本不可写」。源冻结后、目标写入前中断，用同一 ID 接收；目标写入后丢失确认，同一会话重试只读回执。首版没有自动取消、TTL、强制抢占、自动换目标或跨会话接管已领取运行；明确报告阻塞，不自动解冻或假装恢复。先把交接失败与修复路径写进 phase 文档，再动源码。

## 实现边界与验证

- 开工前按新阶段做治理审查并将设计、验收和 TDD 计划落在新的 phase 目录，不重复修改 Phase 90。核心文件：`src/checkpoint/{state,workflowStore,adoptSlot}.ts`、`src/checkpoint/schema/currentWorkflow.v1.ts`、`src/cli/{checkpoint,prompt,status}.ts`。优先使用现有本地锁和原子账本写，不引入跨根写锁或新的全局状态根。
- 先写 RED：来源可在普通复制后继续落账；新显式交接准备后，源的派发和完成必须被拒，目标的新结果能被接收。再覆盖冻结后崩溃、确认丢失、双目标会话抢收、旧结果迟到、锁内竞争、无会话身份、普通 adopt 兼容、压缩不丢回执。目标失败与成功都断言未写源根。
- 在独立干净检出，以 `912d5cb` 或核实后的远端后继为基线；不动共享工作树的遗留文件。定向 Vitest、类型检查、Biome、build/受跟踪 hooks 差异、全量 Vitest。最终在隔离的双宿主根与临时仓库验证 `Claude Code → Codex`，人为中断一次，再以同一交接 ID 恢复。报告真实模型调用与 fixture 分别验证了什么。未获明确确认不发版。
