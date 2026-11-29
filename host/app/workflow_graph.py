"""Read-only workflow inspection endpoint for the dashboard's workflow graph modal."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, Request

from app.auth import require_main_key
from app.errors import ApiError
from app.workflow import WorkflowNotFoundError, WorkflowValidationError, load_workflow_bundle

workflow_graph_router = APIRouter()


def _workflow_search_dirs(request: Request) -> list[Path]:
    """Ordered directories where a model's workflow bundle may live."""
    cfg = request.app.state.settings
    candidates: list[Path | None] = []
    comfy = getattr(request.app.state, "providers", {}).get("comfyui")
    if comfy is not None:
        candidates.append(getattr(comfy, "workflows_dir", None))
        candidates.extend(getattr(comfy, "extra_workflows_dirs", ()) or ())
    else:
        candidates.append(cfg.catalog_dir / "workflows")
        catalog = getattr(request.app.state, "catalog", None)
        if catalog is not None and getattr(catalog, "cache_dir", None):
            candidates.append(catalog.cache_dir / "workflows")
        templates = getattr(request.app.state, "templates", None)
        if templates is not None:
            candidates.append(getattr(templates, "workflows_dir", None))
    candidates.append(cfg.workflows_dir)

    seen: list[Path] = []
    for path in candidates:
        if path is not None and path not in seen:
            seen.append(path)
    return seen


@workflow_graph_router.get(
    "/api/v1/local-models/{model_id}/workflow",
    dependencies=[Depends(require_main_key)],
)
async def get_model_workflow(model_id: str, request: Request) -> dict:
    """Return the raw API-format ComfyUI workflow and host parameter mapping for a model."""
    model = request.app.state.models.get(model_id)
    if model is None or not model.workflow:
        raise ApiError("not_found", f"No workflow found for model '{model_id}'.")

    dirs = _workflow_search_dirs(request)
    here = next((d for d in dirs if (d / f"{model.workflow}.json").is_file()), None)
    if here is None:
        raise ApiError("not_found", f"Workflow '{model.workflow}' was not found on disk.")

    try:
        workflow_data, mapping = load_workflow_bundle(here, model.workflow)
    except WorkflowNotFoundError as exc:
        raise ApiError("not_found", str(exc)) from exc
    except WorkflowValidationError as exc:
        raise ApiError("workflow_failed", str(exc)) from exc

    return {
        "model_id": model.id,
        "name": model.name,
        "workflow_name": model.workflow,
        "workflow": workflow_data,
        "mapping": mapping.model_dump(exclude_none=True),
    }
