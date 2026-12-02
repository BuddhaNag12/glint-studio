"""Runs catalog models (and the user's own workflows) on a ComfyUI server."""

from __future__ import annotations

import base64
import binascii
import inspect
from collections.abc import Callable
from pathlib import Path
from typing import Any

from app.comfy_client import (
    ComfyClient,
    ComfyConnectionError,
    ComfyExecutionError,
    ComfyTimeoutError,
    NodeFn,
    PreviewFn,
    ProgressFn,
)
from app.errors import ApiError
from app.local_models import runnable_variant
from app.providers.base import ProviderRequest, ProviderResult
from app.schemas import GenerateRequest
from app.workflow import (
    WorkflowMapping,
    WorkflowNotFoundError,
    WorkflowValidationError,
    load_workflow_bundle,
    prepare_workflow,
    use_model_files,
)


class ComfyUIProvider:
    id = "comfyui"

    def __init__(
        self,
        client: ComfyClient,
        workflows_dir: Path,
        timeout_seconds: float,
        roots: Callable[[], list[Path]] = lambda: [],
        hardware: Callable[[], dict] = lambda: {"backend": "cpu", "vram_budget_gb": 0.0},
        extra_workflows_dirs: list[Path] = (),
        video_timeout_seconds: float | None = None,
    ) -> None:
        self.client = client
        self.workflows_dir = workflows_dir  # the catalog's workflow templates
        self.extra_workflows_dirs = [d for d in extra_workflows_dirs if d]  # online catalog, ComfyUI's templates
        self.timeout_seconds = timeout_seconds
        self.video_timeout_seconds = video_timeout_seconds if video_timeout_seconds is not None else max(timeout_seconds, 3600.0)
        self.roots = roots  # model folders, to find which variant is downloaded
        self.hardware = hardware  # the app's machine scan, to pick the variant that fits

    async def health(self) -> None:
        await self.system_stats()

    async def system_stats(self) -> dict:
        """ComfyUI's /system_stats: its devices with total and free VRAM."""
        try:
            return await self.client.check_health() or {}
        except ComfyConnectionError as exc:
            raise ApiError("engine_down", str(exc)) from exc

    async def generate(
        self,
        request: ProviderRequest,
        on_progress: ProgressFn | None = None,
        on_preview: PreviewFn | None = None,
        on_node: NodeFn | None = None,
    ) -> ProviderResult:
        p = request.params
        uploaded_init: str | None = None
        if request.init_image:
            raw_b64 = request.init_image.split(",", 1)[1] if "," in request.init_image and request.init_image.startswith("data:") else request.init_image
            try:
                raw_bytes = base64.b64decode(raw_b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ApiError("bad_params", "init_image must be valid base64 or a data URL.") from exc
            try:
                uploaded_init = await self.client.upload_image(raw_bytes)
            except ComfyConnectionError as exc:
                raise ApiError("engine_down", str(exc)) from exc
            except ComfyExecutionError as exc:
                raise ApiError("workflow_failed", str(exc)) from exc

        # model_construct: the composed prompt may pass GenerateRequest's 4000-char cap, and the
        # values were already checked against the model's limits.
        fields = GenerateRequest.model_construct(
            prompt=request.prompt.positive,
            negative_prompt=request.prompt.negative,
            width=p.width,
            height=p.height,
            steps=p.steps,
            cfg=p.cfg,
            frames=p.frames,
            fps=p.fps,
            init_image=uploaded_init,
            seed=request.seed,
        )
        try:
            name = request.model.workflow or ""
            # A built-in template wins over an online one of the same name.
            here = next((d for d in [self.workflows_dir, *self.extra_workflows_dirs] if (d / f"{name}.json").is_file()), self.workflows_dir)
            workflow, mapping = load_workflow_bundle(here, name)
            # The best downloaded variant that fits; none downloaded keeps the template's names (ComfyUI then
            # reports model_missing).
            variant = runnable_variant(self.hardware(), request.model, self.roots())
            if variant:
                use_model_files(workflow, [f.dest for f in variant.files])
            timeout = self.video_timeout_seconds if request.model.media_type == "video" else self.timeout_seconds
            return await self.run_workflow(workflow, mapping, fields, on_progress, on_preview, on_node, timeout_seconds=timeout)
        except (WorkflowNotFoundError, WorkflowValidationError) as exc:
            raise ApiError("workflow_failed", f"{request.model.name}: {exc}") from exc

    async def run_workflow(
        self,
        workflow: dict[str, Any],
        mapping: WorkflowMapping,
        fields: GenerateRequest,
        on_progress: ProgressFn | None = None,
        on_preview: PreviewFn | None = None,
        on_node: NodeFn | None = None,
        timeout_seconds: float | None = None,
    ) -> ProviderResult:
        """Fill and run any API-format workflow. Raises WorkflowValidationError when the mapping
        doesn't fit the workflow, so callers running a user's own workflow can report it as such."""
        payload, seed = prepare_workflow(workflow, mapping, fields)
        try:
            kwargs: dict[str, Any] = {
                "output_node_id": mapping.output_node_id,
                "timeout_seconds": timeout_seconds if timeout_seconds is not None else self.timeout_seconds,
                "on_progress": on_progress,
                "on_preview": on_preview,
            }
            sig = inspect.signature(self.client.generate_images)
            if "on_node" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                kwargs["on_node"] = on_node
            prompt_id, images = await self.client.generate_images(payload, **kwargs)
        except ComfyTimeoutError as exc:
            raise ApiError("timeout", str(exc)) from exc
        except ComfyConnectionError as exc:
            raise ApiError("engine_down", str(exc)) from exc
        except ComfyExecutionError as exc:
            # A loader node pointing at a model file ComfyUI doesn't have fails as "value_not_in_list".
            code = "model_missing" if "value_not_in_list" in str(exc) else "workflow_failed"
            raise ApiError(code, str(exc)) from exc
        return ProviderResult(images=images, seed=seed, job_ref=prompt_id)
