"""CLI entry point for PR Proctor (`pr-proctor` launches Mission Control web UI)."""

from __future__ import annotations

import threading
import time
import webbrowser

import httpx
import typer
import uvicorn
from rich.console import Console
from rich.table import Table

from pr_proctor.api import create_app

app = typer.Typer(
    name="pr-proctor",
    help="Local Mission Control for Prism PR reviews, DGX Spark Auto-Yield, and SmolVM sandboxes.",
    invoke_without_command=True,
)
console = Console()


def _launch_server(host: str, port: int, open_browser: bool) -> None:
    url = f"http://{host}:{port}"
    console.print(f"[bold cyan]PR Proctor[/bold cyan] starting at [link={url}]{url}[/link]")
    if open_browser:
        def _open() -> None:
            time.sleep(1.0)
            webbrowser.open(url)
        threading.Thread(target=_open, daemon=True).start()

    fastapi_app = create_app(start_worker=True, host=host, port=port, register_bento=True)
    uvicorn.run(fastapi_app, host=host, port=port, log_level="warning")


@app.callback()
def main(
    ctx: typer.Context,
    host: str = typer.Option("127.0.0.1", "--host", help="Bind address"),
    port: int = typer.Option(8765, "--port", "-p", help="HTTP port"),
    no_browser: bool = typer.Option(False, "--no-browser", help="Do not auto-open browser"),
) -> None:
    if ctx.invoked_subcommand is None:
        _launch_server(host, port, open_browser=not no_browser)


@app.command()
def serve(
    host: str = typer.Option("127.0.0.1", "--host", help="Bind address"),
    port: int = typer.Option(8765, "--port", "-p", help="HTTP port"),
    no_browser: bool = typer.Option(False, "--no-browser", help="Do not auto-open browser"),
) -> None:
    """Start the PR Proctor web server and background supervisor."""
    _launch_server(host, port, open_browser=not no_browser)


@app.command()
def status(url: str = typer.Option("http://127.0.0.1:8765", "--url")) -> None:
    """Print live Spark telemetry, Auto-Yield status, and PR backlog counts from a running server."""
    try:
        data = httpx.get(f"{url.rstrip('/')}/api/overview", timeout=4.0).json()
    except Exception as exc:
        console.print(f"[red]Could not reach PR Proctor at {url}:[/red] {exc}")
        raise typer.Exit(code=1) from None

    ay = data.get("auto_yield", {})
    counts = data.get("counts", {})
    settings = data.get("settings", {})

    table = Table(title="PR Proctor Mission Control")
    table.add_column("Field", style="cyan")
    table.add_column("Value")
    table.add_row("Master Switch", "[green]ON[/green]" if settings.get("enabled") else "[yellow]OFF (Backlog Only)[/yellow]")
    table.add_row("Auto-Yield", f"{ay.get('state')} — {ay.get('reason')}")
    table.add_row("Posting Identity", str(settings.get("posting_mode")))
    table.add_row(
        "PR Queue",
        f"Queued: {counts.get('queued', 0)} | Reviewing: {counts.get('reviewing', 0)} | "
        f"Approved: {counts.get('approved', 0)} | Changes Req: {counts.get('changes_requested', 0)}",
    )
    for ep in data.get("endpoints", []):
        if ep.get("online"):
            table.add_row(
                f"LLM · {ep.get('name')}",
                f"{ep.get('status')} | {ep.get('active_model')} | "
                f"conn={ep.get('connections')} | {ep.get('decode_tps')} tok/s",
            )
    console.print(table)


@app.command()
def on(url: str = typer.Option("http://127.0.0.1:8765", "--url")) -> None:
    """Turn the Master PR Proctor switch ON (start draining queued PRs when Sparks are idle)."""
    httpx.post(f"{url.rstrip('/')}/api/toggle", json={"enabled": True}, timeout=4.0).raise_for_status()
    console.print("[green]PR Proctor Master switch -> ON[/green]")


@app.command()
def off(url: str = typer.Option("http://127.0.0.1:8765", "--url")) -> None:
    """Turn the Master PR Proctor switch OFF (keep backlogging PRs without touching Sparks)."""
    httpx.post(f"{url.rstrip('/')}/api/toggle", json={"enabled": False}, timeout=4.0).raise_for_status()
    console.print("[yellow]PR Proctor Master switch -> OFF (backlog-only)[/yellow]")


if __name__ == "__main__":
    app()
