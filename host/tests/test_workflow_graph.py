"""Tests for Phase 5c live node telemetry and the workflow graph inspection endpoint."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.catalog import CatalogModel, Defaults, Limits, ResolvedParams
from app.comfy_client import ComfyClient
from app.errors import ApiError
from app.jobs import JobQueue
from app.keys import KeyFields
from app.providers.base import ProviderRequest, ProviderResult
from app.providers.comfyui import ComfyUIProvider
from app.providers.openai_compat import OpenAICompatProvider, RemoteProviderConfig
from app.styles import ComposedPrompt
from tests.test_api import SAMPLE_MAPPING, SAMPLE_WORKFLOW, TINY_PNG, _FakeWebSocket, _setup_test_app

AUTH = {"Authorization": "Bearer test-secret-key"}
RESULT = ProviderResult(images=[], seed=42, job_ref="ref")


def _queue(**kw) -> JobQueue:
    return JobQueue(
        **{
            "max_concurrent": 1,
            "queue_timeout_seconds": 5,
            "run_timeout_seconds": 5,
            "keep_seconds": 60,
            **kw,
        }
    )


async def test_comfy_client_emits_on_node_including_none_at_completion(monkeypatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/prompt":
            return httpx.Response(200, json={"prompt_id": "p1"})
        if request.url.path == "/history/p1":
            return httpx.Response(
                200,
                json={"p1": {"outputs": {"9": {"images": [{"filename": "out.png", "subfolder": "", "type": "output"}]}}}},
            )
        if request.url.path == "/view":
            return httpx.Response(200, content=TINY_PNG)
        return httpx.Response(200, json={})

    ws_messages = [
        json.dumps({"type": "executing", "data": {"prompt_id": "other", "node": "99"}}),
        json.dumps({"type": "executing", "data": {"prompt_id": "p1", "node": 67}}),
        json.dumps({"type": "progress", "data": {"prompt_id": "p1", "value": 1, "max": 2}}),
        json.dumps({"type": "executing", "data": {"prompt_id": "p1", "node": "70"}}),
        json.dumps({"type": "executing", "data": {"prompt_id": "p1", "node": None}}),
    ]
    monkeypatch.setattr("app.comfy_client.websockets.connect", lambda url, max_size=None: _FakeWebSocket(ws_messages))

    nodes: list[str | None] = []
    progress: list[float] = []
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = ComfyClient("http://c", "ws://c", http, clear_history=False, cleanup_files=False)
        prompt_id, images = await client.generate_images(
            SAMPLE_WORKFLOW,
            output_node_id="9",
            on_progress=progress.append,
            on_node=nodes.append,
        )

    assert prompt_id == "p1"
    assert len(images) == 1
    assert nodes == ["67", "70", None]
    assert progress == [0.5]


async def test_job_queue_node_events_dedup_clear_and_2arg_compat() -> None:
    q = _queue()
    listener = q.subscribe()

    async def two_arg(on_progress, on_preview):
        on_progress(0.25)
        return RESULT

    job2 = q.submit(two_arg, model="m", prompt="p", response_format="b64_json", local=True)
    assert await q.wait(job2) is RESULT
    assert job2.current_node is None
    assert q.view(job2)["current_node"] is None

    # Drain events from job2
    while not listener.empty():
        listener.get_nowait()

    async def three_arg(on_progress, on_preview, on_node):
        on_node("67")
        on_node("67")  # duplicate should not emit another event
        assert job3.current_node == "67"
        assert q.view(job3)["current_node"] == "67"
        on_node("70")
        on_progress(0.5)
        return RESULT

    job3 = q.submit(three_arg, model="m", prompt="p", response_format="b64_json", local=True)
    await q.wait(job3)
    assert job3.current_node is None

    events = [listener.get_nowait() for _ in range(listener.qsize())]
    assert [e["event"] for e in events] == ["queued", "started", "node", "node", "progress", "done"]
    assert events[2]["current_node"] == "67"
    assert events[3]["current_node"] == "70"
    assert events[-1]["current_node"] is None


async def test_job_queue_clears_current_node_on_failure_and_cancel() -> None:
    q = _queue()

    async def fails(on_progress, on_preview, on_node):
        on_node("70")
        raise ApiError("workflow_failed", "boom")

    failed_job = q.submit(fails, model="m", prompt="p", response_format="b64_json", local=True)
    await failed_job.done.wait()
    assert failed_job.status == "failed"
    assert failed_job.current_node is None
    assert q.view(failed_job)["current_node"] is None

    gate = asyncio.Event()

    async def hangs(on_progress, on_preview, on_node):
        on_node("68")
        await gate.wait()
        return RESULT

    cancelled_job = q.submit(hangs, model="m", prompt="p", response_format="b64_json", local=True)
    await asyncio.sleep(0.01)
    assert cancelled_job.current_node == "68"
    q.cancel(cancelled_job)
    await cancelled_job.done.wait()
    assert cancelled_job.status == "cancelled"
    assert cancelled_job.current_node is None


async def test_providers_accept_and_forward_on_node(tmp_path: Path) -> None:
    seen_on_node: list[object] = []

    class RecordingClient:
        async def generate_images(
            self, workflow, output_node_id=None, timeout_seconds=120.0, on_progress=None, on_preview=None, on_node=None
        ):
            seen_on_node.append(on_node)
            if on_node is not None:
                on_node("3")
            return "p1", []

    wf_dir = tmp_path / "workflows"
    wf_dir.mkdir()
    (wf_dir / "sample.json").write_text(json.dumps(SAMPLE_WORKFLOW), encoding="utf-8")
    (wf_dir / "sample.mapping.json").write_text(json.dumps(SAMPLE_MAPPING), encoding="utf-8")

    model = CatalogModel(
        id="sample-model",
        name="Sample",
        workflow="sample",
        defaults=Defaults(shape="square", steps=4, cfg=1.0),
        limits=Limits(sizes={"square": (512, 512)}, steps=(1, 20), cfg=(0.0, 10.0)),
    )
    provider = ComfyUIProvider(RecordingClient(), wf_dir, timeout_seconds=10.0)
    req = ProviderRequest(model, ComposedPrompt("a cat", None, False), ResolvedParams(512, 512, 4, 1.0, 1))
    nodes: list[str | None] = []
    await provider.generate(req, on_node=nodes.append)
    assert nodes == ["3"]
    assert len(seen_on_node) == 1

    # OpenAICompatProvider accepts on_node gracefully without breaking.
    cfg = RemoteProviderConfig(
        id="remote",
        type="openai_compat",
        base_url="https://api.example.com/v1",
        models=[
            {
                "id": "r1",
                "name": "Remote 1",
                "defaults": {"shape": "square"},
                "limits": {"sizes": {"square": [512, 512]}},
            }
        ],
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"data": [{"b64_json": "iVBORw0KGgo="}]})
        )
    ) as http:
        remote = OpenAICompatProvider(cfg, http)
        res = await remote.generate(req, on_node=nodes.append)
        assert len(res.images) == 1


def test_workflow_graph_endpoint_returns_bundle_and_checks_auth(tmp_path: Path) -> None:
    app, _, _ = _setup_test_app(tmp_path)
    with TestClient(app) as client:
        # Unauthenticated -> 401
        assert client.get("/api/v1/local-models/z-image-turbo/workflow").status_code == 401

        # Scoped non-main key -> 403
        _, guest_key = app.state.keys.create(KeyFields(name="guest", scopes=["local"]))
        assert (
            client.get(
                "/api/v1/local-models/z-image-turbo/workflow",
                headers={"Authorization": f"Bearer {guest_key}"},
            ).status_code
            == 403
        )

        # Catalog model -> 200 with workflow and mapping
        res = client.get("/api/v1/local-models/z-image-turbo/workflow", headers=AUTH)
        assert res.status_code == 200
        body = res.json()
        assert body["model_id"] == "z-image-turbo"
        assert body["name"] == "Z-Image Turbo"
        assert body["workflow_name"] == "z-image-turbo"
        assert "70" in body["workflow"]
        assert body["mapping"]["positive_prompt"] == {"node_id": "67", "input_key": "text"}
        assert body["mapping"]["output_node_id"] == "9"

        # Unknown model -> 404
        missing = client.get("/api/v1/local-models/does-not-exist/workflow", headers=AUTH)
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "not_found"

        # Model without workflow -> 404
        app.state.models["cloud-no-wf"] = CatalogModel(
            id="cloud-no-wf",
            name="Cloud",
            provider="openai",
            cloud=True,
            workflow=None,
            defaults=Defaults(shape="square"),
            limits=Limits(sizes={"square": (1024, 1024)}),
        )
        no_wf = client.get("/api/v1/local-models/cloud-no-wf/workflow", headers=AUTH)
        assert no_wf.status_code == 404

        # Extra workflows dir (e.g. templates / catalog cache) and user workflows_dir lookup
        extra_dir = tmp_path / "extra_wf"
        extra_dir.mkdir()
        (extra_dir / "custom-tpl.json").write_text(json.dumps(SAMPLE_WORKFLOW), encoding="utf-8")
        (extra_dir / "custom-tpl.mapping.json").write_text(json.dumps(SAMPLE_MAPPING), encoding="utf-8")
        app.state.providers["comfyui"].extra_workflows_dirs.append(extra_dir)
        app.state.models["tpl-model"] = CatalogModel(
            id="tpl-model",
            name="Template Model",
            workflow="custom-tpl",
            defaults=Defaults(shape="square", steps=4, cfg=1.0),
            limits=Limits(sizes={"square": (512, 512)}, steps=(1, 20), cfg=(0.0, 10.0)),
        )
        tpl_res = client.get("/api/v1/local-models/tpl-model/workflow", headers=AUTH)
        assert tpl_res.status_code == 200
        assert tpl_res.json()["workflow_name"] == "custom-tpl"
        assert tpl_res.json()["mapping"]["output_node_id"] == "9"


def test_events_websocket_streams_live_node_updates(tmp_path: Path) -> None:
    app, fake, _ = _setup_test_app(tmp_path)

    async def fake_generate_images(
        workflow, output_node_id=None, timeout_seconds=120.0, on_progress=None, on_preview=None, on_node=None
    ):
        if on_node:
            on_node("67")
            on_node("70")
        if on_progress:
            on_progress(0.5)
        if on_node:
            on_node(None)
        return "p-live", [fake_img()]

    from app.comfy_client import ComfyImageOutput

    def fake_img():
        return ComfyImageOutput(filename="out.png", content=TINY_PNG, mime_type="image/png", extension=".png")

    fake.generate_images = fake_generate_images

    with TestClient(app) as client:
        app.state.providers["comfyui"].client = fake
        with client.websocket_connect("/api/v1/events?api_key=test-secret-key") as ws:
            res = client.post("/api/v1/jobs", headers=AUTH, json={"prompt": "a lighthouse"})
            assert res.status_code == 202
            events = []
            while not events or events[-1]["event"] != "done":
                events.append(ws.receive_json())

    assert [e["event"] for e in events] == ["queued", "started", "node", "node", "progress", "node", "done"]
    assert events[2]["current_node"] == "67"
    assert events[3]["current_node"] == "70"
    assert events[5]["current_node"] is None
    assert events[-1]["current_node"] is None
