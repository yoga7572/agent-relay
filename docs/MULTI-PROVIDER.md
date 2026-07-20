# Multi-Provider（Claude / Cursor）架构说明

Fork 目标：在 Codex Relay 的既有会话协议上，把 Claude Code 与 Cursor CLI 接成同一部手机 App 里的可切换 provider。

## 设计

- **前缀线程 id**：provider 线程 id 形如 `claude:<uuid>` / `cursor:<uuid>`；无前缀 = codex。服务端所有路由（list / detail / runs/stream / interrupt / archive / approvals）按前缀分流，**手机端协议零改动**——SSE 事件、消息 kind、审批端点与 codex 完全一致。
- **适配器**：`packages/codex-relay/src/agent-providers/`
  - `types.ts` — `AgentProvider` 接口（listThreads / readThreadHistory / watchThread / runTurn / interrupt）+ 前缀 id 工具。
  - `claude.ts` — `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio [--resume]`；工具审批经 `control_request` ↔ 共享 `/v1/approvals` 端点。
  - `cursor-acp.ts` / `cursor.ts` — 手机可控 turn 默认走官方 `cursor-agent acp`（JSON-RPC），支持流式正文/Thinking、tool/plan、permission、AskQuestion、plan approval、todos、subagent task、generated image 与 cancel。打开 Cursor IDE 会话时仍对选中 JSONL 做 250ms 增量 tail，仅作被动镜像。`CURSOR_AGENT_MODE=legacy` 只保留旧 session 兼容，并对 fabricated AskQuestion skip fail-closed。
  - `session-files.ts` — 扫 `~/.claude/projects` 与 `~/.cursor/projects` 的 JSONL 会话仓（跨项目去重、剥离 `<timestamp>`/`<user_query>` 等系统包装、合并 Cursor 重试产生的连续重复用户消息）。
- **新会话**：`POST /v1/threads {provider: "claude"}` 先建 `claude:pending-<uuid>` 占位；首条 turn 里 CLI 吐出原生 session id 后服务端原位换 id（复用 codex 本地线程同款 id 交换机制）。
- **schema**：`ThreadSummary.provider?` / `CreateThreadRequest.provider?`（不传 = codex，向后兼容）。
- **模型目录**：`GET /v1/models` 返回带 `provider` 的统一目录。Codex 仍以 app-server `model/list` 为权威；Claude 暴露 CLI 官方 alias（fable/opus/sonnet/haiku）；Cursor 暴露当前产品用的 GPT-5.6 Sol / Composer / Claude Fable 选项。手机按当前 thread provider 过滤，非 Codex 只显示模型选择，不显示 Codex runtime/Power 控件。
- **Skills**：统一扫描 workspace/personal 的 `.agents/skills`、`.codex/skills`、`.claude/skills`、`.cursor/skills`。Codex 继续传结构化 skill input；Claude/Cursor turn 会收到显式 SKILL.md 路径指令并先读取选中的技能。

## 移动端

- New Chat sheet 增加 Codex / Claude / Cursor 选择 pill。
- 抽屉线程行对非 codex 线程显示着色 provider 标签。
- 非 codex 线程的 composer 隐藏模型/推理档/runtime 控件，换成 `ProviderBadge`。
- 打开任意 idle Cursor 线程时自动挂接被动镜像 SSE；镜像连接不把线程伪装成 running，也不触发 Codex 的 turn-terminal/queue 生命周期。切线程、App 退后台或从手机发起新 turn 时自动释放。
- Claude Code 线程同样自动挂接 transcript 增量镜像，并把 thinking/text/Bash/Read/Edit/Task/TodoWrite 映射到手机已有的结构化消息卡。

## 已验证（2026-07-20）

- 276 tests 通过、4 skipped（280 total）；typecheck / oxlint 干净。
- 真机数据 smoke：本地起 server 后 `/v1/threads` 列出 51 条真实历史（30 claude + 21 cursor），detail 正常回放中文转录。
- live turn 链路：SSE created→delta→completed 全链在 fake provider 集成测试覆盖；Cursor ACP 有独立协议 fixture 覆盖 initialize/auth/new/prompt/permission/question/plan/todos/task/image/cancel。真实 CLI turn 仍因两个 CLI 未登录（`cursor-agent` Not logged in、`claude` OAuth expired）走到干净错误。
- Cursor IDE mirror：fixture 实测文件增量 append → 250ms tail → `thread.message.created` SSE；系统标签清洗、重试去重与取消 watcher 均有回归测试。
- Cursor 可见内容：真实 transcript smoke 已确认 `Explored SKILL.md`、`Ran Check resume skill provenance and git state`、`Audit upgrade diff` 分别映射为 toolActivity / commandExecution / subagentAction，而不是把 tool JSON 或系统包装直接展示给用户。
- **服务端 E2E（真实数据形态，2026-07-20 晚）**：复制真实 Cursor IDE transcript 与 Claude 会话到临时 projects 布局，走真 `createApp` HTTP 层 15/15 断言通过——列表合并、标题/消息系统标签清洗、被动镜像 SSE 在文件 append 后 ≤500ms 送达（Cursor 与 Claude 双向验证）。
- **Codex 走 自定义网关**：网关 `/v1/responses` 直探 200 + 流式响应正常；`CODEX_RELAY_LIVE_APP_SERVER_TEST=1` 真 app-server turn 测试通过（prompt→SSE→mobile reducer 全链 `relay-live-ok` 回显），即 relay→app-server→自定义网关整链可用，仅剩真机屏幕点验。
- **共享 socket 模式**：两个独立 app-server client attach 同一 unix socket、共享线程并互收 `thread/started` 通知的 live 测试通过；陈旧 socket 文件（crash 残留）曾导致 ECONNREFUSED + 手动删文件，现已在 relay 内自愈（见下）并带回归测试，毒化 socket 连跑 3 次 live 全绿。

## Cursor Hooks 观察者（2026-07-20 落地）

研究结论「Hooks 观察 + ACP 控制」中的 Hooks 半边已落地：

- **转发链**：`~/.cursor/hooks.json`（已备份原文件，保留 Clawd 条目）注册 `scripts/cursor-hook-forward.sh`，监听 sessionStart / sessionEnd / beforeSubmitPrompt / postToolUse / postToolUseFailure / afterAgentResponse / afterAgentThought / stop。脚本先回 `{}` 再后台 curl，relay 挂了也绝不阻塞 IDE agent loop。
- **ingest 端点**：`POST /v1/hooks/:provider`，豁免配对鉴权但要求 `x-codex-relay-hook-secret` 与本地 `hook-secret` 文件（0600，随 relay 首启生成）一致；坏 secret 401，未配置 404。
- **provider 侧**：`CursorProvider.notifyHookEvent` 维护 per-conversation 活跃状态（30min TTL 防 stop 丢失导致卡 running）、缓存 IDE 上报的 transcript 路径（覆盖 projectsDir 扫不到的会话）、并 poke 活跃镜像立即拉增量（不再等 250ms 轮询）。
- **手机侧**：线程列表/详情把 hook 活跃 overlay 成 `running`（不污染 app-run 生命周期记账）；正在 IDE 里跑的会话打开即挂被动镜像，仅当该线程自己的 app-run 流在挂时才跳过。
- **实测**：本机 relay debug 日志已见真实 IDE 会话的 postToolUse / afterAgentThought 事件流入；`listThreads` 对真实数据正确标出当前正在跑的会话。

## 共享 socket 自愈（2026-07-20 修复）

- **症状**：共享 app-server crash / 被 kill 后留下 `~/.codex/app-server-control/app-server-control.sock` 残骸文件，下次 attach 报 ECONNREFUSED，且新 spawn 的 server bind 失败退出，需要人工删文件。
- **修复**（`app-server.ts`）：attach 失败（说明无人监听）后先 unlink 残留 socket 再 spawn；并且当两个 client 竞速 spawn 时，输掉的子进程退出不再误杀已 attach 成功的健康连接（仅在 socket 非 OPEN 时才当作故障重连）。
- 回归测试：`test/app-server.test.ts`（stale removal + relay-owned connect）；live 复现验证 3 连绿。

## BYOK 结论（2026-07-20 官方信源核实）

- **IDE**：支持 BYOK（Settings → Models → API Keys；官方支持 OpenAI / Anthropic / Google / Azure / Bedrock）。Cursor 额度耗尽不影响 BYOK——请求直连你的 provider 自付费。Tab 补全永远走 Cursor 自有模型。已知 bug：Azure/Gemini BYOK 会丢 model 字段（官方确认，无 workaround）。
- **cursor-agent CLI（手机发起 turn 的通道）**：**不支持 BYOK**。官方论坛员工明确答复（2026-01-17，6 月 GLM 帖再次确认）：CLI 只认 Cursor 账号订阅；额度尽只能开 usage-based 或等刷新。Cloud Agents 同样不支持。
- **对 relay 的影响**：IDE→手机镜像链（hooks + tail）不依赖 CLI 额度；IDE 切 BYOK 继续干活时手机照常实时看。只有手机主动发起的 Cursor turn 吃 CLI 账号额度。

## Gap（需用户动作 / 后续切片）

4. Claude thinking delta 暂不渲染为独立消息（v1 忽略）。
5. 运行中 provider 线程不支持中途 queue 输入（codex 独有能力）。
6. Cursor IDE → 手机现为实时只读镜像；手机 → 当前已打开的 Cursor Window 不能注入同一条运行中 turn（Cursor 尚无公开 IDE attach/steer API）。手机可控会话走独立 ACP `session/new|load`，UI 后续需明确区分 IDE Mirror 与 Mac Agent。

## 技术债清偿记录（2026-07-20/21 清债波）

- **Claude hooks 观察者**：与 Cursor 同管线（`hook-forward.sh claude`）；注册脚本 `scripts/install-claude-hooks.py` 由 owner 手动执行（settings.json 受守卫保护）。
- **死代码**：Cursor pre-ACP print 模式（`CURSOR_AGENT_MODE=legacy`）整体移除；CLI 不再打印指向上游 npm 包的 `npx codex-relay@latest` 提示。
- **协议防漂移**：`protocol/` vendor codex-cli 0.144.5 的 app-server JSON schema，`test/protocol-drift.test.ts` 机器强制"relay 发的每个方法必须存在于 schema"；CLI 升级后跑 `pnpm generate:protocol` 再跑测试即可发现 drift。
- **服务端拆分**：app.ts 从 9655 行降到 3646 行（-62%），按域拆出 workspace-ops / rollout-history / message-content / http-errors / web-preview / app-server-mapping / thread-store / sse / run-options / request-auth / app-server-runs 十一个模块，`createApp` 签名与行为零变更（280 tests 全程绿）。
- **移动端流生命周期收口**：ChatScreen 四个散落 ref（closeStreamRef / mirroredProviderThreadIdRef / runStreamThreadIdRef / streamGeneration 的清理组合）合并为单一 `activeStreamRef = {kind: run|mirror, threadId, close}`，挂接/守卫/清理点不再可能漂移。

### 2026-07-21 过夜与收尾

- **B1**：Cursor `afterAgentThought` 缓存已驱动中文 thinking 与 chat 拆分（`39d5a57`）。
- **B3/B4**：用户可见品牌已统一为 Agent Relay；401/加密失同步已有重新配对 toast（`9ee7c02`, `36e30b6`）。
- **B5**：fork 分支 CI 已启用 typecheck / lint / Vitest（`b9d6017`）。

## 进程持久化 / tmux

当前 relay **不是 tmux 架构**：服务端是 Node `--bg` 进程，Codex 走 app-server，Claude 走双向 stream-json，Cursor 走 ACP。tmux 不应替代这些结构化协议，否则审批、delta、tool event 会退化成终端字符抓取。后续若需要“relay 重启时当前 turn 也不丢”，tmux 只作为可选进程宿主，外层仍需 pipe/socket sidecar 把结构化事件接回 relay；Mac 登录自启和 crash restart 更适合由系统服务管理器承担。
