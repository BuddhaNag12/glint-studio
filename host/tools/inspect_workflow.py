"""Inspect a ComfyUI API-format workflow JSON and generate a starter mapping file."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

try:
    from app.workflow_import import (
        LATENT_CLASSES,
        OUTPUT_CLASSES,
        PROMPT_INPUT_KEYS,
        SAMPLER_CLASSES,
        _detect_mapping,
        _is_link,
    )
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    sys.modules.pop("app", None)
    from app.workflow_import import (
        LATENT_CLASSES,
        OUTPUT_CLASSES,
        PROMPT_INPUT_KEYS,
        SAMPLER_CLASSES,
        _detect_mapping,
        _is_link,
    )


def inspect_workflow_file(workflow_path: Path, write_mapping: bool, force: bool) -> int:
    """Inspect workflow_path, print node details, and optionally write a mapping JSON."""
    if not workflow_path.is_file():
        print(f"Error: file not found: {workflow_path}", file=sys.stderr)
        return 1

    try:
        data = json.loads(workflow_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        print(f"Error: invalid JSON in {workflow_path}: {exc}", file=sys.stderr)
        return 1

    if not isinstance(data, dict) or (isinstance(data.get("nodes"), list) and isinstance(data.get("links"), list)):
        print(
            "Error: this file looks like ComfyUI UI workspace JSON, not API Format.\n"
            "Enable 'Dev mode Options' in ComfyUI Settings and click 'Save (API Format)'.",
            file=sys.stderr,
        )
        return 1

    print(f"Workflow nodes in {workflow_path}:")
    for node_id, node in data.items():
        if not isinstance(node, dict):
            continue
        class_type = node.get("class_type", "Unknown")
        title = (node.get("_meta") or {}).get("title", "")
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        scalars = {k: v for k, v in inputs.items() if not _is_link(v)}
        title_part = f" ({title})" if title else ""
        print(f"  [{node_id}] {class_type}{title_part} -> editable inputs: {list(scalars.keys())}")

    suggested = _detect_mapping(data)
    print("\nSuggested mapping:")
    print(json.dumps(suggested, indent=2))

    if write_mapping:
        mapping_path = workflow_path.with_suffix(".mapping.json")
        if mapping_path.exists() and not force:
            print(f"\nSkipped writing {mapping_path} (already exists; pass --force to overwrite).")
        else:
            mapping_path.write_text(json.dumps(suggested, indent=2) + "\n", encoding="utf-8")
            print(f"\nWrote mapping to {mapping_path}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Inspect an exported ComfyUI API-format workflow JSON and generate a mapping file."
    )
    parser.add_argument("workflow_path", type=Path, help="Path to exported ComfyUI API-format JSON.")
    parser.add_argument(
        "--no-write",
        action="store_true",
        help="Only print node details without writing <workflow>.mapping.json.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite an existing <workflow>.mapping.json file.",
    )
    args = parser.parse_args()
    return inspect_workflow_file(args.workflow_path, write_mapping=not args.no_write, force=args.force)


if __name__ == "__main__":
    raise SystemExit(main())
