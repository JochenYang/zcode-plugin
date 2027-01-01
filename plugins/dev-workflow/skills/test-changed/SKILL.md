---
name: test-changed
description: 根据当前改动选择最小但足够的验证范围，执行并解释结果、覆盖缺口与 Gate 判定，并按需回写持久计划的 Test plan 与 Phase log。
when_to_use: 改完代码要验证、不确定该跑哪些测试、需要回归验证或判断阶段 Gate 是否通过时使用。用户说「跑一下测试」「验证一下改动」「这样改会不会影响别的」「确保没问题」「测试还过吗」时加载。
---

请为用户指定的改动范围（若未指定则使用当前工作区改动）设计并执行最小有效验证。

## 流程

1. 读取 AGENTS.md、package/build/test 配置和当前 `git status`。
2. **确定验收依据**，按优先级：
   - `explicit-handoff`：读项目内 `.devflow/<slug>.md`（由 `change-plan` 写入）；其中有 `Plan:` 指针、或 `.devflow` 不存在但 `docs/plans/` 下有相关计划（Status 为 draft/active）时，以 `docs/plans/<slug>.md` 为准
   - `user-pinned`：用户在本轮明确写下的 Goal / Must-have / Out of scope / Acceptance
   - `rebuilt-from-context`：从当前 diff 意图和已讨论的边界重建最小集；只填有依据的字段，缺的写 `unknown`，不编造 Acceptance
   - `unavailable`：都没有
3. 列出行为主张（来自 Acceptance、Test plan 或 diff），每条对应最短命令。
4. 收集未暂存、已暂存与 untracked；勿漏 untracked。
5. 映射改动到模块/API/测试；有依据时优先 Acceptance 与 Verification commands，并标出 Out of scope 改动。
6. 先检查项目实际提供的验证入口和 `docs/verify/README.md`，按类型、静态检查、相关测试、更宽测试、构建、真实场景的顺序选择最小集合。遇到失败先定位。行为改动必须复验用户原始路径，缺少专用验证技能或地图时直接使用项目命令，不假定宿主配置路径。
7. 确认已有测试按 Arrange/Act/Assert 断言行为，而非仅不抛错。对新写或改动的测试做两次假想编辑：弄坏行为时它必须失败，只改内部实现时它必须通过；不满足的标为假绿风险，建议重写而不是带着通过。
8. 执行并记录命令、退出码、环境、耗时、失败摘要；结果回指对应主张或验收项。
9. **回写持久计划**：仅在可写且确定对应计划时更新本次实跑用例。写 `PASS` 或 `FAIL`，附命令、日期、退出码。重跑保留上次失败证据。未跑的用例不得沿用其他版本的通过结论。仅在满足下文全部放行条件后追加 Phase log，记录命令与结果、状态自检、五问、`check-level` 和独立审查记录路径。同一阶段、版本和证据不重复登记。只读验证仅报告结果。
10. 失败时区分产品/测试/环境/flaky；不为绿测改断言逃避。
11. 按风险决定是否扩大范围；列出未跑的高风险路径与未满足的验收项。
12. **结案自查**：命令绿了不等于验收满足，必须逐条对应 Acceptance 或行为主张；看起来合理不算证据；用户说测过了只是口述，没有命令和退出码不构成执行证据；部分测试通过必须写出跳过的数量与理由。以上任一条不满足时，结论不得写可合并/可提交。
13. 检查副作用、临时文件、生成物与工作区变化。

## 分工

用例少时自己验证。需要并行且宿主允许时，派测试角色执行第 6–8 步，回传命令、退出码和失败摘要。主会话核实证据并负责回写，不让多个执行者同时改同一份计划。

## 输出格式

```markdown
## Basis
source: explicit-handoff | user-pinned | rebuilt-from-context | unavailable
plan alignment: aligned | partial | rebuilt | no plan | unavailable
（有依据时列出 Goal / Acceptance / Out of scope）

## Executed
- `command` — PASS/FAIL — exit code
（每条注明它验证的是哪条主张或验收项；没跑的要说明原因）

## Result
主张与结果的对应；失败时分清产品/测试/环境/flaky

## Gaps and recommendation
未跑的高风险路径、未满足的验收项、残余风险、结论
```

无 `explicit-handoff` / `user-pinned` 时，plan alignment 不得写 `aligned`。

只判当前阶段。以下条件缺一项即 `Gate 未过，不得进入下一阶段`：有可核对的验收项；必测项全部 PASS，N/A 有理由；Work items 仅有 `[x]` 或说明理由的 `[–]`；五问及独立审查证据齐全、无阻塞；需要多轮审查时最新 `action` 为 `converged`。旧 Phase log 和当前状态矛盾时先报告，不能引用旧记录放行。全部满足才写 `Gate 通过`。

默认只跑安全可重复验证。不删除用户文件、不重置 Git、不提交/推送；允许的文件修改只有三处：按第 9 步回写 `docs/plans/<slug>.md` 的 Test plan 结果列，Gate 通过时追加 Phase log 行，以及用户同意时在 `docs/verify/` 下新建功能验证地图。用户未要求则不擅自补实现；只列缺失测试与最小建议。
