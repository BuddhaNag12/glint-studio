"""Search Hugging Face for text-to-image models from families Glint Studio already has a workflow for.

Picked models are saved as CatalogModel JSON files in `<app data>/user-models/` with exact byte sizes
and sha256 hashes from the Hugging Face tree API, so Downloads verifies them just like built-in models.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from pathlib import Path
from typing import Any

import httpx

from app import net
from app.catalog import CatalogModel, License
from app.errors import ApiError

logger = logging.getLogger(__name__)

GB = 1e9
SAFE_REPO = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
SAFE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.safetensors$")
COMMERCIAL_OK = {"apache-2.0", "mit", "bsd-3-clause", "openrail", "openrail++", "creativeml-openrail-m"}
MIN_CHECKPOINT_BYTES = 500_000_000  # avoid picking small auxiliary files when a full checkpoint exists
FEATURED_TTL = 600.0  # cache featured Hugging Face lookups for 10 minutes
FEATURED_REPOS = (
    "SG161222/RealVisXL_V5.0",
    "cagliostrolab/animagine-xl-3.1",
    "Kandoo/Juggernaut-XL-Ragnarok",
    "Lykon/dreamshaper-xl-v2-turbo",
)

# Built-in workflows in catalog/workflows/ that take a single CheckpointLoaderSimple .safetensors file.
FAMILIES: dict[str, dict[str, Any]] = {
    "sdxl": {
        "label": "SDXL",
        "workflow": "sdxl",
        "min_vram_gb": 8.0,
        "quality_rank": 65,
        "defaults": {"shape": "square", "steps": 25, "cfg": 7.0},
        "quality": {"fast": {"steps": 15}, "standard": {"steps": 25}, "best": {"steps": 35}},
        "limits": {
            "sizes": {"square": [1024, 1024], "portrait": [832, 1216], "landscape": [1216, 832], "phone": [624, 1344]},
            "custom_size": True,
            "multiple_of": 8,
            "max_pixels": 2097152,
            "steps": [1, 60],
            "cfg": [1.0, 15.0],
            "n_max": 1,
            "supports_negative": True,
            "supports_seed": True,
        },
    },
    "sd15-lcm": {
        "label": "SD 1.5 LCM",
        "workflow": "sd15-lcm",
        "min_vram_gb": 3.0,
        "quality_rank": 40,
        "defaults": {"shape": "square", "steps": 6, "cfg": 1.5},
        "quality": {"fast": {"steps": 4}, "standard": {"steps": 6}, "best": {"steps": 8}},
        "limits": {
            "sizes": {"square": [512, 512], "portrait": [512, 768], "landscape": [768, 512], "phone": [448, 896]},
            "custom_size": True,
            "multiple_of": 8,
            "max_pixels": 589824,
            "steps": [1, 12],
            "cfg": [1.0, 2.5],
            "n_max": 1,
            "supports_negative": True,
            "supports_seed": True,
        },
    },
    "sd15": {
        "label": "SD 1.5",
        "workflow": "sd15",
        "min_vram_gb": 4.0,
        "quality_rank": 45,
        "defaults": {"shape": "square", "steps": 20, "cfg": 7.0},
        "quality": {"fast": {"steps": 12}, "standard": {"steps": 20}, "best": {"steps": 30}},
        "limits": {
            "sizes": {"square": [512, 512], "portrait": [512, 768], "landscape": [768, 512], "phone": [448, 896]},
            "custom_size": True,
            "multiple_of": 8,
            "max_pixels": 589824,
            "steps": [1, 50],
            "cfg": [1.0, 15.0],
            "n_max": 1,
            "supports_negative": True,
            "supports_seed": True,
        },
    },
    "flux-schnell": {
        "label": "Flux.1 Schnell",
        "workflow": "flux-schnell",
        "min_vram_gb": 12.0,
        "quality_rank": 70,
        "defaults": {"shape": "square", "steps": 4, "cfg": 1.0},
        "quality": {"fast": {"steps": 2}, "standard": {"steps": 4}, "best": {"steps": 6}},
        "limits": {
            "sizes": {"square": [1024, 1024], "portrait": [832, 1248], "landscape": [1248, 832], "phone": [704, 1520]},
            "custom_size": True,
            "multiple_of": 16,
            "max_pixels": 2097152,
            "steps": [1, 20],
            "cfg": [1.0, 2.0],
            "n_max": 1,
            "supports_negative": False,
            "supports_seed": True,
        },
    },
    "flux-dev": {
        "label": "Flux.1 Dev",
        "workflow": "flux-dev",
        "min_vram_gb": 16.0,
        "quality_rank": 85,
        "defaults": {"shape": "square", "steps": 20, "cfg": 1.0},
        "quality": {"fast": {"steps": 12}, "standard": {"steps": 20}, "best": {"steps": 28}},
        "limits": {
            "sizes": {"square": [1024, 1024], "portrait": [832, 1248], "landscape": [1248, 832], "phone": [704, 1520]},
            "custom_size": True,
            "multiple_of": 16,
            "max_pixels": 2097152,
            "steps": [1, 50],
            "cfg": [1.0, 2.0],
            "n_max": 1,
            "supports_negative": False,
            "supports_seed": True,
        },
    },
}


def _hf_base(settings: net.DownloadSettings) -> str:
    return (settings.hf_endpoint or net.HF).rstrip("/")


def _hf_headers(hf_token: str) -> dict[str, str]:
    token = hf_token.strip()
    return {"Authorization": f"Bearer {token}"} if token else {}


def detect_family(meta: dict[str, Any]) -> str | None:
    """Identify which built-in single-checkpoint workflow matches a Hugging Face model repo."""
    tags = [str(t).lower() for t in (meta.get("tags") or [])]
    card = meta.get("cardData") if isinstance(meta.get("cardData"), dict) else {}
    base = card.get("base_model")
    bases = [str(b).lower() for b in (base if isinstance(base, list) else ([base] if base else []))]
    blob = " ".join([str(meta.get("id", "")).lower(), *tags, *bases])

    if "flux.1-schnell" in blob or "flux1-schnell" in blob or "flux-schnell" in blob:
        return "flux-schnell"
    if "flux.1-dev" in blob or "flux1-dev" in blob or "flux-dev" in blob or "diffusers:fluxpipeline" in tags:
        return "flux-dev"
    if (
        "diffusers:stable-diffusion-xl-pipeline" in tags
        or "diffusers:stablediffusionxlpipeline" in tags
        or "stable-diffusion-xl" in blob
        or "sdxl" in tags
        or any("stable-diffusion-xl" in b for b in bases)
    ):
        return "sdxl"
    if (
        "diffusers:stablediffusionpipeline" in tags
        or "stable-diffusion-v1-5" in blob
        or "sd-1.5" in tags
        or "sd15" in tags
    ):
        return "sd15-lcm" if "lcm" in blob else "sd15"
    return None


def parse_license(meta: dict[str, Any], repo: str) -> License:
    card = meta.get("cardData") if isinstance(meta.get("cardData"), dict) else {}
    tags = [str(t) for t in (meta.get("tags") or [])]
    name = card.get("license_name") or card.get("license")
    if isinstance(name, list):
        name = name[0] if name else None
    if not name:
        name = next((t.split(":", 1)[1] for t in tags if t.lower().startswith("license:")), "unknown")
    name = str(name)
    return License(
        name=name,
        url=str(card.get("license_link") or f"https://huggingface.co/{repo}"),
        commercial_ok=name.lower() in COMMERCIAL_OK,
    )


def _precision_for(filename: str, family: str) -> str:
    low = filename.lower()
    if "fp8" in low:
        return "fp8"
    if "bf16" in low:
        return "bf16"
    if "fp16" in low:
        return "fp16"
    return "fp8" if family.startswith("flux") else "fp16"


def _min_vram(family: str, precision: str, file_bytes: int) -> float:
    base = FAMILIES[family]["min_vram_gb"]
    if precision == "fp8":
        return min(base, max(round(file_bytes / GB * 1.15, 1), 4.0))
    if family.startswith("flux") and precision != "fp8":
        return max(base, 24.0)
    return base


def pick_checkpoint(tree: list[dict[str, Any]]) -> tuple[str, int, str] | None:
    """Pick the main root `.safetensors` LFS file from a repo tree listing."""
    candidates = [
        (item["path"], int(item["lfs"]["size"]), str(item["lfs"]["oid"]))
        for item in tree
        if isinstance(item, dict)
        and isinstance(item.get("path"), str)
        and SAFE_FILE.match(item["path"])
        and isinstance(item.get("lfs"), dict)
        and item["lfs"].get("size")
        and item["lfs"].get("oid")
    ]
    if not candidates:
        return None
    full = [c for c in candidates if c[1] >= MIN_CHECKPOINT_BYTES]
    pool = full or candidates
    # Prefer standard fp16/bf16 over quantized only if user has choice; otherwise largest full checkpoint.
    return max(pool, key=lambda c: (0 if "fp8" in c[0].lower() else 1, c[1]))


def model_id_for(repo: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", repo.lower()).strip("-")
    return f"hf-{slug}"


def build_catalog_model(
    meta: dict[str, Any],
    repo: str,
    family: str,
    file_name: str,
    size_bytes: int,
    sha256: str,
    base_url: str = net.HF.rstrip("/"),
) -> CatalogModel:
    spec = FAMILIES[family]
    precision = _precision_for(file_name, family)
    lic = parse_license(meta, repo)
    title = repo.split("/", 1)[1].replace("-", " ").replace("_", " ")
    return CatalogModel.model_validate(
        {
            "id": model_id_for(repo),
            "name": title,
            "family": family,
            "description": f"Added from Hugging Face ({repo}), {spec['label']} family.",
            "categories": ["photo", "art"],
            "provider": "comfyui",
            "license": lic.model_dump(),
            "quality_rank": spec["quality_rank"],
            "workflow": spec["workflow"],
            "requires_hf_token": bool(meta.get("gated")),
            "variants": [
                {
                    "precision": precision,
                    "min_vram_gb": _min_vram(family, precision, size_bytes),
                    "files": [
                        {
                            "url": f"{base_url}/{repo}/resolve/main/{file_name}",
                            "sha256": sha256,
                            "bytes": size_bytes,
                            "dest": f"checkpoints/{file_name}",
                        }
                    ],
                }
            ],
            "defaults": spec["defaults"],
            "quality": spec["quality"],
            "limits": spec["limits"],
        }
    )


async def _inspect_repo(
    meta: dict[str, Any],
    base: str,
    client: httpx.AsyncClient,
    headers: dict[str, str],
    sem: asyncio.Semaphore,
    added_ids: set[str],
    existing_ids: set[str],
) -> dict[str, Any] | None:
    repo = str(meta.get("id") or "")
    if not SAFE_REPO.match(repo):
        return None
    family = detect_family(meta)
    lic = parse_license(meta, repo)
    siblings = meta.get("siblings") or []
    has_root_st = any(
        isinstance(s, dict) and SAFE_FILE.match(str(s.get("rfilename") or "")) for s in siblings
    )
    model_id = model_id_for(repo)
    base_row: dict[str, Any] = {
        "repo": repo,
        "name": repo.split("/", 1)[1],
        "author": repo.split("/", 1)[0],
        "downloads": int(meta.get("downloads") or 0),
        "family": family,
        "family_label": FAMILIES[family]["label"] if family else None,
        "license": lic.model_dump(),
        "gated": bool(meta.get("gated")),
        "model_id": model_id,
        "added": model_id in added_ids or model_id in existing_ids,
    }
    if family is None:
        return {
            **base_row,
            "supported": False,
            "reason": "Unknown model family — needs a custom ComfyUI workflow (Workflow Import).",
            "file_name": None,
            "bytes": None,
            "precision": None,
        }
    if not has_root_st:
        return {
            **base_row,
            "supported": False,
            "reason": "No single-file .safetensors checkpoint in this repo.",
            "file_name": None,
            "bytes": None,
            "precision": None,
        }
    async with sem:
        try:
            t_res = await client.get(f"{base}/api/models/{repo}/tree/main", headers=headers, timeout=15.0)
            t_res.raise_for_status()
            picked = pick_checkpoint(t_res.json())
        except (httpx.HTTPError, ValueError):
            picked = None
    if picked is None:
        return {
            **base_row,
            "supported": False,
            "reason": "Couldn't read a verifiable checkpoint file from this repo.",
            "file_name": None,
            "bytes": None,
            "precision": None,
        }
    file_name, size_bytes, _sha = picked
    return {
        **base_row,
        "supported": True,
        "reason": None,
        "file_name": file_name,
        "bytes": size_bytes,
        "precision": _precision_for(file_name, family),
    }


async def featured(
    client: httpx.AsyncClient,
    settings: net.DownloadSettings,
    hf_token: str,
    added_ids: set[str],
    existing_ids: set[str],
    cache: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Default curated compatible Hugging Face checkpoints shown before the user types a search."""
    base = _hf_base(settings)
    now = time.time()
    cached = cache.get(base) if cache is not None else None
    if cached and now - cached["at"] < FEATURED_TTL:
        return [{**r, "added": r["model_id"] in added_ids or r["model_id"] in existing_ids} for r in cached["rows"]]

    headers = _hf_headers(hf_token)
    sem = asyncio.Semaphore(4)

    async def load_one(repo: str) -> dict[str, Any] | None:
        async with sem:
            try:
                res = await client.get(f"{base}/api/models/{repo}", headers=headers, timeout=15.0)
                res.raise_for_status()
                meta = res.json()
            except (httpx.HTTPError, ValueError):
                return None
        if not isinstance(meta, dict):
            return None
        row = await _inspect_repo(meta, base, client, headers, sem, added_ids, existing_ids)
        return row if row and row.get("supported") else None

    rows = [r for r in await asyncio.gather(*(load_one(repo) for repo in FEATURED_REPOS)) if r is not None]
    if rows and cache is not None:
        cache[base] = {"at": now, "rows": rows}
    return rows


async def search(
    query: str,
    client: httpx.AsyncClient,
    settings: net.DownloadSettings,
    hf_token: str,
    added_ids: set[str],
    existing_ids: set[str],
    cache: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    q = query.strip()
    if not q:
        return await featured(client, settings, hf_token, added_ids, existing_ids, cache)
    base = _hf_base(settings)
    headers = _hf_headers(hf_token)
    try:
        res = await client.get(
            f"{base}/api/models",
            params={
                "search": q,
                "pipeline_tag": "text-to-image",
                "filter": "safetensors",
                "sort": "downloads",
                "direction": "-1",
                "limit": 12,
                "full": "true",
            },
            headers=headers,
            timeout=20.0,
        )
        res.raise_for_status()
        items = res.json()
    except httpx.HTTPStatusError as exc:
        raise ApiError("provider_down", f"Hugging Face answered {exc.response.status_code}.") from exc
    except httpx.TransportError as exc:
        raise ApiError("provider_down", f"Couldn't reach Hugging Face: {exc}") from exc

    sem = asyncio.Semaphore(4)
    rows = await asyncio.gather(
        *(_inspect_repo(m, base, client, headers, sem, added_ids, existing_ids) for m in items if isinstance(m, dict))
    )
    return [r for r in rows if r is not None]


class UserModels:
    """User-added catalog entries from Hugging Face search, stored in `<app data>/user-models/`."""

    def __init__(self, engine_file: Path | None, models: dict[str, CatalogModel]) -> None:
        self.dir = engine_file.parent / "user-models" if engine_file else None
        self.models = models
        self.ids: set[str] = set()
        self._load()

    def _load(self) -> None:
        if self.dir is None or not self.dir.is_dir():
            return
        for path in sorted(self.dir.glob("*.json")):
            try:
                model = CatalogModel.model_validate_json(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                logger.warning("Ignoring invalid user model %s: %s", path.name, exc)
                continue
            if model.id in self.models:
                continue
            self.models[model.id] = model
            self.ids.add(model.id)

    async def add(
        self,
        repo: str,
        file_name: str | None,
        client: httpx.AsyncClient,
        settings: net.DownloadSettings,
        hf_token: str,
    ) -> CatalogModel:
        if self.dir is None:
            raise ApiError("bad_params", "User model storage isn't configured.")
        if not SAFE_REPO.match(repo):
            raise ApiError("bad_params", "Invalid Hugging Face repository name.")
        if file_name is not None and not SAFE_FILE.match(file_name):
            raise ApiError("bad_params", "Invalid checkpoint file name.")
        base = _hf_base(settings)
        headers = _hf_headers(hf_token)
        try:
            meta_res, tree_res = await asyncio.gather(
                client.get(f"{base}/api/models/{repo}", headers=headers, timeout=20.0),
                client.get(f"{base}/api/models/{repo}/tree/main", headers=headers, timeout=20.0),
            )
            meta_res.raise_for_status()
            tree_res.raise_for_status()
            meta = meta_res.json()
            tree = tree_res.json()
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            if code in (401, 403):
                raise ApiError("provider_auth", "Hugging Face requires a token with access to this repository.") from exc
            if code == 404:
                raise ApiError("not_found", f"Repository '{repo}' was not found on Hugging Face.") from exc
            raise ApiError("provider_down", f"Hugging Face answered {code}.") from exc
        except httpx.TransportError as exc:
            raise ApiError("provider_down", f"Couldn't reach Hugging Face: {exc}") from exc

        family = detect_family(meta)
        if family is None:
            raise ApiError("bad_params", "Unknown model family — import a ComfyUI workflow for it instead.")
        if file_name:
            match = next(
                (
                    (i["path"], int(i["lfs"]["size"]), str(i["lfs"]["oid"]))
                    for i in tree
                    if isinstance(i, dict)
                    and i.get("path") == file_name
                    and isinstance(i.get("lfs"), dict)
                    and i["lfs"].get("size")
                    and i["lfs"].get("oid")
                ),
                None,
            )
            if match is None:
                raise ApiError("not_found", f"'{file_name}' wasn't found as an LFS checkpoint in '{repo}'.")
        else:
            match = pick_checkpoint(tree)
            if match is None:
                raise ApiError("bad_params", f"No single-file .safetensors checkpoint found in '{repo}'.")

        picked_file, size_bytes, sha256 = match
        # Always store canonical https://huggingface.co/... URL in the saved catalog entry so
        # Downloads applies net.file_url(url, settings) at download time (mirror/ModelScope switches stay live).
        model = build_catalog_model(meta, repo, family, picked_file, size_bytes, sha256)
        if model.id in self.models and model.id not in self.ids:
            raise ApiError("bad_params", f"'{model.id}' is already a built-in model.")

        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / f"{model.id}.json").write_text(model.model_dump_json(indent=2), encoding="utf-8")
        self.models[model.id] = model
        self.ids.add(model.id)
        return model

    def remove(self, model_id: str) -> bool:
        if self.dir is None or model_id not in self.ids:
            return False
        (self.dir / f"{model_id}.json").unlink(missing_ok=True)
        self.ids.discard(model_id)
        self.models.pop(model_id, None)
        return True
