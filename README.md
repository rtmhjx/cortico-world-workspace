# Cortico 编码工作区 (`cortico-world-workspace`)

> **一句话定位**：给 Cortico / Coopanion（以及兼容 World API 6 的 DSH / Agent 宿主）提供**开箱即用的完整本机编码工作区**——默认完全放开宿主账户权限、内置版本校验原子批改、原生持久化异步后台作业（完工自动唤醒，不卡对话），并随包附带一份**专为中等与小参数模型打磨的按需编码实战 Skill**。

## 为什么优先选择 `cortico-world-workspace`

| 核心能力 | `cortico-world-workspace` | 常见轻量 Shell / 文件插件 |
| --- | --- | --- |
| **默认操作边界** | 默认 `danger-full-access` 完全放开宿主账户读写/执行/网络，零审批阻塞（也可选 `workspace-write` 沙箱） | 常受限于单目录或频繁弹窗审批 |
| **防写脏原子编辑** | `workspace_read` 返回文件 `version`，`workspace_edit` 支持单次多处原子批改，冲突/重叠直接拒写 | 易覆盖并发改动或因 shell 转义损坏文件 |
| **持久化异步长任务** | 耗时命令自动转后台作业（SQLite 锁 + 落盘回执），完工经 `workspace.job` 唤醒原会话，重启不重跑 | 同步阻塞超时，或需模型反复轮询空耗 token |
| **内置中小模型 Skill** | 随包提供极简明确的 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md)，零常驻 token 占用、按需读取即大幅降低出错率 | 仅给工具 Schema，小模型易踩引号/轮询/覆盖坑 |
| **跨平台一致体验** | 单一 npm 包同时覆盖 Linux（Bash/sh）与 Windows（PowerShell 7 / Windows PowerShell） | 往往仅限单平台或需要手配环境 |

---

## 权限边界声明（请务必阅读）

- **默认完全放开**：本扩展启用后默认运行在 `danger-full-access` 模式，Bot 可以直接读取、创建、修改**宿主操作系统账户有权访问的任意路径文件**，启动本机进程并使用该账户的网络，**无 World 层审批弹窗**。
- **适用前提**：面向希望让 Bot 像真实开发者一样独立完成编码、排障、构建与运维的受信任个人环境。操作系统账户、容器、防火墙与设备本身的权限限制仍然有效。
- **可选收敛**：若你需要限制在单个目录内操作，可在部署配置中显式切换为 `"mode": "workspace-write"` 并配置 `root` 与 `permissions`。

---

## 内置卖点：面向中小参数模型的实战编码 Skill

普通中等或小参数模型接入本机工具后，最常栽在四个坑里：**不读就改导致写脏、在 shell 里硬拼多层引号炸裂、对长命令写死循环轮询烧光上下文、启动后台程序就误判已完成**。

本包内置一份脱敏、精炼、直给动作规则的 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md)：
- **零常驻前缀开销**：不强塞进系统提示词，`workspace_read` 描述中已附带路径，模型需要编码工作流时按需读取即可。
- **规则短硬明确**：全篇按「读改防脏 → 避开引号 → 后台不轮询 → 改完必验」四段组织，无废话无防御八股，小参数模型也能一眼照做。

---

## 快速安装与启用（Coopanion / Cortico 协议）

- **环境要求**：Cortico World API 6（兼容 Coopanion 与标准 Cortico 宿主），Node.js `>= 24`，支持 `linux` 与 `win32`。
- **扩展市场安装**：在 Coopanion / Cortico WebUI 的「扩展 → 扩展市场」搜索 `cortico-world-workspace`（或「编码工作区」）一键安装并启用。
- **命令行安装**：

```sh
pnpm add cortico-world-workspace
```

> **pnpm 11 提示**：在自行管理的 pnpm 11 工作区中，若提示 `ERR_PNPM_IGNORED_BUILDS` 并列出 `koffi`，可在 `pnpm-workspace.yaml` 设置 `allowBuilds.koffi: false` 后重新 `pnpm install`（使用预构建依赖）。Cortico 自带扩展安装器会自动处理。

- **部署配置示例**（`config.json`）：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true
    }
  }
}
```

可选字段：
- `root`：默认起始目录（绝对路径，留空为 Bot 部署目录；全权限下决定相对路径起点）。
- `jobsDir`：后台作业持久化目录（绝对路径，留空为 `<dataDir>/workspace-jobs`）。
- `maxWaitMs`：单次同步等待上限（毫秒，默认 `600000`）。
- `search`：设为 `true` 可额外开启 `workspace_search` 字面搜索工具。
- `mode`：默认 `"danger-full-access"`；如需受限沙箱可设为 `"workspace-write"`。

---

## 工具与事件一览

| 工具 / 事件 | 说明 |
| --- | --- |
| `workspace_read` | 分段读取 UTF-8 文件并返回 `version`；续读传 `nextOffset` + `version` |
| `workspace_create` | 创建新 UTF-8 文件；目标已存在时拒绝覆盖 |
| `workspace_edit` | 按 `version` 执行单处替换或 `edits` 多处原子批改，冲突/重叠自动回滚 |
| `workspace_run` | 执行宿主脚本（Linux Bash / Windows PowerShell）或 `command` + `args` 数组；超时自动转后台并返回 job ID |
| `workspace_job` | `list` / `read`（支持 `sinceOutputBytes` 增量观察）/ `cancel` 后台作业 |
| `workspace_search` | （可选，开启 `search: true`）在目录内按字面量分页检索 UTF-8 文件 |
| `workspace.job` 事件 | 后台作业结束后主动 `flush` 唤醒原会话，投递失败自动重试；崩溃重启未确认任务标为 `unknown-after-restart` 防重复执行 |

---

## 远端客户端说明

当通过手机端（iOS / Android）或其他远端聊天入口与 Bot 对话时，所有文件操作与命令都在**运行本 World 的宿主电脑**上执行；建议操作重要文件时始终使用绝对路径。

---

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 开源，详见 [LICENSE](LICENSE)。
