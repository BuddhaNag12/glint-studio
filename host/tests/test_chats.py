"""Host-side SQLite chat history: shared across desktop and phone, search, rename, delete, and job sync."""

from __future__ import annotations

import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient

from tests.test_api import _setup_test_app

AUTH = {"Authorization": "Bearer test-secret-key"}
LOCAL = ("127.0.0.1", 50000)


def test_chats_persist_across_restarts_and_record_finished_jobs(tmp_path: Path) -> None:
    stats_db = tmp_path / "data" / "stats.db"
    keys_file = tmp_path / "data" / "keys.json"
    app, fake, _ = _setup_test_app(tmp_path, stats_db=stats_db, keys_file=keys_file, allowed_hosts=["testserver"])

    with TestClient(app, client=LOCAL) as client:
        app.state.providers["comfyui"].client = fake
        # Create a paired phone key to verify chats are shared across desktop and /m.
        phone_key = client.post("/api/v1/keys", json={"name": "Phone"}, headers=AUTH).json()["key"]
        phone = {"X-API-Key": phone_key}

        job = client.post("/v1/images/generations", json={"prompt": "a lantern", "response_format": "b64_json"}, headers=AUTH)
        assert job.status_code == 200
        # Async job via /api/v1/jobs recorded into a chat:
        created_job = client.post("/api/v1/jobs", json={"prompt": "red fox in snow", "style": "cartoon"}, headers=AUTH).json()
        turn_res = client.post(
            "/api/v1/chats/chat1/turns",
            json={
                "id": created_job["id"],
                "status": "queued",
                "body": {"prompt": "red fox in snow", "model": "z-image-turbo", "style": "cartoon"},
                "modelName": "Z-Image Turbo",
                "styleName": "Cartoon",
                "shape": "square",
                "w": 1024,
                "h": 1024,
                "created": 1700000000000,
            },
            headers=AUTH,
        )
        assert turn_res.status_code == 201
        assert len(turn_res.json()["turns"]) == 1

        # Wait briefly for the background job task to finish if still running, then check chat & phone access.
        for _ in range(40):
            chat = client.get("/api/v1/chats/chat1", headers=phone).json()
            if chat["turns"][0]["status"] == "done":
                break
        assert chat["turns"][0]["status"] == "done"
        assert chat["turns"][0]["image"]

        # Search and rename work from both desktop and phone.
        listed = client.get("/api/v1/chats?q=fox", headers=phone).json()["chats"]
        assert len(listed) == 1 and listed[0]["id"] == "chat1" and listed[0]["thumb_id"] == created_job["id"]
        assert client.get("/api/v1/chats?q=nomatch", headers=phone).json()["chats"] == []

        thumb = client.get(f"/api/v1/chats/image/{created_job['id']}", headers=phone).json()
        assert base64.b64decode(thumb["b64_json"]).startswith(b"\x89PNG")

        renamed = client.patch("/api/v1/chats/chat1", json={"title": "Winter Fox", "model": "flux-schnell"}, headers=AUTH)
        assert renamed.status_code == 200 and renamed.json()["title"] == "Winter Fox" and renamed.json()["model"] == "flux-schnell"

    # Restart host with the same data dir: chats, titles, and images survive.
    app2, _, _ = _setup_test_app(tmp_path, stats_db=stats_db, keys_file=keys_file, allowed_hosts=["testserver"])
    with TestClient(app2, client=LOCAL) as client2:
        listed2 = client2.get("/api/v1/chats", headers=AUTH).json()["chats"]
        assert len(listed2) == 1 and listed2[0]["title"] == "Winter Fox" and listed2[0]["model"] == "flux-schnell"
        chat2 = client2.get("/api/v1/chats/chat1", headers=AUTH).json()
        assert len(chat2["turns"]) == 1 and chat2["turns"][0]["image"]

        # One-time IndexedDB migration endpoint imports legacy turns idempotently.
        imp = client2.post(
            "/api/v1/chats/import",
            json={
                "turns": [
                    {
                        "id": "legacy1",
                        "chat": "legacychat",
                        "status": "done",
                        "body": {"prompt": "old boat", "model": "z-image-turbo"},
                        "modelName": "Z-Image Turbo",
                        "w": 512,
                        "h": 512,
                        "created": 1600000000000,
                        "image": base64.b64encode(b"pngbytes").decode("ascii"),
                    }
                ]
            },
            headers=AUTH,
        )
        assert imp.status_code == 200 and imp.json()["imported"] == 1
        assert len(client2.get("/api/v1/chats", headers=AUTH).json()["chats"]) == 2

        # Deleting a chat removes its file but keeps History intact.
        assert client2.delete("/api/v1/chats/chat1", headers=AUTH).status_code == 204
        assert client2.get("/api/v1/chats/chat1", headers=AUTH).status_code == 404
        assert len(client2.get("/api/v1/history", headers=AUTH).json()["items"]) >= 1
        assert client2.delete("/api/v1/chats", headers=AUTH).status_code == 204
        assert client2.get("/api/v1/chats", headers=AUTH).json()["chats"] == []
