import asyncio
import json
import pytest
import websockets

from server import TavernBridge


@pytest.mark.asyncio
async def test_bridge_rpc_roundtrip():
    bridge = TavernBridge(host="127.0.0.1", port=0)
    await bridge.start()
    try:
        sock = next(iter(bridge._server.sockets))
        port = sock.getsockname()[1]

        async def mock_extension():
            async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
                await ws.send(json.dumps({"type": "hello", "host": "TauriTavern"}))
                raw = await ws.recv()
                req = json.loads(raw)
                assert req["method"] == "upsert_entry"
                assert req["params"]["name"] == "TestWorld"
                await ws.send(json.dumps({
                    "id": req["id"],
                    "result": {"name": "TestWorld", "action": "created", "uid": 0},
                }))

        client_task = asyncio.create_task(mock_extension())
        for _ in range(50):
            if bridge.is_connected:
                break
            await asyncio.sleep(0.02)
        assert bridge.is_connected

        res = await bridge.call("upsert_entry", {"name": "TestWorld", "patch": {"content": "hello"}})
        assert res["action"] == "created"
        assert res["uid"] == 0
        await client_task
    finally:
        await bridge.stop()


@pytest.mark.asyncio
async def test_bridge_rejects_bad_token():
    bridge = TavernBridge(host="127.0.0.1", port=0, token="secret123")
    await bridge.start()
    try:
        sock = next(iter(bridge._server.sockets))
        port = sock.getsockname()[1]

        with pytest.raises(Exception):
            async with websockets.connect(f"ws://127.0.0.1:{port}?token=wrong") as ws:
                await ws.recv()
        assert not bridge.is_connected
    finally:
        await bridge.stop()
