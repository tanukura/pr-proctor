"""Tests for Tanukura Bento Suite SDK wiring inside PR Proctor."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from pr_proctor.api import create_app
from pr_proctor.bento_bridge import BENTO_AVAILABLE
from pr_proctor.db import ProctorStore


def test_pr_proctor_bento_manifest_and_cross_app_events(tmp_path: Path) -> None:
    store = ProctorStore(db_path=tmp_path / "proctor.db")

    if BENTO_AVAILABLE:
        from tanukura_bento import BENTO_PORTS, BentoEventBus, BentoRegistry, auth_headers

        reg = BentoRegistry(registry_path=tmp_path / "registry.json")
        bus = BentoEventBus(db_path=tmp_path / "events.db", registry=reg)
        app = create_app(
            store=store,
            start_worker=False,
            register_bento=False,
            bento_registry=reg,
            bento_event_bus=bus,
        )
        client = TestClient(app)

        man = client.get("/api/bento/manifest").json()
        assert man["app_id"] == "pr-proctor"
        assert man["port"] == BENTO_PORTS["pr-proctor"]
        assert "pr.reviewed" in man["event_topics"]
        assert "benchmark.recorded" in man["event_topics"]
        assert "model.*" in man["event_subscriptions"]
        assert "stream.*" in man["event_subscriptions"]

        # Receive live model.verified pushed by model-mapper
        r1 = client.post(
            "/api/bento/events",
            json={
                "topic": "model.verified",
                "source_app": "model-mapper",
                "payload": {
                    "model_name": "Qwen3-Coder-Next-Q4",
                    "repo_id": "Qwen/Qwen3-Coder-Next-GGUF",
                    "overall_status": "verified",
                    "matched_count": 2,
                },
            },
            headers=auth_headers(),
        )
        assert r1.status_code == 200
        vm = client.get("/api/bento/verified-models").json()["models"]
        assert vm["Qwen3-Coder-Next-Q4"]["overall_status"] == "verified"

        # Receive live stream.drift_detected pushed by stream-steward
        r2 = client.post(
            "/api/bento/events",
            json={
                "topic": "stream.drift_detected",
                "source_app": "stream-steward",
                "payload": {
                    "stream_id": "prism_core",
                    "classification": "BREAKING",
                    "commits_behind": 3,
                    "summary": "CLI flags changed",
                },
            },
            headers=auth_headers(),
        )
        assert r2.status_code == 200
        inbox = client.get("/api/bento/inbox").json()
        assert len(inbox["drift_alerts"]) == 1
        assert inbox["drift_alerts"][0]["stream_id"] == "prism_core"
    else:
        app = create_app(store=store, start_worker=False, register_bento=False)
        client = TestClient(app)
        assert client.get("/api/health").status_code == 200
        assert client.get("/api/bento/verified-models").json()["models"] == {}
