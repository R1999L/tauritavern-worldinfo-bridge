# TauriTavern WorldInfo Bridge (MCP)

让外部 AI Agent（如 Antigravity、Claude Code、Cursor 等支持 MCP 的客户端）实时读取并修改 **TauriTavern** 中正在使用的世界书（World Info / Lorebook）。

修改直接通过 TauriTavern 前端上下文的 `saveWorldInfo` / `/api/worldinfo/edit` 路径写入，**前端内存、Rust 后端热路径缓存与磁盘 JSON 同步更新**，无需重启客户端或手动刷新页面。

---

## 目录结构

- `extension/`：TauriTavern 前端扩展（`manifest.json`、`index.js`、`style.css`）
- `mcp-server/`：本地 Python MCP Server + WebSocket Bridge（默认监听 `ws://127.0.0.1:18765`）

---

## 1. 安装 TauriTavern 前端扩展

将 `extension/` 文件夹复制（或创建目录符号链接）到 TauriTavern 的第三方扩展目录，命名为 `worldinfo-bridge`：

- **便携版（常见路径）**：`<TauriTavern目录>\data\extensions\third-party\worldinfo-bridge`（若为旧版或特定目录结构，也可能是 `data\default-user\extensions\worldinfo-bridge`）
- **Windows 安装版**：`%APPDATA%\com.tauritavern.client\data\default-user\extensions\worldinfo-bridge`

例如在 PowerShell 中使用目录链接（推荐，方便后续直接更新源码）：

```powershell
New-Item -ItemType Junction -Path "<你的data目录>\default-user\extensions\worldinfo-bridge" -Target "<项目本地路径>\extension"
```

重启或刷新 TauriTavern 后，在扩展面板中可以看到 **WorldInfo Bridge (MCP)**，支持配置 WebSocket 地址、可选 Token、自动重连以及查看最近操作日志。

---

## 2. 配置 MCP Server

确保 `mcp-server` 依赖已安装（已通过 `uv sync` 创建 `.venv`）：

```powershell
uv sync --project "<项目本地路径>\mcp-server"
```

在支持 MCP 的客户端（如 Antigravity / Cursor / Claude Desktop）的 `mcp_config.json` 中加入：

```json
{
  "mcpServers": {
    "tauritavern-worldinfo": {
      "command": "uv",
      "args": [
        "run",
        "--project",
        "<项目本地路径>\\mcp-server",
        "python",
        "<项目本地路径>\\mcp-server\\server.py"
      ],
      "env": {
        "WI_BRIDGE_PORT": "18765",
        "WI_BRIDGE_TOKEN": ""
      }
    }
  }
}
```

> 若设置了 `WI_BRIDGE_TOKEN`，请在 TauriTavern 扩展面板的 **Auth Token** 中填入相同的值。

---

## 3. 可用的 MCP 工具

| 工具名 | 用途 |
| :--- | :--- |
| `bridge_status` | 检查 TauriTavern 是否已连接 |
| `list_worldbooks` | 列出所有世界书及当前全局/角色/聊天绑定状态 |
| `get_worldbook` | 读取指定世界书的完整内容与条目 |
| `search_entries` | 按关键词、备注或正文检索条目 |
| `upsert_entry` | 新增条目或按 `uid` 局部更新条目并立即保存 |
| `delete_entry` | 按 `uid` 删除指定条目并立即保存 |
| `get_last_activations` | 获取上一轮对话中实际激活的世界书条目（需 TauriTavern 宿主支持） |

---

## 4. 世界书书写与操作规范

`mcp-server/server.py` 已内置 `instructions` 协议提示词，并在 [`mcp-server/WORLDINFO_GUIDE.md`](mcp-server/WORLDINFO_GUIDE.md) 中提供完整规范（包含先查后写、`keys` 防误触、触发策略与第三人称正文规范）。
