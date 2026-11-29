"""ComfyUI workflow inspection and user-imported workflow management."""

from __future__ import annotations

import json
import logging
import math
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, ValidationError

from app.auth import require_main_key
from app.catalog import ID_PATTERN, CatalogModel, Category
from app.dashboard import local_only
from app.errors import ApiError
from app.workflow import (
    LOADERS,
    WORKFLOW_NAME_PATTERN,
    WorkflowMapping,
    _is_ui_workspace_format,
)

logger = logging.getLogger(__name__)

SAMPLER_CLASSES = {"KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"}
LATENT_CLASSES = {"EmptyLatentImage", "EmptySD3LatentImage"}
OUTPUT_CLASSES = {"SaveImage", "PreviewImage"}
PROMPT_INPUT_KEYS = ("text", "t5xxl", "clip_l", "prompt")

EXTRA_LOADER_KEYS: dict[str, tuple[str, ...]] = {
    "UnetLoaderGGUF": ("unet_name",),
    "UnetLoaderGGUFAdvanced": ("unet_name",),
    "CLIPLoaderGGUF": ("clip_name",),
    "DualCLIPLoader": ("clip_name1", "clip_name2"),
    "DualCLIPLoaderGGUF": ("clip_name1", "clip_name2"),
    "TripleCLIPLoader": ("clip_name1", "clip_name2", "clip_name3"),
    "TripleCLIPLoaderGGUF": ("clip_name1", "clip_name2", "clip_name3"),
    "QuadrupleCLIPLoader": ("clip_name1", "clip_name2", "clip_name3", "clip_name4"),
    "CheckpointLoader": ("ckpt_name",),
    "LoraLoader": ("lora_name",),
    "LoraLoaderModelOnly": ("lora_name",),
}
KNOWN_LOADER_INPUT_KEYS = (
    "unet_name",
    "ckpt_name",
    "vae_name",
    "clip_name",
    "clip_name1",
    "clip_name2",
    "clip_name3",
    "clip_name4",
    "lora_name",
    "model_name",
)

ID_RE = re.compile(ID_PATTERN)


def _is_link(value: Any) -> bool:
    return isinstance(value, list) and len(value) == 2 and isinstance(value[0], str)


def _trace_prompt_target(
    workflow: dict[str, Any],
    start_ref: Any,
    visited: set[str] | None = None,
) -> dict[str, str] | None:
    """Walk upstream through conditioning links to find a text prompt node."""
    if not _is_link(start_ref):
        return None
    node_id = start_ref[0]
    seen = visited if visited is not None else set()
    if node_id in seen or node_id not in workflow:
        return None
    seen.add(node_id)

    node = workflow[node_id]
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs")
    if not isinstance(inputs, dict):
        return None

    for key in PROMPT_INPUT_KEYS:
        if isinstance(inputs.get(key), str):
            return {"node_id": node_id, "input_key": key}

    for nested_key in ("conditioning", "positive", "negative", "guider"):
        if nested_key in inputs:
            found = _trace_prompt_target(workflow, inputs[nested_key], seen)
            if found:
                return found

    for value in inputs.values():
        if _is_link(value):
            found = _trace_prompt_target(workflow, value, seen)
            if found:
                return found
    return None


def _detect_mapping(workflow: dict[str, Any]) -> dict[str, Any]:
    """Heuristically infer prompt, sampler, latent size, and output mappings."""
    mapping: dict[str, Any] = {}

    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type") or "")
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}

        if class_type in SAMPLER_CLASSES:
            if "positive_prompt" not in mapping and "positive" in inputs:
                pos = _trace_prompt_target(workflow, inputs["positive"])
                if pos:
                    mapping["positive_prompt"] = pos
            if "negative_prompt" not in mapping and "negative" in inputs:
                neg = _trace_prompt_target(workflow, inputs["negative"])
                if neg:
                    mapping["negative_prompt"] = neg
            for seed_key in ("seed", "noise_seed"):
                if "seed" not in mapping and seed_key in inputs and not _is_link(inputs[seed_key]):
                    mapping["seed"] = {"node_id": node_id, "input_key": seed_key}
            for scalar_key in ("steps", "cfg"):
                if scalar_key not in mapping and scalar_key in inputs and not _is_link(inputs[scalar_key]):
                    mapping[scalar_key] = {"node_id": node_id, "input_key": scalar_key}

        if class_type in LATENT_CLASSES or (class_type.startswith("Empty") and "Latent" in class_type):
            for dim_key in ("width", "height"):
                if dim_key not in mapping and dim_key in inputs and not _is_link(inputs[dim_key]):
                    mapping[dim_key] = {"node_id": node_id, "input_key": dim_key}

        if class_type == "SaveImage" and "output_node_id" not in mapping:
            mapping["output_node_id"] = node_id

    # Custom-sampler graphs keep these on their own nodes (RandomNoise, BasicScheduler, CFGGuider).
    for node_id, node in workflow.items():
        inputs = node.get("inputs") if isinstance(node, dict) and isinstance(node.get("inputs"), dict) else {}
        for field, keys in (("seed", ("noise_seed", "seed")), ("steps", ("steps",)), ("cfg", ("cfg",))):
            key = next((k for k in keys if k in inputs and not _is_link(inputs[k])), None)
            if field not in mapping and key:
                mapping[field] = {"node_id": node_id, "input_key": key}

    if "positive_prompt" not in mapping:
        for node_id, node in workflow.items():
            if not isinstance(node, dict):
                continue
            inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
            title = str((node.get("_meta") or {}).get("title") or "").lower()
            for key in PROMPT_INPUT_KEYS:
                if isinstance(inputs.get(key), str):
                    if "negative" in title and "negative_prompt" not in mapping:
                        mapping["negative_prompt"] = {"node_id": node_id, "input_key": key}
                    elif "positive_prompt" not in mapping:
                        mapping["positive_prompt"] = {"node_id": node_id, "input_key": key}
                    break

    # A zeroed-out negative traces back to the positive prompt; writing the negative there would replace it.
    if mapping.get("negative_prompt") == mapping.get("positive_prompt"):
        mapping.pop("negative_prompt", None)

    if "output_node_id" not in mapping:
        for node_id, node in workflow.items():
            if isinstance(node, dict) and str(node.get("class_type") or "") in OUTPUT_CLASSES:
                mapping["output_node_id"] = node_id
                break

    return mapping


def _value_type(value: Any) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, str):
        return "string"
    if value is None:
        return "null"
    return type(value).__name__


def _detect_loaders(workflow: dict[str, Any]) -> list[str]:
    """Return unique model/weight filenames referenced by loader nodes in the workflow."""
    seen: set[str] = set()
    filenames: list[str] = []
    for node in workflow.values():
        if not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type") or "")
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        keys: tuple[str, ...] = ()
        if class_type in LOADERS:
            keys = (LOADERS[class_type][1],)
        elif class_type in EXTRA_LOADER_KEYS:
            keys = EXTRA_LOADER_KEYS[class_type]
        elif "loader" in class_type.lower() or "gguf" in class_type.lower():
            keys = KNOWN_LOADER_INPUT_KEYS
        for key in keys:
            val = inputs.get(key)
            if isinstance(val, str) and val.strip() and val not in seen:
                seen.add(val)
                filenames.append(val)
    return filenames


def _parse_workflow_dict(raw_json: str | dict[str, Any]) -> dict[str, Any]:
    """Parse and validate a ComfyUI API-format workflow dictionary."""
    if isinstance(raw_json, str):
        try:
            data = json.loads(raw_json)
        except json.JSONDecodeError as exc:
            raise ApiError("bad_params", f"Workflow is not valid JSON: {exc}") from exc
    else:
        data = raw_json

    if not isinstance(data, dict):
        raise ApiError("bad_params", "Workflow must be a JSON object.")

    if _is_ui_workspace_format(data):
        raise ApiError(
            "bad_params",
            "This file looks like ComfyUI UI workspace JSON, not API Format. "
            "Enable 'Dev mode Options' in ComfyUI Settings and use 'Save (API Format)'.",
        )

    if not data:
        raise ApiError("bad_params", "Workflow is empty.")

    for node_id, node in data.items():
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str) or not node["class_type"].strip():
            raise ApiError(
                "bad_params",
                f"Node '{node_id}' is not a valid ComfyUI API node (missing class_type).",
            )
        if "inputs" in node and not isinstance(node["inputs"], dict):
            raise ApiError("bad_params", f"Node '{node_id}' has invalid inputs (expected an object).")

    return data


def _mapped_scalar(workflow: dict[str, Any], mapping: dict[str, Any], field: str) -> Any:
    target = mapping.get(field)
    if not isinstance(target, dict):
        return None
    node = workflow.get(target.get("node_id"))
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs")
    if not isinstance(inputs, dict):
        return None
    value = inputs.get(target.get("input_key"))
    return None if _is_link(value) else value


def _number(val: Any) -> int | float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    return val


def inspect_payload(raw_json: str | dict[str, Any]) -> dict[str, Any]:
    """Inspect a ComfyUI API-format workflow and suggest mappings, defaults, and loader files."""
    workflow = _parse_workflow_dict(raw_json)
    nodes: list[dict[str, Any]] = []
    for node_id, node in workflow.items():
        meta = node.get("_meta") if isinstance(node.get("_meta"), dict) else {}
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        editable_inputs = [
            {"key": key, "value": value, "type": _value_type(value)}
            for key, value in inputs.items()
            if not _is_link(value) and (value is None or isinstance(value, (bool, int, float, str)))
        ]
        nodes.append(
            {
                "id": str(node_id),
                "class_type": str(node.get("class_type") or ""),
                "title": str(meta.get("title") or ""),
                "editable_inputs": editable_inputs,
            }
        )

    suggested_mapping = _detect_mapping(workflow)
    loaders = _detect_loaders(workflow)

    raw_steps = _number(_mapped_scalar(workflow, suggested_mapping, "steps"))
    raw_cfg = _number(_mapped_scalar(workflow, suggested_mapping, "cfg"))
    raw_w = _number(_mapped_scalar(workflow, suggested_mapping, "width"))
    raw_h = _number(_mapped_scalar(workflow, suggested_mapping, "height"))

    default_steps = int(raw_steps) if raw_steps is not None and int(raw_steps) >= 1 else None
    default_cfg = round(float(raw_cfg), 2) if raw_cfg is not None and float(raw_cfg) >= 0 else None
    default_w = int(raw_w) if raw_w is not None and int(raw_w) >= 64 else 1024
    default_h = int(raw_h) if raw_h is not None and int(raw_h) >= 64 else 1024

    default_name = ""
    if loaders:
        stem = Path(loaders[0]).stem
        default_name = re.sub(r"[_-]+", " ", stem).strip()

    return {
        "workflow": workflow,
        "nodes": nodes,
        "suggested_mapping": suggested_mapping,
        "suggested_defaults": {
            "name": default_name,
            "steps": default_steps,
            "cfg": default_cfg,
            "width": default_w,
            "height": default_h,
            "supports_negative": "negative_prompt" in suggested_mapping,
            "supports_seed": "seed" in suggested_mapping,
        },
        "loaders": loaders,
    }


def _validate_mapping_targets(workflow: dict[str, Any], mapping: WorkflowMapping) -> None:
    """Verify every node_id and input_key referenced by mapping actually exists in workflow."""
    targets = (
        ("positive_prompt", mapping.positive_prompt),
        ("negative_prompt", mapping.negative_prompt),
        ("seed", mapping.seed),
        ("steps", mapping.steps),
        ("cfg", mapping.cfg),
        ("width", mapping.width),
        ("height", mapping.height),
    )
    for field_name, target in targets:
        if target is None:
            continue
        node = workflow.get(target.node_id)
        if not isinstance(node, dict):
            raise ApiError("bad_params", f"Mapping '{field_name}' references missing node '{target.node_id}'.")
        inputs = node.get("inputs")
        if not isinstance(inputs, dict) or target.input_key not in inputs:
            raise ApiError(
                "bad_params",
                f"Node '{target.node_id}' for '{field_name}' has no input '{target.input_key}'.",
            )
    if mapping.output_node_id is not None and mapping.output_node_id not in workflow:
        raise ApiError("bad_params", f"Mapping 'output_node_id' references missing node '{mapping.output_node_id}'.")


def _shape_size(area: int, rw: float, rh: float, *, multiple_of: int, min_side: int) -> tuple[int, int]:
    scale = math.sqrt(area / (rw * rh))
    w = max(min_side, round(rw * scale / multiple_of) * multiple_of)
    h = max(min_side, round(rh * scale / multiple_of) * multiple_of)
    return int(w), int(h)


class UserWorkflows:
    """User-imported ComfyUI workflows persisted in `<app data>/workflows/` and `<app data>/user-workflows/`."""

    def __init__(
        self,
        engine_file: Path | None,
        models: dict[str, CatalogModel],
        builtin_workflows_dir: Path | None = None,
    ) -> None:
        self.workflows_dir = engine_file.parent / "workflows" if engine_file else None
        self.models_dir = engine_file.parent / "user-workflows" if engine_file else None
        self.models = models
        self.builtin_workflows_dir = builtin_workflows_dir
        self.ids: set[str] = set()
        self._load()

    def _load(self) -> None:
        if self.models_dir is None or not self.models_dir.is_dir():
            return
        for path in sorted(self.models_dir.glob("*.json")):
            try:
                model = CatalogModel.model_validate_json(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                logger.warning("Ignoring invalid user workflow model %s: %s", path.name, exc)
                continue
            if model.id != path.stem:
                logger.warning("Ignoring user workflow %s: id '%s' does not match filename.", path.name, model.id)
                continue
            if model.id in self.models and model.id not in self.ids:
                logger.warning("Ignoring user workflow %s: conflicts with existing model id.", model.id)
                continue
            if self.workflows_dir is not None:
                wf_file = self.workflows_dir / f"{model.workflow}.json"
                map_file = self.workflows_dir / f"{model.workflow}.mapping.json"
                if not wf_file.is_file() or not map_file.is_file():
                    logger.warning("Ignoring user workflow %s: missing workflow or mapping file.", model.id)
                    continue
            self.models[model.id] = model
            self.ids.add(model.id)

    def save(
        self,
        *,
        model_id: str,
        name: str,
        workflow: dict[str, Any] | str,
        mapping: dict[str, Any] | WorkflowMapping,
        description: str = "",
        categories: list[Category] | None = None,
        steps: int | None = None,
        cfg: float | None = None,
        width: int = 1024,
        height: int = 1024,
    ) -> CatalogModel:
        if self.workflows_dir is None or self.models_dir is None:
            raise ApiError("bad_params", "User workflow storage isn't configured.")

        if not ID_RE.match(model_id) or not WORKFLOW_NAME_PATTERN.match(model_id):
            raise ApiError(
                "bad_params",
                "Workflow id must start with a lowercase letter or digit and use only lowercase letters, digits, '-' or '_'.",
            )
        if model_id in self.models and model_id not in self.ids:
            raise ApiError("bad_params", f"'{model_id}' is already a built-in or existing model.")
        if self.builtin_workflows_dir is not None and (self.builtin_workflows_dir / f"{model_id}.json").is_file():
            raise ApiError("bad_params", f"'{model_id}' conflicts with a built-in workflow name.")

        clean_name = name.strip()
        if not clean_name:
            raise ApiError("bad_params", "Model name is required.")

        parsed_workflow = _parse_workflow_dict(workflow)
        try:
            parsed_mapping = (
                mapping if isinstance(mapping, WorkflowMapping) else WorkflowMapping.model_validate(mapping)
            )
        except ValidationError as exc:
            raise ApiError("bad_params", f"Invalid workflow mapping: {exc}") from exc

        _validate_mapping_targets(parsed_workflow, parsed_mapping)

        if width < 64 or height < 64 or width % 8 or height % 8:
            raise ApiError("bad_params", "Default width and height must be at least 64 and multiples of 8.")

        min_side = min(256, width, height)
        area = width * height
        default_shape = "square" if width == height else ("portrait" if height > width else "landscape")
        sizes: dict[str, tuple[int, int]] = {
            "square": _shape_size(area, 1, 1, multiple_of=8, min_side=min_side),
            "portrait": _shape_size(area, 3, 4, multiple_of=8, min_side=min_side),
            "landscape": _shape_size(area, 4, 3, multiple_of=8, min_side=min_side),
            "phone": _shape_size(area, 9, 19.5, multiple_of=8, min_side=min_side),
        }
        sizes[default_shape] = (width, height)
        max_pixels = max(2097152, width * height * 2, *(w * h for w, h in sizes.values()))

        if steps is not None and steps < 1:
            raise ApiError("bad_params", "Default steps must be at least 1.")
        if cfg is not None and cfg < 0:
            raise ApiError("bad_params", "Default CFG must be 0 or greater.")

        steps_limits: tuple[int, int] | None = None
        quality_presets: dict[str, dict[str, Any]] = {}
        if steps is not None:
            steps_max = max(100, steps * 2)
            steps_limits = (1, steps_max)
            quality_presets = {
                "fast": {"steps": max(1, min(steps_max, round(steps * 0.6)))},
                "standard": {"steps": steps},
                "best": {"steps": max(1, min(steps_max, round(steps * 1.4)))},
            }

        cfg_limits: tuple[float, float] | None = None
        if cfg is not None:
            cfg_limits = (0.0, max(20.0, round(float(cfg) * 2, 1)))

        try:
            model = CatalogModel.model_validate(
                {
                    "id": model_id,
                    "name": clean_name,
                    "family": "custom",
                    "description": description.strip(),
                    "categories": categories or [],
                    "provider": "comfyui",
                    "quality_rank": 0,
                    "workflow": model_id,
                    "variants": [],
                    "defaults": {
                        "shape": default_shape,
                        "steps": steps,
                        "cfg": cfg,
                    },
                    "quality": quality_presets,
                    "limits": {
                        "sizes": sizes,
                        "custom_size": True,
                        "multiple_of": 8,
                        "min_side": min_side,
                        "max_pixels": max_pixels,
                        "steps": steps_limits,
                        "cfg": cfg_limits,
                        "n_max": 1,
                        "supports_negative": bool(parsed_mapping.negative_prompt),
                        "supports_seed": bool(parsed_mapping.seed),
                    },
                }
            )
        except ValidationError as exc:
            raise ApiError("bad_params", f"Invalid workflow model settings: {exc}") from exc

        self.workflows_dir.mkdir(parents=True, exist_ok=True)
        self.models_dir.mkdir(parents=True, exist_ok=True)
        (self.workflows_dir / f"{model_id}.json").write_text(
            json.dumps(parsed_workflow, indent=2) + "\n", encoding="utf-8"
        )
        (self.workflows_dir / f"{model_id}.mapping.json").write_text(
            parsed_mapping.model_dump_json(indent=2, exclude_none=True) + "\n", encoding="utf-8"
        )
        (self.models_dir / f"{model_id}.json").write_text(
            model.model_dump_json(indent=2) + "\n", encoding="utf-8"
        )
        self.models[model.id] = model
        self.ids.add(model.id)
        return model

    def remove(self, model_id: str) -> bool:
        if model_id not in self.ids:
            return False
        if self.models_dir is not None:
            (self.models_dir / f"{model_id}.json").unlink(missing_ok=True)
        if self.workflows_dir is not None:
            (self.workflows_dir / f"{model_id}.json").unlink(missing_ok=True)
            (self.workflows_dir / f"{model_id}.mapping.json").unlink(missing_ok=True)
        self.ids.discard(model_id)
        self.models.pop(model_id, None)
        return True


def local_model_row(model: CatalogModel, s_per_image: float | None = None) -> dict[str, Any]:
    """Format an imported workflow CatalogModel for `/api/v1/local-models`."""
    return {
        "id": model.id,
        "name": model.name,
        "license": model.license.model_dump() if model.license else None,
        "fit": "great",
        "reason": "Imported ComfyUI workflow (uses files in ComfyUI).",
        "precision": "workflow",
        "min_vram_gb": 0,
        "bytes": 0,
        "installed": True,
        "quality_rank": model.quality_rank,
        "cost": 0,
        "s_per_image": s_per_image,
        "tier": "installed",
        "speed_note": None,
        "description": model.description,
        "categories": model.categories,
        "requires_hf_token": False,
        "imported_workflow": True,
        "user_added": True,
        "abilities": {
            "steps": model.defaults.steps,
            "negative": model.limits.supports_negative,
            "seed": model.limits.supports_seed,
            "custom_size": model.limits.custom_size,
            "max_pixels": model.limits.max_pixels,
        },
    }


workflow_import_router = APIRouter()


class InspectWorkflowRequest(BaseModel):
    workflow: dict[str, Any] | str


class ImportWorkflowRequest(BaseModel):
    id: str
    name: str
    description: str = ""
    categories: list[Category] = Field(default_factory=list)
    workflow: dict[str, Any] | str
    mapping: dict[str, Any]
    steps: int | None = None
    cfg: float | None = None
    width: int = 1024
    height: int = 1024


@workflow_import_router.post(
    "/api/v1/workflows/inspect",
    dependencies=[Depends(require_main_key), Depends(local_only)],
)
async def inspect_workflow_endpoint(body: InspectWorkflowRequest) -> dict[str, Any]:
    """Inspect an exported ComfyUI API-format workflow and suggest node mappings."""
    return inspect_payload(body.workflow)


@workflow_import_router.post(
    "/api/v1/workflows",
    status_code=201,
    dependencies=[Depends(require_main_key), Depends(local_only)],
)
async def create_workflow_endpoint(body: ImportWorkflowRequest, request: Request) -> dict[str, Any]:
    """Save an imported ComfyUI workflow, mapping, and CatalogModel."""
    model = request.app.state.user_workflows.save(
        model_id=body.id.strip(),
        name=body.name,
        description=body.description,
        categories=body.categories,
        workflow=body.workflow,
        mapping=body.mapping,
        steps=body.steps,
        cfg=body.cfg,
        width=body.width,
        height=body.height,
    )
    return {
        "id": model.id,
        "name": model.name,
        "workflow": model.workflow,
        "model": model.model_dump(mode="json"),
    }


@workflow_import_router.delete(
    "/api/v1/workflows/{model_id}",
    dependencies=[Depends(require_main_key), Depends(local_only)],
)
async def delete_workflow_endpoint(model_id: str, request: Request) -> dict[str, str]:
    """Remove a user-imported workflow model (leaves files inside ComfyUI untouched)."""
    engine = request.app.state.engine
    if engine.busy():
        raise ApiError("bad_params", "Images are being made. Delete the workflow when they finish.")
    if engine.model == model_id:
        try:
            await engine.unload()
        except ApiError:
            engine.reset()
    if not request.app.state.user_workflows.remove(model_id):
        raise ApiError("not_found", f"No imported workflow '{model_id}'.")
    return {"removed": model_id}
