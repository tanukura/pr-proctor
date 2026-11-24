"""Live Spark / OpenAI-compatible endpoint telemetry + Smart Auto-Yield state machine."""

from __future__ import annotations

import os
import time
from typing import Any

import httpx

from pr_proctor.models import (
    AutoYieldState,
    EndpointConfig,
    EndpointKind,
    EndpointTelemetry,
    ProctorSettings,
    utc_now_iso,
)


def probe_endpoint(ep: EndpointConfig, timeout: float = 3.5) -> EndpointTelemetry:
    """Query native Spark telemetry (if configured) and OpenAI-compatible /v1/models."""
    headers: dict[str, str] = {"Accept": "application/json"}
    if ep.api_key_env:
        tok = os.environ.get(ep.api_key_env, "").strip()
        if tok:
            headers["Authorization"] = f"Bearer {tok}"

    available_models: list[str] = []
    active_model = ""
    connections = 0
    waiting = 0
    max_batch = 0
    decode_tps = 0.0
    prefill_tps = 0.0
    mem_active = 0
    mem_peak = 0
    warming = False
    online = False
    err_msg = ""

    with httpx.Client(timeout=timeout) as client:
        # 1. Native Spark / tensorfold status endpoint (connections, tok/s, VRAM)
        if ep.status_url.strip():
            try:
                r = client.get(ep.status_url.strip(), headers=headers)
                if r.status_code == 200:
                    data: dict[str, Any] = r.json()
                    if isinstance(data, dict):
                        online = True
                        active_model = str(data.get("model") or "")
                        mids = data.get("model_ids")
                        if isinstance(mids, list):
                            available_models = [str(m) for m in mids if m]
                        max_batch = int(data.get("max_batch_size") or 0)
                        warming = bool(data.get("warming", False))
                        mem = data.get("memory") if isinstance(data.get("memory"), dict) else {}
                        mem_active = int(mem.get("active") or 0)
                        mem_peak = int(mem.get("peak") or 0)
                        live = data.get("live") if isinstance(data.get("live"), dict) else {}
                        connections = int(live.get("connections") or 0)
                        waiting = int(live.get("waiting") or 0)
                        decode_tps = float(live.get("decode_tokens_per_second") or 0.0)
                        prefill_tps = float(live.get("prefill_tokens_per_second") or 0.0)
            except Exception as exc:
                err_msg = str(exc)

        # 2. Standard OpenAI-compatible /v1/models endpoint
        models_url = ep.base_url.rstrip("/") + "/models"
        try:
            r2 = client.get(models_url, headers=headers)
            if r2.status_code == 200:
                online = True
                err_msg = ""
                body = r2.json()
                rows = body.get("data") if isinstance(body, dict) else body
                if isinstance(rows, list):
                    found = [str(item["id"]) for item in rows if isinstance(item, dict) and item.get("id")]
                    if found:
                        available_models = found
                        if not active_model:
                            active_model = found[0]
        except Exception as exc:
            if not online:
                err_msg = err_msg or str(exc)

    if not online:
        status = "offline"
    elif warming:
        status = "warming"
    elif connections > 0 or decode_tps > 0.1 or prefill_tps > 0.1:
        status = "active"
    else:
        status = "idle"

    return EndpointTelemetry(
        endpoint_id=ep.id,
        name=ep.name,
        kind=ep.kind,
        online=online,
        status=status,
        active_model=active_model,
        available_models=available_models,
        connections=connections,
        waiting=waiting,
        max_batch_size=max_batch,
        decode_tps=round(decode_tps, 1),
        prefill_tps=round(prefill_tps, 1),
        memory_active_bytes=mem_active,
        memory_peak_bytes=mem_peak,
        checked_at=utc_now_iso(),
        error=err_msg,
    )


class AutoYieldController:
    """Computes whether Prism may dispatch a new PR review based on Master ON/OFF & non-Prism Spark load."""

    def __init__(self) -> None:
        self._last_external_busy_mono: float | None = None

    def evaluate(
        self,
        settings: ProctorSettings,
        primary_telemetry: EndpointTelemetry | None,
        prism_active_jobs: int,
        now_mono: float | None = None,
    ) -> AutoYieldState:
        now = time.monotonic() if now_mono is None else now_mono
        ep_id = primary_telemetry.endpoint_id if primary_telemetry else ""
        online = bool(primary_telemetry and primary_telemetry.online)

        if not settings.enabled:
            return AutoYieldState(
                state="paused_manual",
                reason="Master switch is OFF — incoming PRs are safely backlogged.",
                external_connections=0,
                prism_active_jobs=prism_active_jobs,
                cooldown_remaining_s=0,
                primary_endpoint_id=ep_id,
                primary_online=online,
            )

        if primary_telemetry is not None and not primary_telemetry.online:
            return AutoYieldState(
                state="offline",
                reason=f"Primary endpoint '{primary_telemetry.name}' is offline — holding queue.",
                external_connections=0,
                prism_active_jobs=prism_active_jobs,
                cooldown_remaining_s=0,
                primary_endpoint_id=ep_id,
                primary_online=False,
            )

        if not settings.auto_yield or primary_telemetry is None or primary_telemetry.kind != EndpointKind.SPARK:
            return AutoYieldState(
                state="ready",
                reason="Master switch ON (Auto-Yield off or non-Spark primary) — dispatching queued PRs.",
                external_connections=0,
                prism_active_jobs=prism_active_jobs,
                cooldown_remaining_s=0,
                primary_endpoint_id=ep_id,
                primary_online=online,
            )

        # Estimate non-Prism interactive traffic: if Prism is NOT running any review right now,
        # ANY active connection or decode/prefill activity belongs to interactive work (e.g. code-puppy).
        # If Prism IS running a review (lanes=2), only count connections above expected Prism concurrency.
        expected_prism_conns = prism_active_jobs * max(settings.finder_lanes, settings.checker_lanes)
        ext_conns = max(0, primary_telemetry.connections - expected_prism_conns)
        ext_busy = ext_conns > 0 or (
            prism_active_jobs == 0 and (primary_telemetry.decode_tps > 0.5 or primary_telemetry.prefill_tps > 0.5)
        )

        if ext_busy:
            self._last_external_busy_mono = now
            return AutoYieldState(
                state="yielding_busy",
                reason=f"Auto-Yielding to interactive workload on {primary_telemetry.name} ({primary_telemetry.connections} active conn, {primary_telemetry.decode_tps:.1f} tok/s).",
                external_connections=max(ext_conns, 1),
                prism_active_jobs=prism_active_jobs,
                cooldown_remaining_s=settings.idle_cooldown_s,
                primary_endpoint_id=ep_id,
                primary_online=True,
            )

        if self._last_external_busy_mono is not None and settings.idle_cooldown_s > 0:
            elapsed = now - self._last_external_busy_mono
            remaining = int(max(0, settings.idle_cooldown_s - elapsed))
            if remaining > 0:
                return AutoYieldState(
                    state="cooling_down",
                    reason=f"Sparks just went idle — waiting {remaining}s cooldown before resuming Prism backlog.",
                    external_connections=0,
                    prism_active_jobs=prism_active_jobs,
                    cooldown_remaining_s=remaining,
                    primary_endpoint_id=ep_id,
                    primary_online=True,
                )

        return AutoYieldState(
            state="ready",
            reason=f"{primary_telemetry.name} is idle & ready — draining Prism backlog.",
            external_connections=0,
            prism_active_jobs=prism_active_jobs,
            cooldown_remaining_s=0,
            primary_endpoint_id=ep_id,
            primary_online=True,
        )
