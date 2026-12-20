---
name: commit-review
description: 提交前检查改动范围、验证证据、敏感信息与 Git 规范，生成可供确认的分支与提交信息提案，并给出 Testing / Risk / How to revert 三行结论。
when_to_use: 准备提交代码、要 commit message、或判断能不能提交时使用。用户说「提交吧」「帮我写个 commit」「这些改动可以提交吗」「分几个提交好」「提交前看看有没有问题」时加载。
---

请审查用户指定的范围（默认当前工作区与暂存区）是否适合形成一个提交，并生成提案；不要实际提交。

## 流程

1. 读取 AGENTS.md 中的 Git、测试和安全规则。
2. **对照验收依据**：优先读项目内 `.devflow/<slug>.md`；其中有 `Plan:` 指针、或 `.devflow` 不存在但 `docs/plans/` 下有相关计划（Status 为 draft/active）时，以 `docs/plans/<slug>.md` 为准；其次是用户本轮明确写下的范围；再次从 diff 重建；都没有写 `unavailable`。能对照时给出 `matched` / `drift` / `n/a`，不能对照时不得声称 matched。
3. 存在 `docs/plans/<slug>.md` 时：确认计划文件包含在本次提交内；Test plan 仍有 `pending` 条目、Work items 存在 `[~]`/`[?]`、或 Phase log 缺少该阶段的通过记录或该行没有状态自检证据时列入阻塞项或范围说明；Status 只能在 Work items 全部落定（`[x]`/`[–]`）且 Test plan 全部有通过证据时标 `done`。当前活跃任务（`.devflow/<slug>.md` 为 draft/active 的那个 slug）的 `.devflow/<slug>/review-*.json` 存在时，取编号最大的一轮，用 `review` skill 的 `scripts/review-gate.mjs` 跑出的 action 必须是 `converged`；否则 NOT READY（low-risk 单轮且无状态文件除外）。其他 slug 下遗留的状态文件与本次提交无关，不参与判断。验收依据含 `Frozen checks` 时对照本次 diff：改动冻结文件且无用户明确授权，列为阻塞项。
4. 获取 `git status --short`、未暂存/已暂存 diff 与 untracked。
5. 判断是否单一职责；指出应排除、拆分或补充的文件。
6. 搜索疑似密钥、Token、Cookie、私钥、`.env`、生产地址、调试日志和临时文件。
7. 检查生成物、lockfile、迁移、配置和公共 API 变化是否合理。
8. 读取命令级测试证据；无则要求最短验证。按改动内容定风险 tier（认证、支付、密钥、迁移、CI workflow、公共 API 与不可逆数据操作按 high）；敏感路径存在未关闭的安全 finding 时 NOT READY。自己说测过只是口述，不构成批准。
9. 按项目规则生成分支名与 commit message（subject：英文祈使、小写开头、无句号）。
10. 若需 body：保持简短自然——subject 已说清则整体省略；否则先一句说明为什么改，再用 2–4 条 bullet 列核心改动，最后一行写验证结果。写最终状态而不是过程；改动后重读一遍，确保描述仍与最终 diff 一致。
11. 用户要开 PR/MR 时一并给出正文：不超过 40 行，按此顺序使用 `##` 标题，空着的省略——`Why`、`What changed`、`Scope`、`Tradeoffs`（只写审查者会追问的被否方案）、`Blast Radius`（可能影响的地方与依据）、`Verification`（命令与退出码）。长输出放进文件或评论，正文只放链接。
12. 项目有提交规范校验工具时（git hook、校验脚本或 MCP 工具），用提案的 message/branch/files 调用它：`ERROR` → NOT READY；`WARN` 记入阻塞项或范围说明。不可用则写明未做机器校验，不假装已校验。
13. **结案自查**：没有 plan 不单独构成 NOT READY；但命令绿了不等于验收满足、看起来合理不算证据、用户说测过了只是口述——这三条不满足时必须 NOT READY。
14. 提出确认问题；不运行 `git add` / `git commit` / `git push`。

## 输出格式

```markdown
## Readiness
READY / NOT READY

## Blocking items
阻塞项；无则写 None

## Proposed commit
分支：`type/name`

提交信息：
```text
type(scope): subject

- reason or goal
- core change
- verification result
```

Testing: <命令与退出码>
Risk: low | medium | high — 理由
How to revert: <回滚方式>

## PR body
（用户要开 PR/MR 时给出；Why / What changed / Scope / Tradeoffs / Blast Radius / Verification，不超过 40 行）

## Scope
改动文件概要、验收依据对照（source / alignment）、验证证据、约定检查结果
```

跨多职责时优先给拆分顺序与各提交主题。未经用户明确授权不得执行任何 Git 写操作。
