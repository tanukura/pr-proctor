"""Fail-open Tanukura Bento Suite integration for PR Proctor.

When `tanukura-bento-suite` is installed in the environment, PR Proctor automatically:
- Registers on localhost Bento discovery (`registry.json`, default port 8765)
- Exposes `/api/bento/manifest`, `/api/bento/peers`, and `/api/bento/events`
- Publishes `pr.reviewed`, `benchmark.recorded`, `cluster.busy`, and `cluster.idle` to the shared WAL bus
- Receives live `model.verified` events from `model-mapper` and `stream.*` events from `stream-steward`

When `tanukura-bento-suite` is not installed, PR Proctor runs 100% standalone with zero errors.
"""

from __future__ import annotations

import threading
from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, FastAPI

from pr_proctor import __version__
from pr_proctor.logging_bus import get_logger

log = get_logger("bento")

try:
    from tanukura_bento import (
        BENTO_PORTS,
        BentoAppManifest,
        BentoEvent,
        BentoEventBus,
        BentoRegistry,
        bento_lifespan,
        create_bento_router,
    )

    BENTO_AVAILABLE = True
    DEFAULT_BENTO_PORT = int(BENTO_PORTS.get("pr-proctor", 8765))
except ImportError:  # pragma: no cover - standalone fallback when Bento SDK is absent
    BENTO_AVAILABLE = False
    DEFAULT_BENTO_PORT = 8765
    BentoAppManifest = Any  # type: ignore[misc, assignment]
    BentoEvent = Any  # type: ignore[misc, assignment]
    BentoEventBus = Any  # type: ignore[misc, assignment]
    BentoRegistry = Any  # type: ignore[misc, assignment]
    bento_lifespan = None  # type: ignore[assignment]
    create_bento_router = None  # type: ignore[assignment]


class PrProctorBentoRuntime:
    """Holds Bento SDK registry, event bus, manifest, and incoming peer state for PR Proctor."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = DEFAULT_BENTO_PORT,
        registry: Any | None = None,
        event_bus: Any | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.enabled = BENTO_AVAILABLE
        self.inbox: list[dict[str, Any]] = []
        self.verified_models: dict[str, dict[str, Any]] = {}
        self.drift_alerts: list[dict[str, Any]] = []
        self._lock = threading.Lock()

        if BENTO_AVAILABLE:
            self.registry = registry or BentoRegistry()
            self.event_bus = event_bus or BentoEventBus(registry=self.registry)
            self.manifest = BentoAppManifest(
                app_id="pr-proctor",
                name="PR Proctor",
                version=__version__,
                tier="tier3_product",
                status="active",
                description="Mission Control for Prism PR reviews, DGX Spark Auto-Yield, tok/s tracking & SmolVM.",
                base_url=f"http://{host}:{port}",
                port=port,
                provides=["pr.reviews", "llm.benchmarks", "cluster.telemetry"],
                consumes=["models.vault", "streams.drift"],
                event_topics=["pr.reviewed", "benchmark.recorded", "cluster.busy", "cluster.idle"],
                event_subscriptions=["model.*", "stream.*"],
            )
        else:
            self.registry = None
            self.event_bus = None
            self.manifest = None

    def on_event(self, evt: Any) -> None:
        data = evt.model_dump() if hasattr(evt, "model_dump") else dict(evt)
        topic = str(data.get("topic", ""))
        source = str(data.get("source_app", ""))
        payload = data.get("payload") or {}
        log.info("Received Bento event %s from %s", topic, source)
        with self._lock:
            self.inbox.append(data)
            if len(self.inbox) > 100:
                del self.inbox[:-100]
            if topic == "model.verified":
                name = str(payload.get("model_name") or payload.get("unit_id") or "").strip()
                if name:
                    self.verified_models[name] = {
                        "model_name": name,
                        "repo_id": payload.get("repo_id", ""),
                        "overall_status": payload.get("overall_status", "verified"),
                        "matched_count": payload.get("matched_count", 0),
                        "timestamp": data.get("timestamp", ""),
                    }
            elif topic == "stream.drift_detected":
                self.drift_alerts.append(
                    {
                        "stream_id": payload.get("stream_id", ""),
                        "classification": payload.get("classification", ""),
                        "commits_behind": payload.get("commits_behind", 0),
                        "summary": payload.get("summary", ""),
                        "timestamp": data.get("timestamp", ""),
                    }
                )
                if len(self.drift_alerts) > 50:
                    del self.drift_alerts[:-50]

    def publish(
        self,
        topic: str,
        payload: dict[str, Any],
        *,
        push_to_peers: bool = True,
        async_push: bool = True,
    ) -> bool:
        if not self.enabled or self.event_bus is None:
            return False
        try:
            self.event_bus.publish(
                topic,
                source_app="pr-proctor",
                payload=payload,
                push_to_peers=push_to_peers,
                async_push=async_push,
            )
            return True
        except Exception as exc:
            log.debug("Bento publish error (%s): %s", topic, exc)
            return False

    def discover_peers(self) -> list[dict[str, Any]]:
        if not self.enabled or self.registry is None or self.manifest is None:
            return []
        try:
            return [
                p.model_dump()
                for p in self.registry.discover_peers(verify_health=False, exclude_app_id=self.manifest.app_id)
            ]
        except Exception:
            return []

    def mount(self, app: FastAPI) -> None:
        if self.enabled and create_bento_router is not None and self.manifest is not None:
            app.include_router(
                create_bento_router(
                    self.manifest,
                    registry=self.registry,
                    on_event=self.on_event,
                )
            )

        extra = APIRouter(prefix="/api/bento", tags=["bento"])

        @extra.get("/inbox")
        def get_bento_inbox() -> dict[str, Any]:
            with self._lock:
                return {"events": list(reversed(self.inbox)), "drift_alerts": list(reversed(self.drift_alerts))}

        @extra.get("/verified-models")
        def get_verified_models() -> dict[str, Any]:
            with self._lock:
                return {"models": dict(self.verified_models)}

        app.include_router(extra)

    @asynccontextmanager
    async def lifespan_context(self, app: FastAPI, *, register: bool = True):
        if register and self.enabled and bento_lifespan is not None and self.manifest is not None:
            async with bento_lifespan(app, self.manifest, registry=self.registry):
                log.info("PR Proctor registered with Tanukura Bento Suite on %s", self.manifest.base_url)
                yield
        else:
            yield
