# 在 Windows 上同步开发技能

ZCode 的用户级 `dev-workflow@zcode-plugin` 是运行时来源。维护者在 `plugins/dev-workflow/skills` 中修改源文件，按原有流程发布并在 ZCode 更新插件。同步工具不会发布、拉取仓库、安装插件或提升权限。

## 同步范围

- 从当前用户的 ZCode 插件安装记录选择启用的版本，并核对实际安装路径、插件清单和内容。不会把旧缓存中版本号最大的目录当作来源。
- 把完整技能目录同步到当前用户的 `.nexon/skills` 和 `.codex/skills`。保留其他技能和系统目录。不会写入全局 `.agents/skills`，也不会复制插件命令、钩子、账号配置或代理。
- 项目任务记录位于项目根目录的 `.devflow/`，持久计划位于 `docs/plans/`。技能引用的资源以各自的 `SKILL.md` 所在目录为基准。这些规则不依赖任何特定的会话命令。

## 运行与检查

需要 Windows、Python 3.12 及以上，并且两个客户端的用户技能目录都已存在。首次运行只接管内容一致或不存在的目标。安装本机副本时，先用一次性模式建立基线，再启用登录启动。

```powershell
python -I -B scripts/sync_dev_skills.py
Get-Content -LiteralPath "$env:LOCALAPPDATA\ZCodeDevWorkflow\last-run.json"
```

后台模式使用当前用户启动文件夹的 `ZCode-DevWorkflow-Skills.lnk`，通过 `pythonw.exe -I -B` 运行本地副本并传入 `--watch`，启动后立即检查，之后每 60 秒复查。工具本身需要更新时，先停止后台进程，再替换本地脚本，重新启动快捷方式。普通技能更新无需修改脚本。

`%LOCALAPPDATA%\ZCodeDevWorkflow` 中的 `last-run.json` 记录最近一次检查的 UTC 时间、进程号、版本、技能数和更改的目标目录数，失败时给出错误信息。`last-change.json` 记录最近一次写入。`state.json` 保存成功同步的版本和指纹。已打开的会话可能需要新开会话才能重新发现技能。

发现手改冲突、插件不完整、目标异常或已同步技能从来源消失时，停止本轮更新。先对照报错路径和 ZCode 来源，将要保留的本地修改另存一份，再把冲突目录移出技能目录。下一轮会补回缺失目录。来源删除或重命名技能时需核对新旧清单后再处理，不会自动删除旧技能。

## 暂停和关闭

在上述状态目录创建空文件 `stop`，当前后台实例会在下一轮退出。恢复时移走该文件，再打开快捷方式。长期停用还需把快捷方式移出当前用户启动文件夹。停止同步不删除客户端已有文件。

## 回归检查

```powershell
python -B scripts/test_sync_dev_skills.py
python -B scripts/test_skill_portability.py
python -B plugins/dev-workflow/tests/test-review-gate.py
python -B scripts/check-consistency.py
```
