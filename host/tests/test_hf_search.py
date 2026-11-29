"""Hugging Face model search, user catalog entries, and new catalog workflows."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from app.catalog import load_catalog
from app.hf_search import UserModels, detect_family
from app.schemas import GenerateRequest
from app.workflow import load_workflow_bundle, prepare_workflow, use_model_files
from tests.test_api import _setup_test_app

CATALOG = Path(__file__).resolve().parents[2] / "catalog"
AUTH = {"Authorization": "Bearer test-secret-key"}
LOCAL = ("127.0.0.1", 50000)


def test_detect_family_handles_supported_and_unknown_models() -> None:
    assert detect_family({"id": "a/b", "tags": ["diffusers:StableDiffusionXLPipeline"]}) == "sdxl"
    assert detect_family({"id": "a/b", "tags": ["stable-diffusion-v1-5"]}) == "sd15"
    assert detect_family({"id": "Lykon/dreamshaper-8-lcm", "tags": ["diffusers:StableDiffusionPipeline"]}) == "sd15-lcm"
    assert detect_family({"id": "a/flux-schnell-fine", "tags": ["base_model:black-forest-labs/FLUX.1-schnell"]}) == "flux-schnell"
    assert detect_family({"id": "a/flux-dev-fine", "tags": ["diffusers:FluxPipeline"]}) == "flux-dev"
    assert detect_family({"id": "a/custom-dit", "tags": ["text-to-image", "safetensors"]}) is None


def test_new_catalog_workflows_load_and_prepare() -> None:
    models = load_catalog(CATALOG)
    assert {"qwen-image", "flux-dev"}.issubset(models)
    for wf_name in ("qwen-image", "flux-dev", "sdxl", "sd15"):
        wf, mapping = load_workflow_bundle(CATALOG / "workflows", wf_name)
        use_model_files(wf, ["checkpoints/custom.safetensors", "diffusion_models/u.safetensors"])
        payload, seed = prepare_workflow(
            wf,
            mapping,
            GenerateRequest(prompt="a lantern", negative_prompt="blur", width=1024, height=1024, steps=10, cfg=2.0, seed=7),
        )
        assert seed == 7 and payload[mapping.positive_prompt.node_id]["inputs"][mapping.positive_prompt.input_key] == "a lantern"


def test_hf_search_add_reload_and_remove(tmp_path: Path) -> None:
    sha = hashlib.sha256(b"weights").hexdigest()
    sdxl_meta = {
        "id": "Kandoo/Juggernaut-XL",
        "downloads": 50000,
        "gated": False,
        "tags": ["diffusers:StableDiffusionXLPipeline", "license:creativeml-openrail-m"],
        "siblings": [{"rfilename": "juggernaut.safetensors"}],
    }
    unknown_meta = {
        "id": "org/Novel-Arch",
        "downloads": 1200,
        "gated": False,
        "tags": ["text-to-image", "safetensors"],
        "siblings": [{"rfilename": "novel.safetensors"}],
    }
    split_meta = {
        "id": "org/Split-SDXL",
        "downloads": 800,
        "gated": True,
        "tags": ["sdxl", "license:openrail++"],
        "siblings": [{"rfilename": "unet/diffusion_pytorch_model.safetensors"}],
    }
    tree = [{"path": "juggernaut.safetensors", "lfs": {"size": 6_500_000_000, "oid": sha}}]

    def handler(req: httpx.Request) -> httpx.Response:
        path = req.url.path
        if path == "/api/models":
            return httpx.Response(200, json=[sdxl_meta, unknown_meta, split_meta])
        if path == "/api/models/SG161222/RealVisXL_V5.0":
            return httpx.Response(200, json={**sdxl_meta, "id": "SG161222/RealVisXL_V5.0"})
        if path == "/api/models/SG161222/RealVisXL_V5.0/tree/main":
            return httpx.Response(200, json=tree)
        if path == "/api/models/Kandoo/Juggernaut-XL":
            return httpx.Response(200, json=sdxl_meta)
        if path == "/api/models/Kandoo/Juggernaut-XL/tree/main":
            return httpx.Response(200, json=tree)
        return httpx.Response(404)

    engine_file = tmp_path / "data" / "engine.json"
    engine_file.parent.mkdir()
    engine_file.write_text("{}")
    app, _, _ = _setup_test_app(tmp_path, engine_file=engine_file, allowed_hosts=["testserver"])

    with TestClient(app, client=LOCAL) as client:
        app.state.http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        # Empty query returns curated compatible featured Hugging Face models.
        feat = client.get("/api/v1/local-models/search", headers=AUTH)
        assert feat.status_code == 200
        assert any(r["repo"] == "SG161222/RealVisXL_V5.0" and r["supported"] for r in feat.json()["results"])

        res = client.get("/api/v1/local-models/search?q=juggernaut", headers=AUTH)
        assert res.status_code == 200
        rows = {r["repo"]: r for r in res.json()["results"]}
        assert rows["Kandoo/Juggernaut-XL"]["supported"] is True
        assert rows["Kandoo/Juggernaut-XL"]["bytes"] == 6_500_000_000
        assert rows["Kandoo/Juggernaut-XL"]["license"]["commercial_ok"] is True
        assert rows["org/Novel-Arch"]["supported"] is False
        assert "Workflow Import" in rows["org/Novel-Arch"]["reason"]
        assert rows["org/Split-SDXL"]["supported"] is False

        added = client.post(
            "/api/v1/local-models/search",
            json={"repo": "Kandoo/Juggernaut-XL", "file_name": "juggernaut.safetensors"},
            headers=AUTH,
        )
        assert added.status_code == 201
        model_id = added.json()["id"]
        assert model_id == "hf-kandoo-juggernaut-xl"
        saved = json.loads((engine_file.parent / "user-models" / f"{model_id}.json").read_text())
        assert saved["variants"][0]["files"][0]["sha256"] == sha

        local_rows = {m["id"]: m for m in client.get("/api/v1/local-models", headers=AUTH).json()["models"]}
        assert local_rows[model_id]["user_added"] is True

        # Reloading UserModels from disk restores the model cleanly.
        reloaded: dict = {}
        um = UserModels(engine_file, reloaded)
        assert model_id in um.ids and reloaded[model_id].workflow == "sdxl"

        # Removing deletes the entry from disk and memory.
        removed = client.delete(f"/api/v1/local-models/search/{model_id}", headers=AUTH)
        assert removed.status_code == 200
        assert not (engine_file.parent / "user-models" / f"{model_id}.json").exists()
        assert model_id not in app.state.models

        # Remote hosts cannot access local-only search endpoints.
        lan = TestClient(app, client=("192.168.1.20", 50000))
        assert lan.get("/api/v1/local-models/search?q=sdxl", headers={**AUTH, "Host": "testserver"}).status_code == 400
