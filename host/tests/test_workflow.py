"""Tests for ComfyUI workflow loading, validation, parameter injection, and inspection."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.schemas import GenerateRequest
from app.workflow import (
    LOADERS,
    WorkflowNotFoundError,
    WorkflowValidationError,
    load_workflow_bundle,
    prepare_workflow,
    use_model_files,
)
from tools.inspect_workflow import _detect_mapping, inspect_workflow_file


def _sample_workflow() -> dict:
    return {
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "seed": 111,
                "steps": 20,
                "cfg": 7.0,
                "positive": ["6", 0],
                "negative": ["7", 0],
            },
        },
        "5": {
            "class_type": "EmptyLatentImage",
            "inputs": {"width": 512, "height": 512, "batch_size": 1},
        },
        "6": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": "old positive"},
        },
        "7": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": "old negative"},
        },
        "9": {
            "class_type": "SaveImage",
            "inputs": {"filename_prefix": "test", "images": ["8", 0]},
        },
    }


def _sample_mapping() -> dict:
    return {
        "positive_prompt": {"node_id": "6", "input_key": "text"},
        "negative_prompt": {"node_id": "7", "input_key": "text"},
        "seed": {"node_id": "3", "input_key": "seed"},
        "steps": {"node_id": "3", "input_key": "steps"},
        "cfg": {"node_id": "3", "input_key": "cfg"},
        "width": {"node_id": "5", "input_key": "width"},
        "height": {"node_id": "5", "input_key": "height"},
        "output_node_id": "9",
    }


def test_load_and_prepare_workflow_injects_overrides_without_mutating_template(tmp_path: Path) -> None:
    (tmp_path / "default.json").write_text(json.dumps(_sample_workflow()), encoding="utf-8")
    (tmp_path / "default.mapping.json").write_text(json.dumps(_sample_mapping()), encoding="utf-8")

    template, mapping = load_workflow_bundle(tmp_path, "default")
    req = GenerateRequest(
        prompt="a cyberpunk lighthouse",
        negative_prompt="blurry",
        width=1024,
        height=768,
        steps=30,
        cfg=6.5,
        seed=999,
    )
    prepared, used_seed = prepare_workflow(template, mapping, req)

    assert used_seed == 999
    assert prepared["6"]["inputs"]["text"] == "a cyberpunk lighthouse"
    assert prepared["7"]["inputs"]["text"] == "blurry"
    assert prepared["5"]["inputs"]["width"] == 1024
    assert prepared["5"]["inputs"]["height"] == 768
    assert prepared["3"]["inputs"]["steps"] == 30
    assert prepared["3"]["inputs"]["cfg"] == 6.5
    assert prepared["3"]["inputs"]["seed"] == 999
    # Template must remain untouched.
    assert template["6"]["inputs"]["text"] == "old positive"


def test_prepare_workflow_randomizes_seed_when_omitted_or_negative(tmp_path: Path) -> None:
    (tmp_path / "default.json").write_text(json.dumps(_sample_workflow()), encoding="utf-8")
    (tmp_path / "default.mapping.json").write_text(json.dumps(_sample_mapping()), encoding="utf-8")
    template, mapping = load_workflow_bundle(tmp_path, "default")

    prepared_none, seed_none = prepare_workflow(template, mapping, GenerateRequest(prompt="cat"))
    prepared_neg, seed_neg = prepare_workflow(
        template, mapping, GenerateRequest(prompt="cat", seed=-1)
    )

    assert isinstance(seed_none, int) and 0 <= seed_none < 2**32
    assert isinstance(seed_neg, int) and 0 <= seed_neg < 2**32
    assert prepared_none["3"]["inputs"]["seed"] == seed_none
    assert prepared_neg["3"]["inputs"]["seed"] == seed_neg


def test_load_workflow_rejects_path_traversal_and_ui_format(tmp_path: Path) -> None:
    with pytest.raises(WorkflowValidationError):
        load_workflow_bundle(tmp_path, "../secret")

    with pytest.raises(WorkflowNotFoundError):
        load_workflow_bundle(tmp_path, "missing")

    (tmp_path / "ui_graph.json").write_text(
        json.dumps({"nodes": [], "links": []}), encoding="utf-8"
    )
    with pytest.raises(WorkflowValidationError, match="UI format"):
        load_workflow_bundle(tmp_path, "ui_graph")


def test_prepare_workflow_rejects_invalid_mapping_node(tmp_path: Path) -> None:
    (tmp_path / "default.json").write_text(json.dumps(_sample_workflow()), encoding="utf-8")
    bad_mapping = _sample_mapping()
    bad_mapping["positive_prompt"] = {"node_id": "999", "input_key": "text"}
    (tmp_path / "default.mapping.json").write_text(json.dumps(bad_mapping), encoding="utf-8")

    template, mapping = load_workflow_bundle(tmp_path, "default")
    with pytest.raises(WorkflowValidationError, match="999"):
        prepare_workflow(template, mapping, GenerateRequest(prompt="test"))


def test_inspect_workflow_detects_sampler_and_writes_mapping(tmp_path: Path) -> None:
    wf_path = tmp_path / "custom.json"
    wf_path.write_text(json.dumps(_sample_workflow()), encoding="utf-8")

    detected = _detect_mapping(_sample_workflow())
    assert detected == _sample_mapping()

    exit_code = inspect_workflow_file(wf_path, write_mapping=True, force=False)
    assert exit_code == 0
    assert (tmp_path / "custom.mapping.json").is_file()


def test_catalog_z_image_workflow_uses_preview_image_and_takes_the_prompt_directly() -> None:
    workflows_dir = Path(__file__).resolve().parents[2] / "catalog" / "workflows"
    template, mapping = load_workflow_bundle(workflows_dir, "z-image-turbo")

    assert template["9"]["class_type"] == "PreviewImage"
    assert template["9"]["inputs"]["images"] == ["65", 0]
    assert mapping.output_node_id == "9"
    assert "72" not in template and "73" not in template  # the host composes the prompt now

    prompt = "Snow leopard resting on a misty Himalayan ridge at golden hour"
    prepared, used_seed = prepare_workflow(template, mapping, GenerateRequest(prompt=prompt))
    assert isinstance(used_seed, int)
    assert prepared["70"]["inputs"]["steps"] == 6
    assert prepared["67"]["inputs"]["text"] == prompt


def test_use_model_files_switches_between_safetensors_and_gguf_loaders() -> None:
    assert LOADERS["UnetLoaderGGUF"] == ("diffusion_models", "unet_name")
    assert LOADERS["UnetLoaderGGUFAdvanced"] == ("diffusion_models", "unet_name")
    assert LOADERS["CLIPLoaderGGUF"] == ("text_encoders", "clip_name")

    workflows_dir = Path(__file__).resolve().parents[2] / "catalog" / "workflows"
    wf, _ = load_workflow_bundle(workflows_dir, "z-image-turbo")

    # Switching to GGUF replaces UNETLoader -> UnetLoaderGGUF (dropping weight_dtype)
    # and CLIPLoader -> CLIPLoaderGGUF (keeping type, dropping device).
    use_model_files(
        wf,
        [
            "diffusion_models/z_image_turbo-Q4_K_M.gguf",
            "text_encoders/Qwen3-4B-Q4_K_M.gguf",
            "vae/ae.safetensors",
        ],
    )
    assert wf["66"]["class_type"] == "UnetLoaderGGUF"
    assert wf["66"]["inputs"] == {"unet_name": "z_image_turbo-Q4_K_M.gguf"}
    assert wf["62"]["class_type"] == "CLIPLoaderGGUF"
    assert wf["62"]["inputs"] == {"clip_name": "Qwen3-4B-Q4_K_M.gguf", "type": "lumina2"}
    assert wf["63"]["inputs"] == {"vae_name": "ae.safetensors"}

    # Switching back to safetensors restores UNETLoader and CLIPLoader cleanly.
    use_model_files(
        wf,
        [
            "diffusion_models/z_image_turbo_bf16.safetensors",
            "text_encoders/qwen_3_4b.safetensors",
            "vae/ae.safetensors",
        ],
    )
    assert wf["66"]["class_type"] == "UNETLoader"
    assert wf["66"]["inputs"] == {"unet_name": "z_image_turbo_bf16.safetensors", "weight_dtype": "default"}
    assert wf["62"]["class_type"] == "CLIPLoader"
    assert wf["62"]["inputs"] == {"clip_name": "qwen_3_4b.safetensors", "type": "lumina2", "device": "default"}

    # UnetLoaderGGUFAdvanced keeps its advanced inputs for .gguf files and reverts to UNETLoader for .safetensors.
    adv = {
        "1": {
            "class_type": "UnetLoaderGGUFAdvanced",
            "inputs": {
                "unet_name": "old.gguf",
                "dequant_dtype": "bfloat16",
                "patch_dtype": "default",
                "patch_on_device": True,
            },
        }
    }
    use_model_files(adv, ["diffusion_models/new-Q8_0.gguf"])
    assert adv["1"]["class_type"] == "UnetLoaderGGUFAdvanced"
    assert adv["1"]["inputs"]["unet_name"] == "new-Q8_0.gguf"
    assert adv["1"]["inputs"]["patch_on_device"] is True

    use_model_files(adv, ["diffusion_models/new.safetensors"])
    assert adv["1"]["class_type"] == "UNETLoader"
    assert adv["1"]["inputs"] == {"unet_name": "new.safetensors", "weight_dtype": "default"}
