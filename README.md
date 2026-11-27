# AGY Writer for NeuroBook

NeuroBook 插件（ID：`qwased123.agy-writer`）：通过本机 `agy acp --stdio` 协议，将本地已认证的 `agy`（Gemini 系列等模型）接入 NeuroBook 作品工作台，作为独立写作助手使用。

## 主要功能

- **作品绑定工作区**：自动绑定当前打开的作品根目录，支持流式输出、思考过程折叠、工具调用归组与内嵌 Diff 对比（支持单文件多处修改翻页查看）。
- **NeuroBook 合规工作区、设定与剧情 MCP 工具**：通过仅绑定 `127.0.0.1` 的回环 MCP 桥接（每次启动生成 32 字节随机 Bearer Token），向 `agy` 提供：
  - 8 个目录树/章节工具（`nb_list_tree`、`nb_create_chapter`、`nb_rename_item`、`nb_reorder_items`、`nb_update_display`、`nb_include_or_drop`、`nb_move_items`、`nb_word_count`），建章改名同步更新书架目录清单；
  - 6 个设定面板（World Engine）与剧情面板（Plot）工具（`nb_canon_schema`、`nb_canon_lookup`、`nb_canon_tree`、`nb_canon_read`、`nb_canon_write`、`nb_plot_query`），支持规范读写人物/设定条目、伏笔/知识点/知情/目标/态度及按章剧情变化（带版本校验与作者可撤销记录，无需直接操作 `.nbook/` 内部文件）。
- **写作规范自动注入**：自动读取 `user://AGENTS.md` 与 `project://AGENTS.md`（单文件上限 32 KiB），配合插件自定义系统提示词注入新会话。
- **多模态与快捷交互**：
  - 支持粘贴、拖拽、选择图片自动压缩发送（单张上限 700 KB）；
  - 支持 `@` 引用作品章节、`/` 快捷命令（`/new`、`/plan`、`/mode`、`/compact`、`/rename` 及 ACP 发现命令）、`:` 表情包补全与 NeuroBook 原生表情包面板复用；
  - 支持长粘贴自动折叠芯片、运行中消息排队（可取出重编辑并保留附件图片）、`Shift+Tab` 切换执行模式。
- **一键写入章节**：助手回复支持通过弹窗直接「新建章节 / 追加到章节 / 覆盖章节」。

## 前置要求

1. **NeuroBook** `>= 0.18.0`（命令行 `nbook`）
2. **本机已安装并完成登录认证的 `agy` CLI**（可在终端运行 `agy acp --stdio` 验证）
3. 从源码构建时需要 **Bun**（以及 **Node.js** 用于 `vue-tsc` 类型检查）

## 安装方法

### 方式一：使用预构建产物（推荐普通用户）

1. 从 Release 下载并解压 `dist/` 目录到运行 NeuroBook 的机器上；
2. 安装插件（二选一）：
   - 命令行：`nbook plugin install /path/to/dist`（如启动 NeuroBook 时指定了 `--state-root` 或 `NBOOK_STATE_ROOT`，安装时需保持一致）；
   - 界面：打开 NeuroBook「设置 → 插件 → 安装…」，填入 `dist` 所在完整路径；
3. 重启 NeuroBook 后生效，在作品工作台右侧栏或右下角状态栏打开 **AGY 助手**。

### 方式二：从源码构建

```bash
bun install
bun test
bun run typecheck
bun run build
nbook plugin install ./dist
```

## 更新方法

新版本发布（版本号递增）时，**无需卸载旧版**，直接重新安装新版 `dist` 目录即可自动触发升级，原有插件配置与各作品的会话记录会自动保留：

- **预构建包更新**：从 Release 或 GitHub Actions 下载新版 `dist` 压缩包并解压，重新执行 `nbook plugin install /path/to/dist`（或在 NeuroBook「设置 → 插件 → 安装…」中选择解压后的目录）。
- **源码构建更新**：
  ```bash
  git pull
  bun install
  bun run build
  nbook plugin install ./dist
  ```
- **生效方式**：安装升级后**完全重启 NeuroBook** 生效（旧版本目录会在重启切换后自动清理）。
- **开发调试覆写**：若本地改了代码但未提升正式版本号，请使用 `bun run dev` 生成带时间戳的开发版本号，再执行 `nbook plugin install ./dist` 并重启（同版本号会被 NeuroBook 拒绝）。

## 设置项说明

在 NeuroBook「设置 → AGY 写作助手」中可配置：

| 设置项 | 说明 |
| --- | --- |
| 默认模型 ID (`defaultModel`) | 留空使用 `agy` 默认模型，或填写 `agy` 支持的模型 ID |
| 默认执行模式 (`defaultMode`) | 新建会话的初始权限模式：`default` / `accept-edits` / `auto` / `plan` |
| 附加写作系统提示词 (`systemPrompt`) | 新建会话时通过 ACP `append` 追加的写作提示词 |
| `agy` 可执行路径 (`agyBinary`) | 本机 `agy` 命令名或绝对路径，默认为 `agy` |

## 安全须知（重要）

使用或部署本插件前，请务必了解以下安全边界：

1. **仅限本机单人可信环境使用**：本插件在 NeuroBook 服务端以当前系统用户身份拉起本机 `agy` 进程，直接复用宿主机上的 `agy` 登录凭据与本地文件/工具能力。**切勿在未配置强身份认证的情况下，将装有本插件的 NeuroBook 暴露到公网或不可信局域网**，否则访问者可能消耗你的账号额度或通过代理工具访问宿主机文件。
2. **谨慎打开他人分享的作品目录**：新建会话时会自动读取当前作品根目录下的 `AGENTS.md` 并注入系统提示词；若打开来源不明的作品工程，请先检查其中是否存在异常的 `AGENTS.md`，并避免在 `auto` 模式下直接运行。
3. **本插件不收集、不上传任何账号信息**：插件自身仅通过本机回环地址 `127.0.0.1` 与随机 Bearer Token 桥接 NeuroBook 工作区 MCP 工具，所有对话与鉴权均由本机 `agy` CLI 独立处理。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `plugin.ts` | 插件描述文件（供 `nbooke build` 生成清单） |
| `shared/contracts.ts` | 插件元数据、设置项、私有存储与远程服务契约 |
| `backend/` | `project` 端入口、ACP 客户端、会话管理器、提示词构建与回环 MCP 服务 |
| `web/` | 浏览器端入口、Store、零 `v-html` Markdown 解析器、原生表情桥接与 Vue 组件 |
| `locales/` | 中英文界面文案（`zh-CN.json`、`en-US.json`） |
| `tests/` | 单元测试（`bun test`） |

## 开源协议

本项目采用 [GNU Affero General Public License v3.0 (AGPL-3.0-only)](./LICENSE) 许可协议，与 NeuroBook 保持一致。
