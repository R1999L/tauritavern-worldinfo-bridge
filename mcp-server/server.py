"""MCP Server & WebSocket Bridge for live-editing TauriTavern World Info."""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from contextlib import asynccontextmanager
from typing import Any
from urllib.parse import parse_qs, urlparse

from mcp.server.mcpserver import MCPServer
import websockets
from websockets.asyncio.server import Server, ServerConnection


DEFAULT_HOST = os.environ.get("WI_BRIDGE_HOST", "127.0.0.1")
DEFAULT_PORT = int(os.environ.get("WI_BRIDGE_PORT", "18765"))
DEFAULT_TOKEN = os.environ.get("WI_BRIDGE_TOKEN", "")


class TavernBridge:
    """Manages the WebSocket connection to the TauriTavern frontend extension."""

    def __init__(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, token: str = DEFAULT_TOKEN) -> None:
        self.host = host
        self.port = port
        self.token = token
        self._ws: ServerConnection | None = None
        self._server: Server | None = None
        self._host_kind: str | None = None
        self._pending: dict[str, asyncio.Future[Any]] = {}

    @property
    def is_connected(self) -> bool:
        return self._ws is not None and self._ws.state.name == "OPEN"

    async def start(self) -> None:
        self._server = await websockets.serve(self._handle_client, self.host, self.port)

    async def stop(self) -> None:
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("Bridge server shutting down."))
        self._pending.clear()
        if self._ws is not None:
            await self._ws.close()
            self._ws = None
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    async def _handle_client(self, ws: ServerConnection) -> None:
        if self.token:
            parsed = urlparse(ws.request.path if ws.request else "")
            qs = parse_qs(parsed.query)
            client_token = (qs.get("token") or [""])[0]
            if client_token != self.token:
                await ws.close(code=4001, reason="Unauthorized token")
                return

        if self._ws is not None and self._ws is not ws:
            try:
                await self._ws.close(code=4000, reason="Replaced by newer connection")
            except Exception:
                pass

        self._ws = ws
        try:
            async for raw in ws:
                self._dispatch_message(raw)
        finally:
            if self._ws is ws:
                self._ws = None
                self._host_kind = None
            for req_id, fut in list(self._pending.items()):
                if not fut.done():
                    fut.set_exception(RuntimeError("TauriTavern disconnected during request."))
                self._pending.pop(req_id, None)

    def _dispatch_message(self, raw: str | bytes) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return

        if isinstance(msg, dict) and msg.get("type") == "hello":
            self._host_kind = msg.get("host") or "Unknown"
            return

        req_id = msg.get("id") if isinstance(msg, dict) else None
        if req_id is None:
            return

        fut = self._pending.pop(str(req_id), None)
        if fut is None or fut.done():
            return

        if "error" in msg and msg["error"] is not None:
            err = msg["error"]
            message = err.get("message", str(err)) if isinstance(err, dict) else str(err)
            fut.set_exception(RuntimeError(message))
        else:
            fut.set_result(msg.get("result"))

    async def call(self, method: str, params: dict[str, Any] | None = None, timeout: float = 15.0) -> Any:
        if not self.is_connected or self._ws is None:
            raise RuntimeError(
                f"TauriTavern is not connected on ws://{self.host}:{self.port}. "
                "Ensure TauriTavern is open and the 'WorldInfo Bridge (MCP)' extension is enabled."
            )

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[req_id] = fut

        payload = json.dumps({"id": req_id, "method": method, "params": params or {}}, ensure_ascii=False)
        try:
            await self._ws.send(payload)
            return await asyncio.wait_for(fut, timeout=timeout)
        except Exception:
            self._pending.pop(req_id, None)
            raise


bridge = TavernBridge()


@asynccontextmanager
async def app_lifespan(_server: MCPServer):
    await bridge.start()
    try:
        yield
    finally:
        await bridge.stop()


WORLDINFO_INSTRUCTIONS = """\
Best practices for reading and writing TauriTavern World Info entries via this MCP:
1. Read before write: Call `list_worldbooks` and `search_entries` (or `get_worldbook`) first to inspect existing entries, naming conventions, and foreshadowed characters before creating new entries.
2. Preserve uid on updates: Omit `uid` only when creating a brand-new entry. When updating an existing entry, pass its original `uid` and only set the fields you intend to change.
3. Prevent false triggers in `keys`: Never put high-frequency generic words (e.g. "学校", "老师", "他", "家里") into `keys`. Prefer exact full names (with and without spaces), distinct nicknames, or specific organizations/locations.
4. Trigger strategy (`constant` vs selective): Set `constant=false` for normal characters, locations, and events so they only activate on keywords. Reserve `constant=true` strictly for core protagonists or global rules.
5. Consistent third-person prose: Write `content` in clear third-person Markdown covering appearance, personality, background, and relationship hooks without contradicting existing worldbook facts. If paired with a character-design skill, keep the character bible as the single source of truth.
6. Destructive ops: Confirm with the user before calling `delete_entry` or bulk-overwriting existing entries.
"""

mcp = MCPServer(
    "tauritavern-worldinfo-bridge",
    instructions=WORLDINFO_INSTRUCTIONS,
    lifespan=app_lifespan,
)


@mcp.tool()
async def bridge_status() -> dict[str, Any]:
    """Check whether TauriTavern is currently connected to the local WebSocket bridge."""
    return {
        "connected": bridge.is_connected,
        "host_kind": bridge._host_kind,
        "listen_url": f"ws://{bridge.host}:{bridge.port}",
    }


@mcp.tool()
async def list_worldbooks() -> dict[str, Any]:
    """List all worldbooks in TauriTavern along with global, character, and chat bindings."""
    return await bridge.call("list_worldbooks")


@mcp.tool()
async def get_worldbook(name: str, include_disabled: bool = True) -> dict[str, Any]:
    """Load the full JSON data and entries of a specific worldbook."""
    return await bridge.call("get_worldbook", {"name": name, "include_disabled": include_disabled})


@mcp.tool()
async def search_entries(name: str, query: str = "", enabled_only: bool = False) -> dict[str, Any]:
    """Search entries inside a worldbook by keyword, comment/title, or content."""
    return await bridge.call(
        "search_entries",
        {"name": name, "query": query, "enabled_only": enabled_only},
    )


@mcp.tool()
async def upsert_entry(
    name: str,
    uid: int | None = None,
    keys: list[str] | None = None,
    secondary_keys: list[str] | None = None,
    comment: str | None = None,
    content: str | None = None,
    constant: bool | None = None,
    disable: bool | None = None,
    order: int | None = None,
    position: int | None = None,
    depth: int | None = None,
    extra_fields: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Create or update a worldbook entry in TauriTavern and save it immediately.

    Omit uid (or pass a non-existent uid) to create a new entry.
    Only non-None fields are applied when updating an existing entry.
    """
    patch: dict[str, Any] = {}
    field_map = {
        "key": keys,
        "keysecondary": secondary_keys,
        "comment": comment,
        "content": content,
        "constant": constant,
        "disable": disable,
        "order": order,
        "position": position,
        "depth": depth,
    }
    for k, v in field_map.items():
        if v is not None:
            patch[k] = v
    if extra_fields:
        patch.update(extra_fields)

    return await bridge.call("upsert_entry", {"name": name, "uid": uid, "patch": patch})


@mcp.tool()
async def delete_entry(name: str, uid: int) -> dict[str, Any]:
    """Delete an entry by uid from the specified worldbook and save immediately."""
    return await bridge.call("delete_entry", {"name": name, "uid": uid})


@mcp.tool()
async def get_last_activations() -> dict[str, Any]:
    """Get the worldbook entries activated during the most recent generation in TauriTavern."""
    return await bridge.call("get_last_activations")


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
