"""Persistent chat history for Generate, stored in SQLite next to stats.db.

Keeping chats on the host lets both the desktop dashboard and the paired phone page (/m) share the
same conversations, search them, and rename or delete them across restarts.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import sqlite3
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from app.auth import require_api_key
from app.comfy_client import _infer_image_from_bytes, infer_mime_and_ext
from app.errors import ApiError
from app.jobs import Job

logger = logging.getLogger(__name__)

SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


def _check_id(value: str, label: str = "id") -> str:
    if not SAFE_ID.match(value):
        raise ApiError("bad_params", f"Invalid {label}.")
    return value


class Chats:
    def __init__(self, db_path: Path | None, images_dir: Path | None = None) -> None:
        if db_path is not None:
            db_path.parent.mkdir(parents=True, exist_ok=True)
        self.images_dir = images_dir
        self._mem_images: dict[str, bytes] = {}
        self.db = sqlite3.connect(str(db_path) if db_path else ":memory:", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS chats ("
            "id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',"
            " created REAL NOT NULL, updated REAL NOT NULL)"
        )
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS turns ("
            "id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, seq INTEGER NOT NULL,"
            " created REAL NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL,"
            " model TEXT NOT NULL, model_name TEXT NOT NULL, style TEXT NOT NULL DEFAULT '',"
            " style_name TEXT NOT NULL DEFAULT '', shape TEXT NOT NULL DEFAULT '',"
            " w INTEGER NOT NULL, h INTEGER NOT NULL, body_json TEXT NOT NULL,"
            " seed INTEGER, steps INTEGER, elapsed_ms INTEGER, error_json TEXT, image_file TEXT)"
        )
        self.db.execute("CREATE INDEX IF NOT EXISTS idx_turns_chat ON turns (chat_id, seq, created)")
        self.db.commit()

    def _write_image(self, turn_id: str, raw: bytes, ext: str | None = None) -> str:
        resolved_ext = ext or (_infer_image_from_bytes(raw) or ("image/png", ".png"))[1]
        name = f"{turn_id}{resolved_ext}"
        if self.images_dir is not None:
            self.images_dir.mkdir(parents=True, exist_ok=True)
            (self.images_dir / name).write_bytes(raw)
        else:
            self._mem_images[name] = raw
        return name

    def _read_image(self, image_file: str | None) -> bytes | None:
        if not image_file:
            return None
        name = Path(image_file).name
        if self.images_dir is not None:
            path = self.images_dir / name
            try:
                return path.read_bytes() if path.is_file() else None
            except OSError:
                return None
        return self._mem_images.get(name)

    def _unlink_image(self, image_file: str | None) -> None:
        if not image_file:
            return
        name = Path(image_file).name
        if self.images_dir is not None:
            try:
                (self.images_dir / name).unlink(missing_ok=True)
            except OSError:
                pass
        else:
            self._mem_images.pop(name, None)

    def list_chats(self, q: str = "") -> list[dict[str, Any]]:
        query = q.strip().lower()
        if query:
            like = f"%{query}%"
            rows = self.db.execute(
                "SELECT DISTINCT c.* FROM chats c LEFT JOIN turns t ON t.chat_id = c.id "
                "WHERE lower(c.title) LIKE ? OR lower(t.prompt) LIKE ? "
                "ORDER BY c.updated DESC",
                (like, like),
            ).fetchall()
        else:
            rows = self.db.execute("SELECT * FROM chats ORDER BY updated DESC").fetchall()

        out: list[dict[str, Any]] = []
        for row in rows:
            chat_id = row["id"]
            count_row = self.db.execute(
                "SELECT COUNT(*) AS n FROM turns WHERE chat_id = ? AND status = 'done'",
                (chat_id,),
            ).fetchone()
            thumb_row = self.db.execute(
                "SELECT id FROM turns WHERE chat_id = ? AND image_file IS NOT NULL ORDER BY seq DESC, created DESC LIMIT 1",
                (chat_id,),
            ).fetchone()
            out.append(
                {
                    "id": chat_id,
                    "title": row["title"],
                    "model": row["model"],
                    "created": row["created"],
                    "updated": row["updated"],
                    "count": int(count_row["n"]) if count_row else 0,
                    "thumb_id": thumb_row["id"] if thumb_row else None,
                }
            )
        return out

    def get_chat(self, chat_id: str) -> dict[str, Any]:
        _check_id(chat_id, "chat id")
        chat = self.db.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if chat is None:
            raise ApiError("not_found", "That chat wasn't found.")
        rows = self.db.execute(
            "SELECT * FROM turns WHERE chat_id = ? ORDER BY seq ASC, created ASC",
            (chat_id,),
        ).fetchall()
        turns = [self._row_to_turn(r) for r in rows]
        return {
            "id": chat["id"],
            "title": chat["title"],
            "model": chat["model"],
            "created": chat["created"],
            "updated": chat["updated"],
            "turns": turns,
        }

    def _row_to_turn(self, row: sqlite3.Row) -> dict[str, Any]:
        raw_img = self._read_image(row["image_file"])
        mime_type = infer_mime_and_ext(row["image_file"])[0] if row["image_file"] else None
        media_type = "video" if mime_type and mime_type.startswith("video/") else ("image" if raw_img else None)
        return {
            "id": row["id"],
            "chat": row["chat_id"],
            "status": row["status"],
            "queue_position": 0,
            "progress": 1.0 if row["status"] == "done" else 0.0,
            "elapsed_ms": row["elapsed_ms"],
            "steps": row["steps"],
            "seed": row["seed"],
            "error": json.loads(row["error_json"]) if row["error_json"] else None,
            "body": json.loads(row["body_json"]),
            "modelName": row["model_name"],
            "styleName": row["style_name"],
            "shape": row["shape"],
            "w": row["w"],
            "h": row["h"],
            "created": row["created"],
            "mime_type": mime_type,
            "media_type": media_type,
            "image": base64.b64encode(raw_img).decode("ascii") if raw_img else None,
        }

    def add_turn(self, chat_id: str, turn: dict[str, Any], image_b64: str | None = None, *, ignore_existing: bool = False) -> dict[str, Any]:
        _check_id(chat_id, "chat id")
        turn_id = _check_id(str(turn["id"]), "turn id")
        if ignore_existing and self.db.execute("SELECT 1 FROM turns WHERE id = ?", (turn_id,)).fetchone():
            return self.get_chat(chat_id)
        raw_body = turn["body"]
        body = {k: v for k, v in raw_body.items() if k != "init_image"}
        if raw_body.get("init_image"):
            body["has_init_image"] = True
        prompt = str(body.get("prompt", "")).strip()
        created = float(turn.get("created") or time.time() * 1000)
        model_id = str(body.get("model") or "")
        title = (prompt or "Untitled chat")[:120]

        chat = self.db.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if chat is None:
            self.db.execute(
                "INSERT INTO chats (id, title, model, created, updated) VALUES (?, ?, ?, ?, ?)",
                (chat_id, title, model_id, created, created),
            )
        else:
            self.db.execute(
                "UPDATE chats SET model = ?, updated = MAX(updated, ?) WHERE id = ?",
                (model_id or chat["model"], created, chat_id),
            )

        seq_row = self.db.execute("SELECT COALESCE(MAX(seq), 0) AS m FROM turns WHERE chat_id = ?", (chat_id,)).fetchone()
        seq = int(seq_row["m"]) + 1 if seq_row else 1
        image_file = None
        if image_b64:
            try:
                image_file = self._write_image(turn_id, base64.b64decode(image_b64))
            except (ValueError, OSError):
                logger.warning("Couldn't decode image for turn %s", turn_id)

        error_json = json.dumps(turn["error"]) if turn.get("error") else None
        self.db.execute(
            "INSERT OR REPLACE INTO turns "
            "(id, chat_id, seq, created, status, prompt, model, model_name, style, style_name, shape, w, h,"
            " body_json, seed, steps, elapsed_ms, error_json, image_file) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                turn_id,
                chat_id,
                seq,
                created,
                str(turn.get("status") or "queued"),
                prompt,
                model_id,
                str(turn.get("modelName") or model_id),
                str(body.get("style") or ""),
                str(turn.get("styleName") or ""),
                str(turn.get("shape") or ""),
                int(turn.get("w") or 1),
                int(turn.get("h") or 1),
                json.dumps(body),
                turn.get("seed"),
                turn.get("steps"),
                turn.get("elapsed_ms"),
                error_json,
                image_file,
            ),
        )
        self.db.commit()
        return self.get_chat(chat_id)

    def record_job(self, job: Job) -> None:
        row = self.db.execute("SELECT chat_id, image_file FROM turns WHERE id = ?", (job.id,)).fetchone()
        if row is None:
            return
        image_file = row["image_file"]
        if job.status == "done" and job.result and job.result.images:
            try:
                first = job.result.images[0]
                image_file = self._write_image(job.id, first.content, first.extension)
            except OSError:
                logger.exception("Couldn't save chat image for job %s", job.id)
        err = job.api_error
        error_json = json.dumps({"code": err.code, "message": err.message}) if err else None
        seed = job.result.seed if job.result else None
        steps = job.params.get("steps")
        self.db.execute(
            "UPDATE turns SET status = ?, seed = ?, steps = ?, elapsed_ms = ?, error_json = ?, image_file = ? WHERE id = ?",
            (job.status, seed, steps, job.elapsed_ms, error_json, image_file, job.id),
        )
        self.db.execute("UPDATE chats SET updated = ? WHERE id = ?", (time.time() * 1000, row["chat_id"]))
        self.db.commit()

    def update_chat(self, chat_id: str, title: str | None = None, model: str | None = None) -> dict[str, Any]:
        _check_id(chat_id, "chat id")
        chat = self.db.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if chat is None:
            raise ApiError("not_found", "That chat wasn't found.")
        next_title = chat["title"] if title is None else title.strip()
        if not next_title:
            raise ApiError("bad_params", "Chat title cannot be empty.")
        next_model = chat["model"] if model is None else model
        self.db.execute("UPDATE chats SET title = ?, model = ? WHERE id = ?", (next_title[:120], next_model, chat_id))
        self.db.commit()
        return self.get_chat(chat_id)

    def delete_chat(self, chat_id: str) -> None:
        _check_id(chat_id, "chat id")
        rows = self.db.execute("SELECT image_file FROM turns WHERE chat_id = ?", (chat_id,)).fetchall()
        if not rows and self.db.execute("SELECT 1 FROM chats WHERE id = ?", (chat_id,)).fetchone() is None:
            raise ApiError("not_found", "That chat wasn't found.")
        for r in rows:
            self._unlink_image(r["image_file"])
        self.db.execute("DELETE FROM turns WHERE chat_id = ?", (chat_id,))
        self.db.execute("DELETE FROM chats WHERE id = ?", (chat_id,))
        self.db.commit()

    def clear_all(self) -> None:
        for r in self.db.execute("SELECT image_file FROM turns WHERE image_file IS NOT NULL").fetchall():
            self._unlink_image(r["image_file"])
        self.db.execute("DELETE FROM turns")
        self.db.execute("DELETE FROM chats")
        self.db.commit()

    def get_media(self, turn_id: str) -> dict[str, str]:
        _check_id(turn_id, "turn id")
        row = self.db.execute("SELECT image_file FROM turns WHERE id = ?", (turn_id,)).fetchone()
        raw = self._read_image(row["image_file"]) if row else None
        if raw is None:
            raise ApiError("not_found", "That image isn't in the chat any more.")
        mime_type = infer_mime_and_ext(row["image_file"])[0]
        media_type = "video" if mime_type.startswith("video/") else "image"
        return {
            "b64_json": base64.b64encode(raw).decode("ascii"),
            "mime_type": mime_type,
            "media_type": media_type,
        }

    def get_image(self, turn_id: str) -> str:
        return self.get_media(turn_id)["b64_json"]


class TurnCreate(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    status: str = Field(default="queued", max_length=20)
    body: dict[str, Any]
    modelName: str = Field(default="", max_length=200)
    styleName: str = Field(default="", max_length=200)
    shape: str = Field(default="", max_length=40)
    w: int = Field(default=1, ge=1)
    h: int = Field(default=1, ge=1)
    created: float
    seed: int | None = None
    steps: int | None = None
    elapsed_ms: int | None = None
    error: dict[str, Any] | None = None
    image: str | None = None


class ImportTurn(TurnCreate):
    chat: str = Field(min_length=1, max_length=80)


class ChatImport(BaseModel):
    turns: list[ImportTurn] = Field(max_length=500)


class ChatPatch(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    model: str | None = Field(default=None, max_length=200)


router = APIRouter(prefix="/api/v1/chats", dependencies=[Depends(require_api_key)])


@router.get("")
async def list_chats(request: Request, q: str = Query(default="", max_length=200)) -> dict:
    chats = await asyncio.to_thread(request.app.state.chats.list_chats, q)
    return {"chats": chats}


@router.get("/image/{turn_id}")
async def chat_image(turn_id: str, request: Request) -> dict:
    return await asyncio.to_thread(request.app.state.chats.get_media, turn_id)


@router.get("/{chat_id}")
async def get_chat(chat_id: str, request: Request) -> dict:
    chat = await asyncio.to_thread(request.app.state.chats.get_chat, chat_id)
    # Catch up any still-running turns from the live job queue.
    jobs = request.app.state.jobs
    for turn in chat["turns"]:
        if turn["status"] in ("queued", "running"):
            job = jobs.get(turn["id"])
            if job is not None:
                view = jobs.view(job)
                turn.update(
                    status=view["status"],
                    queue_position=view["queue_position"],
                    progress=view["progress"],
                    elapsed_ms=view["elapsed_ms"],
                    error=view["error"],
                )
    return chat


@router.post("/{chat_id}/turns", status_code=201)
async def add_turn(chat_id: str, body: TurnCreate, request: Request) -> dict:
    payload = body.model_dump(exclude={"image"})
    job = request.app.state.jobs.get(body.id)

    def save() -> dict:
        chats: Chats = request.app.state.chats
        chats.add_turn(chat_id, payload, body.image)
        if job is not None and job.status in ("done", "failed", "cancelled") and not body.image:
            chats.record_job(job)
        return chats.get_chat(chat_id)

    return await asyncio.to_thread(save)


@router.post("/import")
async def import_chats(body: ChatImport, request: Request) -> dict:
    def run() -> int:
        chats: Chats = request.app.state.chats
        count = 0
        for item in sorted(body.turns, key=lambda t: t.created):
            payload = item.model_dump(exclude={"image", "chat"})
            chats.add_turn(item.chat, payload, item.image, ignore_existing=True)
            count += 1
        return count

    imported = await asyncio.to_thread(run)
    return {"imported": imported}


@router.patch("/{chat_id}")
async def update_chat(chat_id: str, body: ChatPatch, request: Request) -> dict:
    return await asyncio.to_thread(request.app.state.chats.update_chat, chat_id, body.title, body.model)


@router.delete("/{chat_id}", status_code=204)
async def delete_chat(chat_id: str, request: Request) -> None:
    await asyncio.to_thread(request.app.state.chats.delete_chat, chat_id)


@router.delete("", status_code=204)
async def clear_chats(request: Request) -> None:
    await asyncio.to_thread(request.app.state.chats.clear_all)
