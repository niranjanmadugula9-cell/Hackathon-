"""Zero-dependency Google Apps Script Web App bridge client.

Security & hygiene:
- Only allows HTTPS URLs under https://script.google.com/macros/s/.../exec
  and validates redirect targets stay on Google Apps Script hosts.
- Keeps the optional shared secret token (`PAPERCRAFT_TOKEN`) strictly in
  server memory (or APPS_SCRIPT_TOKEN env var) — never stored in SQLite or
  returned in GET responses.
- Persists only non-secret configuration (Web App URL, auto-sync toggles,
  default notification email, last connection status/sheet URL) in app_settings.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import db
from .exporters import _organize_paper, _rubric_rows, _word_limit_hint

SETTINGS_KEY = "google_apps_script"
_ALLOWED_HOSTS = {"script.google.com", "script.googleusercontent.com"}
_EXEC_URL_RE = re.compile(r"^https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec(?:\?.*)?$")

# Optional secret token kept strictly in memory (never written to SQLite).
_MEMORY_TOKEN: str = os.environ.get("APPS_SCRIPT_TOKEN", "").strip()


class AppsScriptError(RuntimeError):
    """Raised when an Apps Script configuration or HTTP call fails."""


class _GoogleScriptRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Restrict redirects to official Google Apps Script domains only."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme != "https" or (parsed.hostname or "").lower() not in _ALLOWED_HOSTS:
            raise AppsScriptError("Blocked unexpected redirect outside Google Apps Script domains.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def validate_webapp_url(url: str) -> str:
    clean = (url or "").strip()
    if not clean:
        return ""
    if not _EXEC_URL_RE.match(clean):
        raise AppsScriptError(
            "Web App URL must start with https://script.google.com/macros/s/... and end with /exec"
        )
    return clean.split("?", 1)[0]


def _default_config() -> dict[str, Any]:
    env_url = os.environ.get("APPS_SCRIPT_WEBAPP_URL", "").strip()
    return {
        "webapp_url": env_url,
        "auto_log_attempts": False,
        "auto_email_reports": False,
        "default_email_recipient": "",
        "sheet_url": "",
        "sheet_name": "",
        "last_test_at": "",
        "last_status": "not_configured" if not env_url else "untested",
        "last_error": "",
    }


def load_config() -> dict[str, Any]:
    stored = db.get_setting(SETTINGS_KEY)
    cfg = _default_config()
    if isinstance(stored, dict):
        for k in cfg:
            if k in stored and stored[k] is not None:
                cfg[k] = stored[k]
    return cfg


def save_config(cfg: dict[str, Any]) -> None:
    safe_copy = {k: cfg[k] for k in _default_config() if k in cfg}
    db.set_setting(SETTINGS_KEY, safe_copy)


def get_apps_script_status() -> dict[str, Any]:
    cfg = load_config()
    url = cfg.get("webapp_url", "")
    return {
        "configured": bool(url),
        "webapp_url": url,
        "token_configured": bool(_MEMORY_TOKEN),
        "auto_log_attempts": bool(cfg.get("auto_log_attempts")),
        "auto_email_reports": bool(cfg.get("auto_email_reports")),
        "default_email_recipient": cfg.get("default_email_recipient", ""),
        "sheet_url": cfg.get("sheet_url", ""),
        "sheet_name": cfg.get("sheet_name", ""),
        "last_test_at": cfg.get("last_test_at", ""),
        "last_status": cfg.get("last_status", "not_configured"),
        "last_error": cfg.get("last_error", ""),
    }


def update_apps_script_config(
    webapp_url: str | None = None,
    shared_token: str | None = None,
    clear_token: bool = False,
    auto_log_attempts: bool | None = None,
    auto_email_reports: bool | None = None,
    default_email_recipient: str | None = None,
) -> dict[str, Any]:
    global _MEMORY_TOKEN
    cfg = load_config()
    if webapp_url is not None:
        cleaned = validate_webapp_url(webapp_url)
        if cleaned != cfg.get("webapp_url", ""):
            cfg["webapp_url"] = cleaned
            cfg["last_status"] = "untested" if cleaned else "not_configured"
            cfg["last_error"] = ""
            if not cleaned:
                cfg["sheet_url"] = ""
                cfg["sheet_name"] = ""
    if clear_token:
        _MEMORY_TOKEN = ""
    elif shared_token is not None and shared_token.strip():
        _MEMORY_TOKEN = shared_token.strip()
    if auto_log_attempts is not None:
        cfg["auto_log_attempts"] = bool(auto_log_attempts)
    if auto_email_reports is not None:
        cfg["auto_email_reports"] = bool(auto_email_reports)
    if default_email_recipient is not None:
        cfg["default_email_recipient"] = default_email_recipient.strip()
    save_config(cfg)
    return get_apps_script_status()


def call_apps_script(action: str, payload: dict[str, Any] | None = None, timeout: int = 25) -> dict[str, Any]:
    cfg = load_config()
    url = validate_webapp_url(cfg.get("webapp_url", ""))
    if not url:
        raise AppsScriptError("Google Apps Script Web App URL is not configured yet. Open Settings -> Google Apps Script.")

    body: dict[str, Any] = {"action": action, **(payload or {})}
    if _MEMORY_TOKEN:
        body["token"] = _MEMORY_TOKEN

    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "PaperCraftStudio/1.0",
        },
    )
    opener = urllib.request.build_opener(_GoogleScriptRedirectHandler())
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        if exc.code in (401, 403):
            raise AppsScriptError(
                "Google Apps Script denied access (check 'Who has access: Anyone' in Deploy -> Manage deployments)."
            ) from exc
        raise AppsScriptError(f"Apps Script HTTP error {exc.code}: {err_body}") from exc
    except urllib.error.URLError as exc:
        raise AppsScriptError(f"Could not reach Google Apps Script: {exc.reason}") from exc
    except AppsScriptError:
        raise
    except Exception as exc:
        raise AppsScriptError(f"Apps Script request failed: {exc}") from exc

    stripped = raw.lstrip()
    if stripped.startswith("<"):
        raise AppsScriptError(
            "Apps Script returned an HTML page instead of JSON. Ensure deployment uses 'Execute as: Me' and 'Who has access: Anyone', then redeploy."
        )
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AppsScriptError(f"Apps Script returned invalid JSON: {raw[:200]}") from exc

    if not parsed.get("ok"):
        raise AppsScriptError(str(parsed.get("error") or "Apps Script returned ok=false."))

    # Save fresh sheet metadata when returned
    changed = False
    for key in ("sheet_url", "sheet_name"):
        if parsed.get(key) and parsed[key] != cfg.get(key):
            cfg[key] = parsed[key]
            changed = True
    if action == "ping":
        cfg["last_status"] = "connected"
        cfg["last_error"] = ""
        cfg["last_test_at"] = db.utc_now()
        changed = True
    if changed:
        save_config(cfg)
    return parsed


def record_test_failure(err: str) -> None:
    cfg = load_config()
    cfg["last_status"] = "error"
    cfg["last_error"] = err[:300]
    cfg["last_test_at"] = db.utc_now()
    save_config(cfg)


def build_organized_paper_payload(paper: dict[str, Any], template: dict[str, Any], mode: str = "paper") -> dict[str, Any]:
    """Reuse exporter organization logic so Google Docs matches PDF/Word verbatim."""
    safe_mode = mode if mode in ("paper", "solutions", "combined") else "paper"
    org = _organize_paper(paper)
    parts_payload = []
    for part in org["parts"]:
        units_payload = []
        for ug in part["units"]:
            items_payload = []
            for n, q in ug["items"]:
                q_copy = dict(q)
                if safe_mode == "paper":
                    # Never send answer keys or solutions to Docs in Student Copy mode!
                    for secret in ("answer", "solution", "shortcut"):
                        q_copy.pop(secret, None)
                items_payload.append({
                    "n": n,
                    "q": q_copy,
                    "word_hint": _word_limit_hint(q),
                    "rubric": _rubric_rows(float(q.get("marks", 0) or 0)) if (safe_mode != "paper" and q.get("question_type") != "MCQ") else [],
                })
            units_payload.append({
                "code": ug["code"],
                "unit": ug["unit"],
                "question_count": ug["question_count"],
                "marks": ug["marks"],
                "items": items_payload,
            })
        parts_payload.append({
            "code": part["code"],
            "title": part["title"],
            "guide": part["guide"],
            "question_count": part["question_count"],
            "marks": part["marks"],
            "units": units_payload,
        })

    paper_summary = {
        "id": paper["id"],
        "paper_code": paper["paper_code"],
        "title": paper["title"],
        "status": paper.get("status", "review"),
        "duration_minutes": paper.get("duration_minutes", 60),
        "total_marks": paper.get("total_marks", 0),
        "negative_marking": paper.get("negative_marking", 0),
        "tier": paper.get("tier", "Custom"),
    }
    return {
        "mode": safe_mode,
        "paper": paper_summary,
        "template": template,
        "organized": {
            "parts": parts_payload,
            "unit_rows": org["unit_rows"],
            "total_questions": org["total_questions"],
            "total_marks": org["total_marks"],
        },
    }
