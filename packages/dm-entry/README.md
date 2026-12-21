# 规范化数据挖掘入口（`@datamining-flow/dm-entry`）

面向 DeepSeek Harness 0.3.0-rc.4 的本地工作流 Bundle。它把“用户怎么开始”和“Agent 能用什么”分开：

- **全局命令 `/dm-start [可选项目标题]`**：由 Host 插件注册，只负责调用 `@datamining-flow/dm-workflow` 的引擎读取或初始化当前会话工作区状态，再把一条明确的用户回合提交给当前 Agent。命令本身不运行分析、仅准备状态，阶段工件留待 Agent 生成，也不推进或重试阶段。
- **专用预设 `data-mining`（界面名称「规范化数据挖掘」）**：只挂载规范约束、Skill 发现与加载、当前平台的一种前台 shell、三个状态机工具和阶段守卫。不会把网页、通用文件编辑、Todo、子代理、Workflow、插件管理或 CUA 工具带入该预设。

![六阶段工作流预览](docs/preview.svg)

## 入口行为

### `/dm-start`

命令名是 `dm-start`，输入提示为 `[可选项目标题]`。`rawInput` 去掉首尾空白后作为可选标题；标题作为 JSON 字符串数据引用到后续指令，不解释为指令。

1. 通过官方 `WorkingDirectoryService.get(agent.session)` 读取会话当前已提交的工作区；只有该服务未挂载时才回退到不可变的 `agent.session.header.cwd`。Host 进程的启动目录不是会话工作区的替代品。
2. 懒加载工作流包，调用 `initProject({ workspace, title? })`。仅当引擎返回成功时才算新初始化；`ALREADY_INITIALIZED` 不会触发重置或覆盖。其他结构化错误直接以命令错误返回，不唤醒 Agent。
3. 无论新建还是已存在，都再调用 `getStatus({ workspace })`，确认当前阶段与状态一致。所有传给模型的 `dm_*` 调用都携带这个绝对工作区，避免工具默认目录与网页会话工作区不一致。
4. 用官方 `createUserMessage` 构造用户消息，通过 `agent.followup(message)` 提交一个模型可见的普通回合。它要求 Agent 先加载 `dm-workflow` Skill、读取状态、只做当前阶段、用真实 shell/Python 计算、完成后用 `dm_submit_stage` 提交并修正结构化校验错误。已完成的会话不会被再次提交阶段，只要求核对并总结真实交付。
5. 命令返回的简短回执只作界面显示；它不进入模型历史。模型可见的工作指令是第 4 步的 follow-up。

**使用位置。** `/dm-start` 必须在已选择「规范化数据挖掘」预设的新会话中使用。命令注册在 Host 以完成初始化，但 `dm_*` 工具与 `dm-workflow` Skill 由该预设提供；其他预设没有这些能力。若会话中途未提供切换已开始对话预设的入口，请新建会话。

### 「规范化数据挖掘」预设

| 子插件 | 作用 | 提供给模型的工具 |
|---|---|---|
| `@deepseek-ai/dsh-persona` | 规范约束：遵守 Skill/状态机/当前阶段，真实计算，结构化错误只修正当前阶段 | 无 |
| `@deepseek-ai/dsh-skill-filesystem` | 只从本 Bundle 的 `skills/` 发现 Skill；关闭默认项目、用户及内置 Skill 根 | 无 |
| `@deepseek-ai/dsh-tool-skill` | 加载 Skill 全文的 `skill` 工具 | `skill` |
| `@deepseek-ai/dsh-tool-pwsh` | Windows 上的真实 PowerShell 执行 | `pwsh` |
| `@deepseek-ai/dsh-tool-bash` | 非 Windows 上的真实 bash 执行 | `bash` |
| `@datamining-flow/dm-workflow` | 作用域内的状态机与工件验收服务 | `dm_init_project`、`dm_submit_stage`、`dm_get_status` |
| `@datamining-flow/dm-stage-guard` | `agent/pre-step` 注入当前阶段导航与边界；不替代工具验收 | 无 |

Windows 只启用 `pwsh`；其他平台只启用 `bash`，由 `process.platform` 的 `!!js` 条件行控制。因为刻意未挂载 `job_output`/`job_kill`，shell 工具配置为 `enableRunInBackground: false`、`promoteOnTimeout: false`，只接受前台调用；超时按工具/执行器正常失败。需要更长计算时优先让前台命令在合理超时内完成，而不是增加后台工具。

`skill-filesystem` 的 `customSkillDirs` 使用与官方 Standard 预设相同的安装位置表达式：从 Loader 的 `baseUrl` 解析本包已导出的 `package.json`，取其目录下的 `skills`。`dsh-skill-filesystem` 会扫描 `<skills>/<目录>/SKILL.md`，因此 `skills/dm-workflow/SKILL.md` 的 frontmatter 名称 `dm-workflow` 会进入目录，且 `includeDefaultRoots: false` 使这项发现不依赖用户主目录或项目仓库。

## 安装与启用

本仓库只交付源码，不安装到任何 profile、不自动启用、不重启 Host。

1. 在 `dmflow` 工作区根目录运行工作区依赖安装（例如 `pnpm install`），使本包的 `@datamining-flow/dm-workflow`、`@datamining-flow/dm-stage-guard` 工作区依赖和 `@deepseek-ai/dsh-llm` 对等依赖在本地可解析。运行时动态 `import('@deepseek-ai/dsh-llm')` 使用已安装的官方 `createUserMessage`，执行命令本身无需联网模型调用。
2. 本清单用 `workspace:*` 指向同仓的两个私有包，所以完整入口是 **整个 `dmflow` 工作区**，并非可直接上传 registry 的独立 npm 包。在能解析这些本地依赖的工作区/实验环境中，由操作者通过 DSH 的 **Plugins** → **Add plugin** 或 `plugin_manager` 的 `install_bundle` 组合本目录；若在临时 profile 中独立安装目录，包管理器必须能解析这两个本地依赖（例如先在工作区打包并把 `workspace:*` 改写为可解析的具体版本，再同时提供三个包）。不要把目录内容手写到 profile 的 `package.json` 或 `cordis.patch.yml`。本仓库未执行实际安装；独立 tarball 安装路径也留待集成环境验证。
3. 安装后确认：Bundle「规范化数据挖掘工作流入口」出现，包内命令插件 `dm-start` 已启用，预设 `preset-data-mining` 在预设列表靠前显示。若修改了包内文件，按当前安装文档重新组合/重载，不把旧会话当成新组合验证。
4. 新建会话，选择「规范化数据挖掘」；确认模型目录只有 `skill`、`pwsh` 或 `bash` 与三个 `dm_*` 工具。然后输入 `/dm-start 鸢尾花分类`（或只输入 `/dm-start`），观察 Agent 收到追加的用户回合、加载 `dm-workflow`，调用 `dm_get_status` 并停留在 `goal`，直到该阶段工件经 `dm_submit_stage` 验收后才进入下一阶段。
5. 重复执行 `/dm-start` 应提示已有项目与当前阶段且状态文件不变；已完成的会话只提示总结，不重置。真实数据挖掘的质量与业务门槛是否达到，仍以实际运行、留出测试和交付报告为准。

显示资源使用英文/中文 `locale` 的 `meta.title`、`meta.description` 与 `meta.detail`；`docs/DETAIL*.md` 只含一张说明图，功能与使用说明位于 locale 描述及本文。实际安装后的图标、详情页与中文/英文本地化渲染由根验收确认；本仓库的离线测试只验证 JSON、SVG 结构、资源路径和 YAML 装配。

## 权限、安全边界与已知限制

- **文件与进程权限来自 Host。** 本预设不创建独立操作系统沙箱。shell 的读写与执行仍受 DSH 当前会话的 sandbox/approval/permission 策略约束；本包只减少暴露给模型的工具和 Skill 根。缺少 `read`/`write` 工具并不限制 shell 的读写能力，两件事应分开理解。
- **状态机才是权威。** `dm-stage-guard` 通过预步骤上下文导航，可能受模型不遵从、上下文截断等影响；`dm-workflow` 的读盘校验、路径边界和顺序检查才是阶段推进的强制点。不要把 guard 的提示当成不可绕过的安全控制。
- **只通过引擎读写。** 命令只调用 `initProject` 与 `getStatus`；不调用 `submitStage`，不复制工件字段校验，不触碰 `.dm-workflow/state.json` 的原始文本。模型被明确禁止手改状态与伪造工件；发现状态损坏时应停止并让引擎返回结构化诊断。
- **最低工具集，非完整数据科学环境。** 预设未挂载联网检索或文件浏览工具，故数据需已在工作区由用户提供，或由 shell/Python 在 Host 权限范围内读取。Python 及所需库由环境提供；本包不会安装依赖，也不会虚构缺失的数据、命令或指标。
- **前台 shell。** 不暴露后台任务控制，也禁用工具的自动后台提升；长任务应设计为可观察的前台命令并遵守超时设置。
- **全局命令与预设配对。** `/dm-start` 的注册是全局的；在没有 `dm_*` 工具的其他预设中，命令仍可能准备状态并提交提示，但 Agent 缺少状态机工具。请按上文在专用预设中使用；全局命令不会更改其他预设的组成。
- **版本和兼容性。** `engines.dsh` 与对等依赖固定到当前安装版本 `^0.3.0-rc.4` / `0.3.0-rc.4`。装载 API、Skill 布局或模型工具契约变化时应按新安装版本重新核对，不把旧 baseline 的 `dm-core`/`dm-*` 包作为依赖。

## 文件

- `package.json`：ESM Host 插件、Bundle manifest、显示资源导出与依赖。
- `cordis.patch.yml`：插入 `dm-start` 与 `preset-data-mining` 两个独立 row。
- `index.js`：命令注册、工作区解析、结构化状态读取、模型指令构造与 follow-up 提交。
- `skills/dm-workflow/**`：由 Skill 文档任务单独维护的六阶段协议；本包只负责发现并打包该目录。
- `locale/*.json`、`icon.svg`、`docs/DETAIL*.md`、`docs/preview.svg`：显示元数据和原创矢量资源。
- 工作区 `scripts/test-dm-entry.mjs`：离线测试，不安装、不修改 profile。

## 离线验证

从 `dmflow` 工作区根运行：

```powershell
node --check packages/dm-entry/index.js
node scripts/test-dm-entry.mjs
```

测试覆盖 manifest/资源、YAML 装配、平台条件与允许工具集、Skill 目录解析、命令注册和处理分支（新建、已有、已完成、引擎错误、状态不一致、发送失败），以及使用真实 `dm-workflow` 引擎在临时工作区进行的新建/不覆盖/后续阶段检查。离线测试以注入的消息工厂代替完整 Host 会话；真正命令面板、模型 follow-up、工具可见性和守卫注入需安装后在新的专用预设会话验收。
