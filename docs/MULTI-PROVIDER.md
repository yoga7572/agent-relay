# Multi-Provider（Claude / Cursor）架构说明

Fork 目标：在 Codex Relay 的既有会话协议上，把 Claude Code 与 Cursor CLI 接成同一部手机 App 里的可切换 provider。

## 设计

- **前缀线程 id**：provider 线程 id 形如 `claude:<uuid>` / `cursor:<uuid>`；无前缀 = codex。服务端所有路由（list / detail / runs/stream / interrupt / archive / approvals）按前缀分流，**手机端协议零改动**——SSE 事件、消息 kind、审批端点与 codex 完全一致。
- **适配器**：`packages/codex-relay/src/agent-providers/`
  - `types.ts` — `AgentProvider` 接口（listThreads / readThreadHistory / runTurn / interrupt）+ 前缀 id 工具。
  - `claude.ts` — `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio [--resume]`；工具审批经 `control_request` ↔ 共享 `/v1/approvals` 端点。
  - `cursor.ts` — `cursor-agent -p --output-format stream-json [--resume]`；headless 下工具自动执行，无审批。
  - `session-files.ts` — 扫 `~/.claude/projects` 与 `~/.cursor/projects` 的 JSONL 会话仓（跨项目去重、标题清洗掉 `<timestamp>`/`<user_query>` 等系统标签）。
- **新会话**：`POST /v1/threads {provider: "claude"}` 先建 `claude:pending-<uuid>` 占位；首条 turn 里 CLI 吐出原生 session id 后服务端原位换 id（复用 codex 本地线程同款 id 交换机制）。
- **schema**：`ThreadSummary.provider?` / `CreateThreadRequest.provider?`（不传 = codex，向后兼容）。

## 移动端

- New Chat sheet 增加 Codex / Claude / Cursor 选择 pill。
- 抽屉线程行对非 codex 线程显示着色 provider 标签。
- 非 codex 线程的 composer 隐藏模型/推理档/runtime 控件，换成 `ProviderBadge`。

## 已验证（2026-07-20）

- 265 tests 通过（含 13 个新 provider 测试）；typecheck / oxlint 干净。
- 真机数据 smoke：本地起 server 后 `/v1/threads` 列出 51 条真实历史（30 claude + 21 cursor），detail 正常回放中文转录。
- live turn 链路：SSE created→delta→completed 全链在 fake provider 集成测试覆盖；真实 CLI turn 因两个 CLI 未登录（`cursor-agent` Not logged in、`claude` OAuth expired）走到了干净的 `thread.error`。

## Gap（需用户动作 / 后续切片）

1. `cursor-agent login` 与 claude 认证修复后重跑一条真实 turn。
2. Claude thinking delta 暂不渲染为独立消息（v1 忽略）。
3. Cursor headless 无审批门（CLI 限制，上游一致）。
4. 运行中 provider 线程不支持中途 queue 输入（codex 独有能力）。
