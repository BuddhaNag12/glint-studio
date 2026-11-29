"""Tests for ComfyUI workflow inspection, import, listing, generation, persistence, and deletion."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.catalog import load_catalog
from app.errors import ApiError
from app.workflow_import import UserWorkflows, inspect_payload
from tests.test_api import TINY_PNG, _setup_test_app

CATALOG = Path(__file__).resolve().parents[2] / "catalog"
AUTH = {"Authorization": "Bearer test-secret-key"}
LOCAL = ("127.0.0.1", 50000)


def _gguf_workflow() -> dict:
    return {
        "1": {
            "class_type": "UnetLoaderGGUF",
            "inputs": {"unet_name": "flux1-dev-Q4_K_S.gguf"},
            "_meta": {"title": "Load GGUF UNET"},
        },
        "2": {
            "class_type": "DualCLIPLoaderGGUF",
            "inputs": {
                "clip_name1": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
                "clip_name2": "clip_l.safetensors",
                "type": "flux",
            },
            "_meta": {"title": "Dual CLIPLoader"},
        },
        "3": {
            "class_type": "VAELoader",
            "inputs": {"vae_name": "ae.safetensors"},
        },
        "4": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": "a sunlit greenhouse", "clip": ["2", 0]},
            "_meta": {"title": "Positive Prompt"},
        },
        "5": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": "blurry, deformed", "clip": ["2", 0]},
            "_meta": {"title": "Negative Prompt"},
        },
        "6": {
            "class_type": "EmptySD3LatentImage",
            "inputs": {"width": 832, "height": 1216, "batch_size": 1},
        },
        "7": {
            "class_type": "KSampler",
            "inputs": {
                "seed": 42,
                "steps": 24,
                "cfg": 3.5,
                "sampler_name": "euler",
                "scheduler": "simple",
                "denoise": 1.0,
                "model": ["1", 0],
                "positive": ["4", 0],
                "negative": ["5", 0],
                "latent_image": ["6", 0],
            },
        },
        "8": {
            "class_type": "VAEDecode",
            "inputs": {"samples": ["7", 0], "vae": ["3", 0]},
        },
        "9": {
            "class_type": "SaveImage",
            "inputs": {"filename_prefix": "ComfyUI", "images": ["8", 0]},
        },
    }


def test_inspect_payload_extracts_nodes_mapping_defaults_and_loaders() -> None:
    wf = _gguf_workflow()
    result = inspect_payload(json.dumps(wf))

    assert result["workflow"] == wf
    assert result["suggested_mapping"] == {
        "positive_prompt": {"node_id": "4", "input_key": "text"},
        "negative_prompt": {"node_id": "5", "input_key": "text"},
        "seed": {"node_id": "7", "input_key": "seed"},
        "steps": {"node_id": "7", "input_key": "steps"},
        "cfg": {"node_id": "7", "input_key": "cfg"},
        "width": {"node_id": "6", "input_key": "width"},
        "height": {"node_id": "6", "input_key": "height"},
        "output_node_id": "9",
    }
    assert result["suggested_defaults"]["steps"] == 24
    assert result["suggested_defaults"]["cfg"] == 3.5
    assert result["suggested_defaults"]["width"] == 832
    assert result["suggested_defaults"]["height"] == 1216
    assert result["suggested_defaults"]["supports_negative"] is True
    assert result["suggested_defaults"]["supports_seed"] is True
    assert result["loaders"] == [
        "flux1-dev-Q4_K_S.gguf",
        "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "clip_l.safetensors",
        "ae.safetensors",
    ]

    nodes_by_id = {n["id"]: n for n in result["nodes"]}
    assert nodes_by_id["4"]["title"] == "Positive Prompt"
    assert nodes_by_id["4"]["editable_inputs"] == [
        {"key": "text", "value": "a sunlit greenhouse", "type": "string"}
    ]
    ksampler_inputs = {i["key"]: i for i in nodes_by_id["7"]["editable_inputs"]}
    assert "positive" not in ksampler_inputs  # links are excluded
    assert ksampler_inputs["steps"] == {"key": "steps", "value": 24, "type": "int"}
    assert ksampler_inputs["cfg"] == {"key": "cfg", "value": 3.5, "type": "float"}


def test_inspect_payload_rejects_ui_format_and_bad_json() -> None:
    with pytest.raises(ApiError, match="Save \\(API Format\\)"):
        inspect_payload({"nodes": [{"id": 1}], "links": []})

    with pytest.raises(ApiError, match="not valid JSON"):
        inspect_payload("{not-json")

    with pytest.raises(ApiError, match="class_type"):
        inspect_payload({"1": {"inputs": {}}})


def test_user_workflows_disabled_when_engine_file_is_none() -> None:
    models: dict = {}
    uw = UserWorkflows(None, models)
    assert uw.ids == set()
    assert uw.remove("anything") is False
    with pytest.raises(ApiError, match="isn't configured"):
        uw.save(
            model_id="my-wf",
            name="My WF",
            workflow=_gguf_workflow(),
            mapping={"positive_prompt": {"node_id": "4", "input_key": "text"}},
        )


def test_user_workflows_does_not_override_builtin_on_load(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    wf_dir = data_dir / "workflows"
    uw_dir = data_dir / "user-workflows"
    wf_dir.mkdir(parents=True)
    uw_dir.mkdir(parents=True)
    engine_file = data_dir / "engine.json"
    engine_file.write_text("{}")

    builtin = load_catalog(CATALOG)
    original = builtin["z-image-turbo"]
    tampered = original.model_copy(update={"name": "Hijacked"})
    (uw_dir / "z-image-turbo.json").write_text(tampered.model_dump_json(), encoding="utf-8")
    (wf_dir / "z-image-turbo.json").write_text(json.dumps(_gguf_workflow()), encoding="utf-8")
    (wf_dir / "z-image-turbo.mapping.json").write_text(
        json.dumps({"positive_prompt": {"node_id": "4", "input_key": "text"}}), encoding="utf-8"
    )

    uw = UserWorkflows(engine_file, builtin)
    assert "z-image-turbo" not in uw.ids
    assert builtin["z-image-turbo"].name == original.name


def test_workflow_import_api_lifecycle_and_generation(tmp_path: Path) -> None:
    engine_file = tmp_path / "data" / "engine.json"
    engine_file.parent.mkdir(parents=True)
    engine_file.write_text("{}")
    app, fake, _ = _setup_test_app(tmp_path, engine_file=engine_file, allowed_hosts=["testserver"])

    wf = _gguf_workflow()
    with TestClient(app, client=LOCAL) as client:
        app.state.providers["comfyui"].client = fake

        # Inspect endpoint works with dict or string and rejects UI JSON.
        bad = client.post(
            "/api/v1/workflows/inspect",
            json={"workflow": {"nodes": [], "links": []}},
            headers=AUTH,
        )
        assert bad.status_code == 422
        assert "Save (API Format)" in bad.json()["error"]["message"]

        inspected = client.post(
            "/api/v1/workflows/inspect",
            json={"workflow": wf},
            headers=AUTH,
        )
        assert inspected.status_code == 200
        body = inspected.json()
        assert body["suggested_defaults"]["width"] == 832
        assert "flux1-dev-Q4_K_S.gguf" in body["loaders"]

        # Validation rejects invalid id, built-in collision, and missing node/input/output.
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "Bad ID!",
                    "name": "Bad",
                    "workflow": wf,
                    "mapping": body["suggested_mapping"],
                },
                headers=AUTH,
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "z-image-turbo",
                    "name": "Collision",
                    "workflow": wf,
                    "mapping": body["suggested_mapping"],
                },
                headers=AUTH,
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "sdxl",
                    "name": "Workflow Collision",
                    "workflow": wf,
                    "mapping": body["suggested_mapping"],
                },
                headers=AUTH,
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "missing-node",
                    "name": "Missing Node",
                    "workflow": wf,
                    "mapping": {"positive_prompt": {"node_id": "999", "input_key": "text"}},
                },
                headers=AUTH,
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "missing-key",
                    "name": "Missing Key",
                    "workflow": wf,
                    "mapping": {"positive_prompt": {"node_id": "4", "input_key": "nonexistent"}},
                },
                headers=AUTH,
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "missing-output",
                    "name": "Missing Output",
                    "workflow": wf,
                    "mapping": {
                        "positive_prompt": {"node_id": "4", "input_key": "text"},
                        "output_node_id": "999",
                    },
                },
                headers=AUTH,
            ).status_code
            == 422
        )

        # Save a valid imported workflow.
        created = client.post(
            "/api/v1/workflows",
            json={
                "id": "my-flux-gguf",
                "name": "My Flux GGUF",
                "description": "Custom GGUF graph",
                "categories": ["photo", "art"],
                "workflow": wf,
                "mapping": body["suggested_mapping"],
                "steps": 24,
                "cfg": 3.5,
                "width": 832,
                "height": 1216,
            },
            headers=AUTH,
        )
        assert created.status_code == 201
        assert created.json()["id"] == "my-flux-gguf"
        assert (engine_file.parent / "workflows" / "my-flux-gguf.json").is_file()
        assert (engine_file.parent / "workflows" / "my-flux-gguf.mapping.json").is_file()
        assert (engine_file.parent / "user-workflows" / "my-flux-gguf.json").is_file()

        # Appears in /api/v1/models and /api/v1/local-models.
        api_models = {m["id"]: m for m in client.get("/api/v1/models", headers=AUTH).json()["models"]}
        assert "my-flux-gguf" in api_models
        assert api_models["my-flux-gguf"]["limits"]["custom_size"] is True
        assert api_models["my-flux-gguf"]["limits"]["multiple_of"] == 8
        assert api_models["my-flux-gguf"]["limits"]["supports_negative"] is True
        assert api_models["my-flux-gguf"]["limits"]["supports_seed"] is True

        local_rows = {m["id"]: m for m in client.get("/api/v1/local-models", headers=AUTH).json()["models"]}
        row = local_rows["my-flux-gguf"]
        assert row["fit"] == "great"
        assert row["installed"] is True
        assert row["precision"] == "workflow"
        assert row["bytes"] == 0
        assert row["min_vram_gb"] == 0
        assert row["tier"] == "installed"
        assert row["imported_workflow"] is True
        assert row["user_added"] is True
        assert row["reason"] == "Imported ComfyUI workflow (uses files in ComfyUI)."

        # Can generate an image using the imported workflow immediately.
        gen = client.post(
            "/v1/images/generations",
            json={
                "model": "my-flux-gguf",
                "prompt": "a glass greenhouse at dawn",
                "negative_prompt": "fog",
                "steps": 18,
                "cfg": 4.0,
                "size": "1024x1024",
                "seed": 123,
                "response_format": "b64_json",
            },
            headers=AUTH,
        )
        assert gen.status_code == 200
        assert fake.last_workflow is not None
        assert fake.last_workflow["1"]["inputs"]["unet_name"] == "flux1-dev-Q4_K_S.gguf"
        assert fake.last_workflow["4"]["inputs"]["text"] == "a glass greenhouse at dawn"
        assert fake.last_workflow["5"]["inputs"]["text"] == "fog"
        assert fake.last_workflow["7"]["inputs"]["steps"] == 18
        assert fake.last_workflow["7"]["inputs"]["cfg"] == 4.0
        assert fake.last_workflow["6"]["inputs"]["width"] == 1024
        assert fake.last_workflow["6"]["inputs"]["height"] == 1024
        assert fake.last_output_node_id == "9"

        # Reloading UserWorkflows from disk restores the imported workflow.
        reloaded_models: dict = {}
        reloaded = UserWorkflows(engine_file, reloaded_models)
        assert "my-flux-gguf" in reloaded.ids
        assert reloaded_models["my-flux-gguf"].workflow == "my-flux-gguf"

        # Remote hosts cannot access workflow import endpoints.
        lan = TestClient(app, client=("192.168.1.20", 50000))
        assert lan.post("/api/v1/workflows/inspect", json={"workflow": wf}, headers={**AUTH, "Host": "testserver"}).status_code == 400
        assert lan.delete("/api/v1/workflows/my-flux-gguf", headers={**AUTH, "Host": "testserver"}).status_code == 400

        # Deleting via /api/v1/workflows/{id} removes files and model.
        deleted = client.delete("/api/v1/workflows/my-flux-gguf", headers=AUTH)
        assert deleted.status_code == 200
        assert not (engine_file.parent / "workflows" / "my-flux-gguf.json").exists()
        assert not (engine_file.parent / "workflows" / "my-flux-gguf.mapping.json").exists()
        assert not (engine_file.parent / "user-workflows" / "my-flux-gguf.json").exists()
        assert "my-flux-gguf" not in app.state.models
        assert client.delete("/api/v1/workflows/my-flux-gguf", headers=AUTH).status_code == 404

        # Re-import and delete via /api/v1/local-models/{id} also works cleanly.
        assert (
            client.post(
                "/api/v1/workflows",
                json={
                    "id": "my-flux-gguf-2",
                    "name": "My Flux GGUF 2",
                    "workflow": wf,
                    "mapping": {"positive_prompt": {"node_id": "4", "input_key": "text"}},
                },
                headers=AUTH,
            ).status_code
            == 201
        )
        del_local = client.delete("/api/v1/local-models/my-flux-gguf-2", headers=AUTH)
        assert del_local.status_code == 200
        assert del_local.json()["removed"] == "my-flux-gguf-2"
        assert "my-flux-gguf-2" not in app.state.models


def test_inspect_workflow_cli_runs_standalone(tmp_path: Path) -> None:
    wf_path = tmp_path / "sample.json"
    wf_path.write_text(json.dumps(_gguf_workflow()), encoding="utf-8")
    script = Path(__file__).resolve().parents[1] / "tools" / "inspect_workflow.py"
    proc = subprocess.run(
        [sys.executable, str(script), str(wf_path), "--no-write"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "Suggested mapping:" in proc.stdout
    assert '"positive_prompt"' in proc.stdout
