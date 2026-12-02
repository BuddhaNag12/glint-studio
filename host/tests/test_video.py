"""Tests for local video catalog models, ComfyUI video outputs, /v1/videos/generations, history, and chats."""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.catalog import CatalogModel, load_catalog, resolve_params
from app.chats import Chats
from app.comfy_client import ComfyClient, ComfyImageOutput, _infer_image_from_bytes, infer_mime_and_ext
from app.config import Settings
from app.errors import ApiError
from app.history import History
from app.jobs import Job
from app.main import create_app
from app.providers.base import ProviderRequest, ProviderResult
from app.providers.comfyui import ComfyUIProvider
from app.styles import ComposedPrompt
from app.workflow import load_workflow_bundle, prepare_workflow

CATALOG_DIR = Path(__file__).resolve().parents[2] / "catalog"
FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
FAKE_WEBM = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01"
FAKE_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"


class _FakeVideoProvider:
    id = "comfyui"

    def __init__(self) -> None:
        self.requests: list[ProviderRequest] = []

    async def health(self) -> None:
        return None

    async def generate(self, request: ProviderRequest, on_progress=None, on_preview=None, on_node=None) -> ProviderResult:
        self.requests.append(request)
        return ProviderResult(
            images=[
                ComfyImageOutput(
                    filename="glint_wan_00001.mp4",
                    content=FAKE_MP4,
                    mime_type="video/mp4",
                    extension=".mp4",
                )
            ],
            seed=42,
            job_ref="prompt-vid-1",
        )


def test_video_catalog_and_resolve_params() -> None:
    models = load_catalog(CATALOG_DIR)
    wan = models["wan21-t2v"]
    wan_i2v = models["wan21-i2v"]
    ltx = models["ltx-video"]
    ltx_i2v = models["ltx-video-i2v"]

    assert wan.media_type == "video"
    assert wan_i2v.media_type == "video"
    assert wan_i2v.limits.requires_init_image is True
    assert ltx.media_type == "video"
    assert ltx_i2v.media_type == "video"
    assert ltx_i2v.limits.supports_init_image is True
    assert ltx_i2v.limits.requires_init_image is True
    assert wan.defaults.frames == 33 and wan.defaults.fps == 16

    # duration -> frames conversion using resolved fps
    resolved = resolve_params(wan, duration=2.0, fps=20)
    assert resolved.fps == 20
    assert resolved.frames == 40

    # frames / fps clamping
    with pytest.raises(ApiError) as exc_info:
        resolve_params(wan, frames=999)
    assert exc_info.value.code == "bad_params"

    with pytest.raises(ApiError) as exc_info:
        resolve_params(wan, fps=60)
    assert exc_info.value.code == "bad_params"

    # image model rejects frames
    zit = models["z-image-turbo"]
    with pytest.raises(ApiError) as exc_info:
        resolve_params(zit, frames=16)
    assert exc_info.value.code == "bad_params"


def test_video_workflow_mapping_and_prepare() -> None:
    workflow, mapping = load_workflow_bundle(CATALOG_DIR / "workflows", "wan21-t2v")
    assert mapping.frames is not None
    assert mapping.fps is not None
    from app.schemas import GenerateRequest

    fields = GenerateRequest.model_construct(
        prompt="a fox running in snow",
        negative_prompt="blurry",
        width=832,
        height=480,
        steps=20,
        cfg=5.5,
        frames=41,
        fps=24,
        seed=123,
    )
    payload, used_seed = prepare_workflow(workflow, mapping, fields)
    assert used_seed == 123
    assert payload["40"]["inputs"]["length"] == 41
    assert payload["57"]["inputs"]["fps"] == 24


def test_comfy_client_video_mime_and_descriptors() -> None:
    assert infer_mime_and_ext("clip.mp4") == ("video/mp4", ".mp4")
    assert infer_mime_and_ext("clip.webm") == ("video/webm", ".webm")
    assert infer_mime_and_ext("clip.gif") == ("image/gif", ".gif")
    assert _infer_image_from_bytes(FAKE_MP4) == ("video/mp4", ".mp4")
    assert _infer_image_from_bytes(FAKE_WEBM) == ("video/webm", ".webm")

    client = ComfyClient("http://127.0.0.1:8188", "ws://127.0.0.1:8188/ws", http_client=httpx.AsyncClient())
    history_entry = {
        "outputs": {
            "58": {
                "videos": [
                    {"filename": "glint_wan_00001.mp4", "subfolder": "", "type": "output"},
                ]
            }
        }
    }
    descs = client._extract_image_descriptors(history_entry, "58")
    assert len(descs) == 1
    assert descs[0]["filename"] == "glint_wan_00001.mp4"

    # Fallback scan picks up gifs/videos even without output_node_id
    gif_entry = {
        "outputs": {
            "99": {
                "gifs": [{"filename": "anim.webm", "subfolder": "", "type": "output"}]
            }
        }
    }
    assert client._extract_image_descriptors(gif_entry, None)[0]["filename"] == "anim.webm"


@pytest.mark.asyncio
async def test_comfy_provider_uploads_init_image_for_i2v(tmp_path: Path) -> None:
    uploaded: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/upload/image":
            uploaded.append("yes")
            return httpx.Response(200, json={"name": "uploaded_init.png", "subfolder": "", "type": "input"})
        if request.url.path == "/prompt":
            return httpx.Response(200, json={"prompt_id": "p-i2v"})
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    http_client = httpx.AsyncClient(transport=transport)
    comfy = ComfyClient("http://127.0.0.1:8188", "ws://127.0.0.1:8188/ws", http_client=http_client)

    # Minimal i2v workflow + mapping
    wf_dir = tmp_path / "workflows"
    wf_dir.mkdir()
    (wf_dir / "i2v.json").write_text(
        '{"1": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}}, "2": {"class_type": "LoadImage", "inputs": {"image": "x.png"}}}',
        encoding="utf-8",
    )
    (wf_dir / "i2v.mapping.json").write_text(
        '{"positive_prompt": {"node_id": "1", "input_key": "text"}, "init_image": {"node_id": "2", "input_key": "image"}, "output_node_id": "2"}',
        encoding="utf-8",
    )

    provider = ComfyUIProvider(comfy, wf_dir, timeout_seconds=10.0)

    # Stub generate_images to inspect the prepared payload
    captured: dict[str, Any] = {}

    async def fake_gen(payload, **kwargs):
        captured["payload"] = payload
        return "p-i2v", [ComfyImageOutput("out.mp4", FAKE_MP4, "video/mp4", ".mp4")]

    comfy.generate_images = fake_gen  # type: ignore[method-assign]

    model = CatalogModel.model_validate(
        {
            "id": "wan-i2v",
            "name": "Wan I2V",
            "media_type": "video",
            "provider": "comfyui",
            "workflow": "i2v",
            "defaults": {"shape": "landscape", "frames": 25, "fps": 16},
            "limits": {
                "sizes": {"landscape": [832, 480]},
                "frames": [9, 81],
                "fps": [8, 24],
                "supports_init_image": True,
            },
        }
    )
    req = ProviderRequest(
        model=model,
        prompt=ComposedPrompt("animate this", "", False),
        params=resolve_params(model),
        seed=7,
        init_image="data:image/png;base64," + base64.b64encode(FAKE_PNG).decode("ascii"),
    )
    res = await provider.generate(req)
    assert uploaded == ["yes"]
    assert captured["payload"]["2"]["inputs"]["image"] == "uploaded_init.png"
    assert res.images[0].mime_type == "video/mp4"
    await http_client.aclose()


def test_video_job_uses_extended_timeout() -> None:
    cfg = Settings()
    assert cfg.request_timeout_seconds == 600.0
    assert cfg.video_timeout_seconds == 3600.0


def test_videos_generations_endpoint_history_and_chats(tmp_path: Path) -> None:
    cfg = Settings(
        api_key="test-secret-key",
        image_signing_secret="test-signing-secret",
        catalog_dir=CATALOG_DIR,
        workflows_dir=CATALOG_DIR / "workflows",
        outputs_dir=tmp_path / "outputs",
        stats_db=tmp_path / "stats.db",
        chats_db=tmp_path / "chats.db",
        chats_images_dir=tmp_path / "chat_images",
    )
    app = create_app(cfg)
    fake = _FakeVideoProvider()

    with TestClient(app) as client:
        app.state.providers["comfyui"] = fake
        auth = {"Authorization": "Bearer test-secret-key"}

        # 1. /v1/videos/generations with url format
        resp = client.post(
            "/v1/videos/generations",
            headers=auth,
            json={"prompt": "ocean waves at sunset", "model": "wan21-t2v", "duration": 2.0, "fps": 16, "response_format": "url"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["media_type"] == "video"
        assert body["model"] == "wan21-t2v"
        assert body["data"][0]["mime_type"] == "video/mp4"
        assert body["data"][0]["media_type"] == "video"
        video_url = body["data"][0]["url"]
        assert video_url.endswith(".mp4") or ".mp4?" in video_url

        # Verify served file has video/mp4 Content-Type
        path_only = "/" + video_url.split("://", 1)[1].split("/", 1)[1]
        media_resp = client.get(path_only)
        assert media_resp.status_code == 200
        assert media_resp.headers["content-type"].startswith("video/mp4")
        assert media_resp.content == FAKE_MP4

        # Verify init_image rejected on t2v model, and required on i2v model
        bad = client.post(
            "/v1/videos/generations",
            headers=auth,
            json={"prompt": "test", "model": "wan21-t2v", "init_image": "abc"},
        )
        assert bad.status_code == 422
        assert bad.json()["error"]["code"] == "bad_params"

        missing_init = client.post(
            "/v1/videos/generations",
            headers=auth,
            json={"prompt": "animate", "model": "ltx-video-i2v"},
        )
        assert missing_init.status_code == 422
        assert missing_init.json()["error"]["code"] == "bad_params"

        # Verify history recorded video metadata and supports deletion
        hist = client.get("/api/v1/history", headers=auth).json()["items"]
        assert len(hist) == 1
        assert hist[0]["media_type"] == "video"
        assert hist[0]["mime_type"] == "video/mp4"
        assert hist[0]["frames"] == 32
        assert hist[0]["fps"] == 16
        assert client.delete(f"/api/v1/history/{hist[0]['id']}", headers=auth).status_code == 204
        assert client.get("/api/v1/history", headers=auth).json()["items"] == []

    # Verify Chats.record_job stores .mp4 and exposes media_type/mime_type
    chats = Chats(tmp_path / "chats2.db", tmp_path / "chat_imgs2")
    chats.add_turn(
        "c1",
        {
            "id": "job1",
            "status": "queued",
            "modelName": "Wan 2.1 T2V 1.3B",
            "styleName": "",
            "shape": "landscape",
            "w": 832,
            "h": 480,
            "created": 1000.0,
            "body": {"prompt": "waves", "model": "wan21-t2v", "init_image": "data:image/png;base64,AAAA"},
        },
    )
    job = Job(
        id="job1",
        model="wan21-t2v",
        prompt="waves",
        response_format="b64_json",
        local=True,
        status="done",
        result=ProviderResult([ComfyImageOutput("out.mp4", FAKE_MP4, "video/mp4", ".mp4")], seed=7, job_ref="p1"),
        params={"steps": 30, "frames": 33, "fps": 16, "media_type": "video"},
    )
    chats.record_job(job)
    chat = chats.get_chat("c1")
    turn = chat["turns"][0]
    assert turn["media_type"] == "video"
    assert turn["mime_type"] == "video/mp4"
    assert "init_image" not in turn["body"]
    assert turn["body"].get("has_init_image") is True
    assert base64.b64decode(turn["image"]) == FAKE_MP4
    media = chats.get_media("job1")
    assert media["mime_type"] == "video/mp4"
    assert media["media_type"] == "video"
