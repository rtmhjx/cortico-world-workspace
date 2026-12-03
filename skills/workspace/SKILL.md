---
name: workspace
description: 用最小试错成本完成本机文件读写、原子批改、命令执行与后台长任务回收。适合中等/小参数模型在编码、排障或重启恢复前按需读取。
---

# 编码工作区实战手册（精简版）

## 1. 读文件与改文件（防写脏、防转义炸裂）
- **先读再改**：先调 `workspace_read` 拿到正文和 `version`，再调 `workspace_edit`。不要靠 shell 拼接去改代码文件。
- **分页续读**：大文件被截断时，把上次返回的 `nextOffset` 传给 `offset`，并带上同一个 `version`。只要 `offset > 0` 就必须传 `version`。
- **一次原子批改**：同一文件改多处时，用 `workspace_edit` 的 `edits` 数组一次提交。每条 `oldString` 必须在该版本里唯一匹配且互不重叠；只要有一处失败，整次写入都不会生效。
- **版本冲突就重读**：报 `REVISION_CONFLICT` 时，从 `offset: 0` 重新 `workspace_read` 拿新 `version`，不要猜旧内容。
- **新建文件不覆盖**：写新文件用 `workspace_create`；目标已存在时会报错，防止误覆写。

## 2. 跑命令（避开引号与跨平台坑）
- **有复杂参数别硬拼 shell**：遇到嵌套引号、空格、中文路径、正则或多行代码时，用 `command` + `args` 数组直传，或者先用 `workspace_create` 写成脚本文件再执行。
- **管道和脚本用 `script`**：Linux 默认走 Bash，Windows 默认优先 PowerShell 7（回退 Windows PowerShell）。不确定目标机器文件位置时，一律用绝对路径。
- **改关键配置先留备份**：动生产配置或重要代码前先复制一份带日期的备份，改完再验语法或跑单测。

## 3. 后台长任务（绝不空轮询）
- **长命令直接转后台**：安装、编译、下载、大测试等耗时操作，直接传 `waitMs: 0`（并设足够大的 `timeoutMs`）。
- **拿到 job ID 就结束本轮**：回执里 `notifyOnCompletion: true` 时，记下 `id` 并结束本轮，等待 `workspace.job` 事件自动唤醒后再用 `workspace_job(action: "read", id)` 取结果。不要写循环反复轮询。
- **中途看进度用字节增量**：调 `workspace_job(action: "read")` 时传回上次的 `outputBytes` 作为 `sinceOutputBytes`，可直接看到新增输出字节数。
- **重启后见 `unknown-after-restart`**：先检查目标文件、进程或日志，确认是否已经执行成功，再决定要不要重跑，避免重复副作用。

## 4. 完成验收（不靠猜）
- **改完必验**：至少做一项实证——回读改动片段、检查命令退出码 `0`、跑语法检查或目标测试。
- **启动成功 ≠ 任务完成**：后台命令或外部程序返回已启动，只证明开始跑了，必须看最终产物和日志确认结果。

