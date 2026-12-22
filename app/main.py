"""PaperCraft Studio - FastAPI Backend.

Combines:
1. Complete Guide to Indian Government Examinations by Selection Process (1-Tier, 2-Tier, 3-Tier)
2. IGNITE-2026 safeguards: anti-repeat similarity bank, balanced blueprint rules,
   mandatory teacher review gate, and multi-format PDF/Word (.docx) templates.
3. Context-aware Query Bot & plug-in Gemini / OpenAI API adapter with built-in Demo Mode.
"""

from __future__ import annotations

import base64
import csv
import html
import io
import json
import os
import re
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import db
from app.apps_script import (
    AppsScriptError,
    build_organized_paper_payload,
    call_apps_script,
    get_apps_script_status,
    record_test_failure,
    update_apps_script_config,
)
from app.balancer import auto_balance_units, validate_blueprint
from app.exporters import export_paper_docx, export_paper_pdf
from app.llm_service import (
    answer_query,
    generate_questions_for_blueprint,
    get_provider_status,
    regenerate_single_question,
    update_provider_config,
)
from app.seed_data import CORE_OVERLAPPING_SECTIONS, EXAMS_DIRECTORY, TIER_OVERVIEW
from app.similarity import find_similar_questions
from app.syllabus_pipeline import (
    COLLEGE_COURSES,
    COLLEGE_PATTERNS,
    DEFAULT_SYLLABUS_TEXT,
    MESSY_SAMPLE_CSV,
    compute_analytics,
    detect_units,
    extract_syllabus_text,
    run_etl_pipeline,
    sanitize_question_suggestion,
)

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(
    title="PaperCraft Studio API",
    version="1.0.0",
    description="LLM-powered question paper generator, solution engine, and exam query studio.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _seed_initial_demo_paper() -> None:
    if db.list_papers():
        return
    bank = db.list_questions()
    preset = next((e for e in EXAMS_DIRECTORY if e["id"] == "ssc-cgl"), EXAMS_DIRECTORY[0])
    units = preset["units"]
    diff_mix = {"Easy": 30, "Medium": 50, "Hard": 20}
    # Create a concise 20-mark 8-question review-ready sample so review flow is snappy to inspect
    sample_units = [
        {"name": "Quantitative Aptitude", "marks": 4, "question_count": 2},
        {"name": "Reasoning", "marks": 4, "question_count": 2},
        {"name": "English Language", "marks": 4, "question_count": 2},
        {"name": "General Awareness", "marks": 4, "question_count": 2},
        {"name": "Indian Polity & Governance", "marks": 4, "question_count": 2},
    ]
    gen = generate_questions_for_blueprint(
        exam_name="SSC CGL Tier-1 Practice Set (Core Overlap)",
        units=sample_units,
        difficulty_mix=diff_mix,
        bank_questions=bank,
        exclude_used=True,
        similarity_threshold=0.65,
        preferred_type="MCQ",
        provider="demo",
    )
    questions = gen["questions"]
    # Mark first 2 as approved so user immediately sees progress (2/10) inside Teacher Review Gate
    for idx, q in enumerate(questions):
        if idx < 2:
            q["review_status"] = "approved"
            q["reviewer_note"] = "Answer key and step-by-step derivation verified."
    bal = validate_blueprint(20, sample_units, diff_mix, questions)
    saved = db.save_paper(
        {
            "id": "ppr-demo-2026",
            "paper_code": "SSC-CGL-2026-B1",
            "title": "SSC CGL & Core Overlap — Mock Paper B1",
            "exam_id": preset["id"],
            "exam_name": preset["name"],
            "tier": preset["tier"],
            "source_mode": "preset",
            "syllabus_notes": "Covers overlapping core sections shared across 1-Tier, 2-Tier, and 3-Tier exams.",
            "template_id": "ssc-cbt",
            "total_marks": 20,
            "duration_minutes": 30,
            "negative_marking": 0.5,
            "similarity_threshold": 0.65,
            "exclude_used": True,
            "blueprint": {"units": sample_units, "difficulty_mix": diff_mix, "preferred_type": "MCQ"},
            "questions": questions,
            "balance_report": bal,
            "status": "needs_review",
            "reviewer_name": "Dr. Ananya Rao",
            "review_notes": "Auto-assembled without prior used questions (QA-001, RE-001, EN-001, GA-001, PO-001 excluded).",
            "llm_provider": "demo",
        }
    )
    db.add_audit(saved["id"], "System", "generated", "Seeded balanced 20-mark mock paper excluding 5 previously used bank items.")
    db.add_audit(saved["id"], "Dr. Ananya Rao", "reviewed", "Verified and approved Q1 and Q2; remaining items queued for review.")


@app.on_event("startup")
def on_startup() -> None:
    db.init_db()
    _seed_initial_demo_paper()


def _extract_bearer(authorization: str | None, query_token: str | None = None) -> str | None:
    if authorization and authorization.lower().startswith("bearer "):
        tok = authorization[7:].strip()
        if tok:
            return tok
    if query_token and query_token.strip():
        return query_token.strip()
    return None


def _get_session_info(authorization: str | None, query_token: str | None = None) -> dict[str, Any] | None:
    token = _extract_bearer(authorization, query_token)
    return db.get_portal_session(token) if token else None


def _actor_name(authorization: str | None, fallback: str = "Dr. Ananya Rao") -> str:
    sess = _get_session_info(authorization)
    if sess and sess.get("display_name"):
        return sess["display_name"]
    return fallback


def _require_faculty(authorization: str | None, query_token: str | None = None) -> dict[str, Any]:
    sess = _get_session_info(authorization, query_token)
    if not sess or sess.get("portal_role") != "faculty":
        raise HTTPException(status_code=403, detail="Access denied: Faculty Portal authorization required.")
    return sess


_FACULTY_ONLY_PREFIXES = (
    "/api/pipeline",
    "/api/analytics",
    "/api/integrations/",
    "/api/settings/apps-script",
    "/api/questions/export/csv",
    "/api/audit",
)


@app.middleware("http")
async def portal_rbac_middleware(request, call_next):
    path = request.url.path
    method = request.method.upper()
    if path.startswith("/api/"):
        auth = request.headers.get("authorization")
        qtok = request.query_params.get("token")
        sess = _get_session_info(auth, qtok)
        if sess and sess.get("portal_role") == "student":
            blocked = any(path.startswith(p) for p in _FACULTY_ONLY_PREFIXES)
            if not blocked and path == "/api/questions" and method in ("POST", "PATCH", "DELETE"):
                blocked = True
            if not blocked and path.startswith("/api/questions/") and method in ("POST", "PATCH", "DELETE"):
                blocked = True
            if not blocked and path.startswith("/api/papers/") and (
                path.endswith("/generate")
                or path.endswith("/finalize")
                or path.endswith("/approve-all")
                or path.endswith("/flags")
                or "/questions/" in path
                or "/export/" in path
            ):
                blocked = True
            if not blocked and path.startswith("/api/templates") and method in ("POST", "PUT", "PATCH", "DELETE"):
                blocked = True
            if not blocked and path.startswith("/api/students") and method == "GET":
                blocked = True
            if blocked:
                from fastapi.responses import JSONResponse
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Access denied: Faculty Portal only."},
                )
    return await call_next(request)


# ---------------- Pydantic Request Models ----------------


class LoginRequest(BaseModel):
    email: str
    password: str


class SignupRequest(BaseModel):
    name: str
    email: str
    password: str = Field(min_length=4)
    role: str = "teacher"
    department: str = "Examination Cell"


class ProviderConfigRequest(BaseModel):
    provider: str | None = None
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    gemini_model: str | None = None
    openai_model: str | None = None


class UnitRule(BaseModel):
    name: str
    marks: int = Field(gt=0)
    question_count: int = Field(gt=0)


class BalanceCheckRequest(BaseModel):
    total_marks: int = Field(gt=0)
    units: list[UnitRule]
    difficulty_mix: dict[str, int] = Field(default_factory=lambda: {"Easy": 30, "Medium": 50, "Hard": 20})


class GeneratePaperRequest(BaseModel):
    title: str
    exam_id: str | None = None
    exam_name: str = "Custom Syllabus Paper"
    tier: str = "Custom"
    source_mode: str = "preset"
    syllabus_notes: str = ""
    template_id: str = "college-semester"
    total_marks: int = Field(gt=0)
    duration_minutes: int = 60
    negative_marking: float = 0.0
    similarity_threshold: float = 0.65
    exclude_used: bool = True
    allow_pyq: bool = False
    video_lock_required: bool = False
    paper_kind: str = "competitive"
    preferred_type: str = "Mixed"
    units: list[UnitRule]
    difficulty_mix: dict[str, int] = Field(default_factory=lambda: {"Easy": 30, "Medium": 50, "Hard": 20})
    provider: str | None = None


class SimilarityCheckRequest(BaseModel):
    text: str
    threshold: float = 0.65
    exclude_id: str | None = None


class CreateQuestionRequest(BaseModel):
    code: str | None = None
    exam_family: str = "Custom / College"
    tier: str = "Custom"
    unit: str
    question_type: str = "MCQ"
    difficulty: str = "Medium"
    marks: float = 2
    question_text: str
    options: list[str] = Field(default_factory=list)
    answer: str
    solution: str
    shortcut: str = ""
    force_allow_duplicate: bool = False


class UsageToggleRequest(BaseModel):
    paper_code: str | None = None
    reset: bool = False


class ReviewQuestionUpdate(BaseModel):
    review_status: str | None = None  # pending | approved | flagged
    reviewer_note: str | None = None
    flag_reason: str | None = None
    question_text: str | None = None
    options: list[str] | None = None
    answer: str | None = None
    solution: str | None = None
    shortcut: str | None = None
    marks: float | None = None
    difficulty: str | None = None


class FinalizePaperRequest(BaseModel):
    reviewer_name: str | None = None
    review_notes: str = ""
    mark_questions_used: bool = True


class UpdatePaperTemplateRequest(BaseModel):
    template_id: str


class SaveTemplateRequest(BaseModel):
    id: str | None = None
    name: str
    institution: str
    department: str = ""
    exam_code: str = "CUSTOM-2026"
    duration_label: str = "90 Minutes"
    instructions: list[str] | str = Field(default_factory=list)
    layout_style: str = "custom"
    show_marks_column: bool = True
    show_unit_tags: bool = True
    show_difficulty_tags: bool = False
    show_negative_marking: bool = False
    footer_text: str = ""


class ChatRequest(BaseModel):
    session_id: str = "default"
    message: str
    paper_id: str | None = None
    provider: str | None = None


class SubmitAttemptRequest(BaseModel):
    candidate_name: str | None = None
    student_roll: str = ""
    answers: dict[str, str] = Field(default_factory=dict)  # pq_id -> option letter ('A'..'D') or text response
    time_spent_seconds: int = 0
    attempt_mode: str = "full"  # full | wrong_retry
    question_ids: list[str] | None = None
    video_lock_used: bool = False
    violation_count: int = 0
    proctor_log: list[dict[str, Any]] = Field(default_factory=list)


class SelfScoreRequest(BaseModel):
    pq_id: str
    awarded_marks: float = Field(ge=0)


# ---------------- Health & Meta ----------------


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "service": "PaperCraft Studio"}


@app.get("/api/overview")
def overview() -> dict[str, Any]:
    questions = db.list_questions()
    papers = db.list_papers()
    templates = db.list_templates()
    attempts = db.list_attempts()
    used_q = sum(1 for q in questions if q["used_count"] > 0)
    final_papers = sum(1 for p in papers if p["status"] == "final")
    return {
        "counts": {
            "exams_total": len(EXAMS_DIRECTORY),
            "tier_1": sum(1 for e in EXAMS_DIRECTORY if e["tier"] == "1-Tier"),
            "tier_2": sum(1 for e in EXAMS_DIRECTORY if e["tier"] == "2-Tier"),
            "tier_3": sum(1 for e in EXAMS_DIRECTORY if e["tier"] == "3-Tier"),
            "questions_total": len(questions),
            "questions_used": used_q,
            "questions_available": len(questions) - used_q,
            "papers_total": len(papers),
            "papers_final": final_papers,
            "papers_review": len(papers) - final_papers,
            "templates_total": len(templates),
            "attempts_total": len(attempts),
        },
        "provider": get_provider_status(),
        "demo_accounts": db.list_demo_users(),
        "audit": db.list_audit(limit=12),
    }


# ---------------- Auth (Local Teacher Sessions) ----------------


@app.post("/api/auth/login")
def login(payload: LoginRequest) -> dict[str, Any]:
    res = db.authenticate_user(payload.email, payload.password)
    if not res:
        raise HTTPException(status_code=401, detail="Invalid email or password.")
    return res


@app.post("/api/auth/signup")
def signup(payload: SignupRequest) -> dict[str, Any]:
    try:
        return db.create_user(payload.name, payload.email, payload.password, payload.role, payload.department)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Could not create account (email may already exist): {exc}")


@app.get("/api/auth/me")
def me(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    token = authorization[7:].strip() if authorization and authorization.lower().startswith("bearer ") else None
    user = db.get_user_by_token(token)
    if not user:
        return {"user": None}
    return {"user": user}


# ---------------- Provider Settings ----------------


@app.get("/api/settings/provider")
def get_settings() -> dict[str, Any]:
    return get_provider_status()


@app.post("/api/settings/provider")
def save_settings(payload: ProviderConfigRequest) -> dict[str, Any]:
    return update_provider_config(
        provider=payload.provider,
        gemini_api_key=payload.gemini_api_key,
        openai_api_key=payload.openai_api_key,
        gemini_model=payload.gemini_model,
        openai_model=payload.openai_model,
    )


# ---------------- Exams Directory (PDF Knowledge Base) ----------------


@app.get("/api/exams")
def get_exams(
    tier: str | None = Query(default=None),
    interview: bool | None = Query(default=None),
    search: str | None = Query(default=None),
) -> dict[str, Any]:
    items = EXAMS_DIRECTORY
    if tier and tier != "All":
        items = [e for e in items if e["tier"].lower() == tier.lower()]
    if interview is not None:
        items = [e for e in items if e["interview"] == interview]
    if search and search.strip():
        s = search.strip().lower()
        items = [
            e for e in items
            if s in e["name"].lower()
            or s in e["short_name"].lower()
            or s in e["category"].lower()
            or s in e["flow"].lower()
            or s in e["posts"].lower()
            or s in e["notes"].lower()
        ]
    return {
        "tiers": TIER_OVERVIEW,
        "core_overlap": CORE_OVERLAPPING_SECTIONS,
        "exams": items,
    }


# ---------------- Blueprint Validation & Auto-Balance ----------------


@app.post("/api/blueprint/validate")
def blueprint_validate(payload: BalanceCheckRequest) -> dict[str, Any]:
    return validate_blueprint(
        total_marks=payload.total_marks,
        units=[u.model_dump() for u in payload.units],
        difficulty_mix=payload.difficulty_mix,
    )


@app.post("/api/blueprint/auto-balance")
def blueprint_auto_balance(payload: BalanceCheckRequest) -> dict[str, Any]:
    balanced = auto_balance_units(payload.total_marks, [u.model_dump() for u in payload.units])
    report = validate_blueprint(payload.total_marks, balanced, payload.difficulty_mix)
    return {"units": balanced, "report": report}


# ---------------- Question Bank & Similarity ----------------


@app.get("/api/questions")
def get_questions(
    unit: str | None = Query(default=None),
    difficulty: str | None = Query(default=None),
    status: str | None = Query(default=None),  # available | used
    search: str | None = Query(default=None),
) -> dict[str, Any]:
    qs = db.list_questions()
    units = sorted({q["unit"] for q in qs})
    if unit and unit != "All":
        qs = [q for q in qs if q["unit"] == unit]
    if difficulty and difficulty != "All":
        qs = [q for q in qs if q["difficulty"] == difficulty]
    if status == "available":
        qs = [q for q in qs if q["used_count"] == 0]
    elif status == "used":
        qs = [q for q in qs if q["used_count"] > 0]
    if search and search.strip():
        s = search.strip().lower()
        qs = [
            q for q in qs
            if s in q["question_text"].lower()
            or s in q["code"].lower()
            or s in q["exam_family"].lower()
            or s in q["unit"].lower()
            or s in q["solution"].lower()
        ]
    return {"units": units, "questions": qs}


@app.post("/api/questions/similarity-check")
def check_similarity(payload: SimilarityCheckRequest) -> dict[str, Any]:
    bank = db.list_questions()
    exclude = {payload.exclude_id} if payload.exclude_id else set()
    return find_similar_questions(payload.text, bank, threshold=payload.threshold, exclude_ids=exclude, top_k=6)


@app.post("/api/questions")
def create_question(payload: CreateQuestionRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    bank = db.list_questions()
    sim = find_similar_questions(payload.question_text, bank, threshold=0.65, top_k=3)
    if sim["is_duplicate"] and not payload.force_allow_duplicate:
        raise HTTPException(
            status_code=409,
            detail={
                "message": f"Blocked duplicate question ({sim['max_percent']}% similar to {sim['closest_match']['code']}).",
                "similarity": sim,
            },
        )
    created = db.add_question(payload.model_dump())
    db.add_audit(None, _actor_name(authorization), "bank_add", f"Added question {created['code']} ({created['unit']}).")
    return {"question": created, "similarity": sim}


@app.post("/api/questions/{q_id}/usage")
def toggle_question_usage(q_id: str, payload: UsageToggleRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    updated = db.update_question_usage(q_id, paper_code=payload.paper_code, reset=payload.reset)
    if not updated:
        raise HTTPException(status_code=404, detail="Question not found.")
    action = "Reset usage status" if payload.reset else f"Marked used ({payload.paper_code or 'manual'})"
    db.add_audit(None, _actor_name(authorization), "usage_update", f"{updated['code']}: {action}.")
    return updated


@app.delete("/api/questions/{q_id}")
def remove_question(q_id: str) -> dict[str, Any]:
    if not db.delete_question(q_id):
        raise HTTPException(status_code=404, detail="Question not found.")
    return {"deleted": True}


# ---------------- Papers: Generation, Review Gate, Finalize & Export ----------------


def _strip_paper_answers(paper: dict[str, Any]) -> dict[str, Any]:
    safe_p = dict(paper)
    safe_p["questions"] = [
        {k: v for k, v in q.items() if k not in ("answer", "solution", "shortcut")}
        for q in paper.get("questions", [])
    ]
    return safe_p


@app.get("/api/papers")
def get_papers(authorization: str | None = Header(default=None)) -> list[dict[str, Any]]:
    papers = db.list_papers()
    sess = _get_session_info(authorization)
    if sess and sess.get("portal_role") == "student":
        return [_strip_paper_answers(p) for p in papers]
    return papers


@app.get("/api/papers/{paper_id}")
def get_paper_detail(paper_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    sess = _get_session_info(authorization)
    if sess and sess.get("portal_role") == "student":
        return _strip_paper_answers(paper)
    return paper


@app.post("/api/exams/{exam_id}/practice")
def open_or_create_practice_exam(
    exam_id: str,
    fresh: bool = Query(default=False),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Allow students (and faculty) to immediately launch any exam from the 37+ exam directory."""
    ex = next((e for e in EXAMS_DIRECTORY if e["id"] == exam_id), None)
    if not ex:
        raise HTTPException(status_code=404, detail="Exam track not found.")

    sess = _get_session_info(authorization)
    is_student = bool(sess and sess.get("portal_role") == "student")

    if not fresh:
        existing = next((p for p in db.list_papers() if p.get("exam_id") == exam_id), None)
        if existing:
            if is_student and sess.get("student_roll"):
                db.log_student_event(sess["student_roll"], f"Opened exam: {existing['paper_code']} ({ex['short_name']})")
            return {
                "paper": _strip_paper_answers(existing) if is_student else existing,
                "existing": True,
            }

    total_marks = int(ex.get("default_marks") or 40)
    raw_units = ex.get("units") or [
        {"name": "Quantitative Aptitude", "marks": total_marks // 4, "question_count": 2},
        {"name": "Reasoning", "marks": total_marks // 4, "question_count": 2},
        {"name": "English Language", "marks": total_marks // 4, "question_count": 2},
        {"name": "General Awareness", "marks": total_marks - 3 * (total_marks // 4), "question_count": 2},
    ]
    unit_dicts = [
        {"name": str(u["name"]), "marks": int(u["marks"]), "question_count": max(1, int(u.get("question_count") or 1))}
        for u in raw_units
    ]
    diff_mix = {"Easy": 30, "Medium": 50, "Hard": 20}
    provider = get_provider_status()["active_provider"]
    bank = [q for q in db.list_questions() if not q.get("needs_review")]

    gen = generate_questions_for_blueprint(
        exam_name=ex["name"],
        units=unit_dicts,
        difficulty_mix=diff_mix,
        bank_questions=bank,
        syllabus_notes=ex.get("notes", ""),
        exclude_used=False,
        similarity_threshold=0.65,
        preferred_type=ex.get("question_type", "Mixed"),
        provider=provider,
    )
    questions = gen["questions"]
    post_check = validate_blueprint(total_marks, unit_dicts, diff_mix, questions)
    code_prefix = exam_id.upper().replace("-", "")[:6]
    paper_code = f"{code_prefix}-{datetime.now().strftime('%y%m')}-{uuid.uuid4().hex[:3].upper()}"

    saved = db.save_paper(
        {
            "paper_code": paper_code,
            "title": f"{ex['short_name']} — Practice Paper ({datetime.now().year})",
            "exam_id": exam_id,
            "exam_name": ex["name"],
            "tier": ex.get("tier", "Custom"),
            "source_mode": "preset",
            "syllabus_notes": ex.get("notes", ""),
            "template_id": ex.get("recommended_template", "college-semester"),
            "total_marks": total_marks,
            "duration_minutes": int(ex.get("duration_minutes") or 60),
            "negative_marking": float(ex.get("negative_marking") or 0),
            "similarity_threshold": 0.65,
            "exclude_used": False,
            "paper_kind": "college" if ex.get("tier") == "Custom" else "competitive",
            "is_published": True,
            "video_lock_required": False,
            "blueprint": {
                "units": unit_dicts,
                "difficulty_mix": diff_mix,
                "preferred_type": ex.get("question_type", "Mixed"),
                "allow_pyq": True,
            },
            "questions": questions,
            "balance_report": post_check,
            "status": "needs_review",
            "reviewer_name": "",
            "review_notes": gen.get("fallback_note", ""),
            "llm_provider": gen["provider_used"],
        }
    )
    actor = _actor_name(authorization)
    if is_student and sess.get("student_roll"):
        db.log_student_event(sess["student_roll"], f"Started practice exam: {saved['paper_code']} ({ex['short_name']})")
    db.add_audit(
        saved["id"],
        actor,
        "practice_generated",
        f"Opened practice set ({len(questions)} questions, {total_marks} marks) for {ex['short_name']}.",
    )
    return {
        "paper": _strip_paper_answers(saved) if is_student else saved,
        "existing": False,
    }


@app.post("/api/papers/generate")
def generate_paper(payload: GeneratePaperRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    unit_dicts = [u.model_dump() for u in payload.units]
    pre_check = validate_blueprint(payload.total_marks, unit_dicts, payload.difficulty_mix)
    if not pre_check["is_valid"]:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "Blueprint failed balance validation (IGNITE-2026 Rule 02).",
                "balance_report": pre_check,
            },
        )

    provider = payload.provider or get_provider_status()["active_provider"]
    raw_bank = db.list_questions()
    bank = [
        q for q in raw_bank
        if not q.get("needs_review")
        and (payload.allow_pyq or str(q.get("source", "")).lower() != "pyq")
    ]
    gen = generate_questions_for_blueprint(
        exam_name=payload.exam_name or payload.title,
        units=unit_dicts,
        difficulty_mix=payload.difficulty_mix,
        bank_questions=bank,
        syllabus_notes=payload.syllabus_notes,
        exclude_used=payload.exclude_used,
        similarity_threshold=payload.similarity_threshold,
        preferred_type=payload.preferred_type,
        provider=provider,
    )
    questions = gen["questions"]
    post_check = validate_blueprint(payload.total_marks, unit_dicts, payload.difficulty_mix, questions)
    code_prefix = (payload.exam_id or "CUSTOM").upper().replace("-", "")[:6]
    paper_code = f"{code_prefix}-{datetime.now().strftime('%y%m')}-{uuid.uuid4().hex[:3].upper()}"

    saved = db.save_paper(
        {
            "paper_code": paper_code,
            "title": payload.title.strip(),
            "exam_id": payload.exam_id,
            "exam_name": payload.exam_name,
            "tier": payload.tier,
            "source_mode": payload.source_mode,
            "syllabus_notes": payload.syllabus_notes,
            "template_id": payload.template_id,
            "total_marks": payload.total_marks,
            "duration_minutes": payload.duration_minutes,
            "negative_marking": payload.negative_marking,
            "similarity_threshold": payload.similarity_threshold,
            "exclude_used": payload.exclude_used,
            "paper_kind": payload.paper_kind or "competitive",
            "video_lock_required": payload.video_lock_required,
            "blueprint": {
                "units": unit_dicts,
                "difficulty_mix": payload.difficulty_mix,
                "preferred_type": payload.preferred_type,
                "allow_pyq": payload.allow_pyq,
            },
            "questions": questions,
            "balance_report": post_check,
            "status": "needs_review",
            "reviewer_name": "",
            "review_notes": gen.get("fallback_note", ""),
            "llm_provider": gen["provider_used"],
        }
    )
    actor = _actor_name(authorization)
    db.add_audit(
        saved["id"],
        actor,
        "generated",
        f"Generated {len(questions)} questions ({payload.total_marks} marks) via {gen['provider_used']}. Queued for teacher review.",
    )
    return {
        "paper": saved,
        "fallback_note": gen.get("fallback_note", ""),
    }


@app.patch("/api/papers/{paper_id}/questions/{pq_id}")
def review_update_question(
    paper_id: str,
    pq_id: str,
    payload: ReviewQuestionUpdate,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    questions = paper["questions"]
    target = next((q for q in questions if q["id"] == pq_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Question not found in paper.")

    update = payload.model_dump(exclude_none=True)
    for key in ("review_status", "reviewer_note", "flag_reason", "question_text", "options", "answer", "solution", "shortcut", "marks", "difficulty"):
        if key in update:
            target[key] = update[key]

    # Re-run similarity check if question wording was edited
    if "question_text" in update:
        bank = db.list_questions()
        sim = find_similar_questions(
            target["question_text"],
            bank,
            threshold=paper["similarity_threshold"],
            exclude_ids={target.get("bank_id")} if target.get("bank_id") else set(),
            top_k=1,
        )
        target["similarity_percent"] = sim["max_percent"]
        target["similarity_flagged"] = sim["is_duplicate"]
        target["closest_match_code"] = sim["closest_match"]["code"] if sim["closest_match"] else ""

    # Recompute balance report
    bp = paper.get("blueprint", {})
    paper["balance_report"] = validate_blueprint(
        int(paper["total_marks"]),
        bp.get("units", []),
        bp.get("difficulty_mix"),
        questions,
    )
    if paper["status"] == "final" and target.get("review_status") != "approved":
        paper["status"] = "needs_review"
    saved = db.save_paper(paper)
    action_label = update.get("review_status") or "edited"
    db.add_audit(paper_id, _actor_name(authorization), f"review_{action_label}", f"{target.get('code', pq_id)}: updated ({action_label}).")
    return saved


@app.post("/api/papers/{paper_id}/questions/{pq_id}/regenerate")
def regenerate_paper_question(
    paper_id: str,
    pq_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    questions = paper["questions"]
    idx = next((i for i, q in enumerate(questions) if q["id"] == pq_id), None)
    if idx is None:
        raise HTTPException(status_code=404, detail="Question not found in paper.")

    bank = db.list_questions()
    replacement = regenerate_single_question(
        target_question=questions[idx],
        existing_paper_questions=questions,
        bank_questions=bank,
        syllabus_notes=paper.get("syllabus_notes", ""),
        similarity_threshold=paper["similarity_threshold"],
        provider=get_provider_status()["active_provider"],
    )
    questions[idx] = replacement
    bp = paper.get("blueprint", {})
    paper["balance_report"] = validate_blueprint(
        int(paper["total_marks"]), bp.get("units", []), bp.get("difficulty_mix"), questions
    )
    paper["status"] = "needs_review"
    saved = db.save_paper(paper)
    db.add_audit(paper_id, _actor_name(authorization), "regenerated", f"Replaced question with {replacement['code']} (similarity {replacement['similarity_percent']}%).")
    return saved


@app.post("/api/papers/{paper_id}/approve-all")
def approve_all_questions(paper_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    for q in paper["questions"]:
        if q.get("review_status") != "approved":
            q["review_status"] = "approved"
            q["flag_reason"] = ""
            if not q.get("reviewer_note"):
                q["reviewer_note"] = "Batch approved during teacher verification."
    saved = db.save_paper(paper)
    db.add_audit(paper_id, _actor_name(authorization), "approve_all", f"Approved all {len(paper['questions'])} questions.")
    return saved


@app.post("/api/papers/{paper_id}/finalize")
def finalize_paper(
    paper_id: str,
    payload: FinalizePaperRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    unapproved = [i + 1 for i, q in enumerate(paper["questions"]) if q.get("review_status") != "approved"]
    if unapproved:
        raise HTTPException(
            status_code=409,
            detail={
                "message": f"Teacher Review Gate (IGNITE-2026 Rule 03): {len(unapproved)} question(s) still need approval (Q{', Q'.join(map(str, unapproved))}).",
                "unapproved": unapproved,
            },
        )
    if not paper.get("balance_report", {}).get("is_valid", False):
        raise HTTPException(
            status_code=409,
            detail={
                "message": "Paper marks/unit balance must pass before finalizing (IGNITE-2026 Rule 02).",
                "balance_report": paper.get("balance_report"),
            },
        )

    actor = payload.reviewer_name or _actor_name(authorization)
    paper["status"] = "final"
    paper["reviewer_name"] = actor
    paper["review_notes"] = payload.review_notes
    paper["published_at"] = db.utc_now()
    saved = db.save_paper(paper)

    marked_count = 0
    if payload.mark_questions_used:
        for q in paper["questions"]:
            if q.get("bank_id"):
                db.update_question_usage(q["bank_id"], paper_code=paper["paper_code"], reset=False)
                marked_count += 1
    db.add_audit(
        paper_id,
        actor,
        "finalized",
        f"Marked paper OFFICIAL FINAL. Logged {marked_count} bank question(s) as Used to prevent repeats.",
    )
    gas_sync: dict[str, Any] | None = None
    gas_cfg = get_apps_script_status()
    if gas_cfg.get("configured") and gas_cfg.get("auto_email_reports") and gas_cfg.get("default_email_recipient"):
        try:
            gas_sync = call_apps_script(
                "send_email",
                {
                    "recipient_email": gas_cfg["default_email_recipient"],
                    "subject": f"PaperCraft Finalized: {saved['paper_code']} — {saved['title']}",
                    "html_body": (
                        f"<div style='font-family:Arial,sans-serif;color:#172554'>"
                        f"<h2 style='color:#7C3AED'>Official Final Paper Ready</h2>"
                        f"<p><strong>{html.escape(saved['title'])}</strong> ({html.escape(saved['paper_code'])}) "
                        f"has been approved by {html.escape(actor)} ({len(saved['questions'])} questions, {saved['total_marks']} marks).</p>"
                        f"<p style='font-size:12px;color:#64748B'>Note: Answer keys are withheld from notification emails.</p></div>"
                    ),
                    "email_type": "finalized_notice",
                },
                timeout=12,
            )
        except AppsScriptError as exc:
            gas_sync = {"ok": False, "error": str(exc)}
    return {"paper": saved, "marked_used_count": marked_count, "apps_script_sync": gas_sync}


@app.patch("/api/papers/{paper_id}/template")
def update_paper_template(paper_id: str, payload: UpdatePaperTemplateRequest) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    tpl = db.get_template(payload.template_id)
    if not tpl:
        raise HTTPException(status_code=404, detail="Template not found.")
    paper["template_id"] = payload.template_id
    return db.save_paper(paper)


@app.delete("/api/papers/{paper_id}")
def delete_paper(paper_id: str) -> dict[str, Any]:
    if not db.delete_paper(paper_id):
        raise HTTPException(status_code=404, detail="Paper not found.")
    return {"deleted": True}


@app.get("/api/papers/{paper_id}/export/{fmt}")
def export_paper(
    paper_id: str,
    fmt: str,
    mode: str = Query(default="paper"),
    template_id: str | None = Query(default=None),
) -> Response:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    tpl = db.get_template(template_id or paper["template_id"]) or db.list_templates()[0]
    safe_mode = mode if mode in ("paper", "solutions", "combined") else "paper"
    slug = f"{paper['paper_code']}-{safe_mode}"

    if fmt.lower() == "pdf":
        data = export_paper_pdf(paper, tpl, mode=safe_mode)
        return Response(
            content=data,
            media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="{slug}.pdf"'},
        )
    if fmt.lower() == "docx":
        data = export_paper_docx(paper, tpl, mode=safe_mode)
        return Response(
            content=data,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={"Content-Disposition": f'attachment; filename="{slug}.docx"'},
        )
    raise HTTPException(status_code=400, detail="Unsupported format. Use 'pdf' or 'docx'.")


# ---------------- Templates ----------------


@app.get("/api/templates")
def get_templates() -> list[dict[str, Any]]:
    return db.list_templates()


@app.post("/api/templates")
def save_template(payload: SaveTemplateRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    tpl = db.save_template(payload.model_dump())
    db.add_audit(None, _actor_name(authorization), "template_save", f"Saved format template '{tpl['name']}'.")
    return tpl


# ---------------- Context-Aware Query Bot ----------------


@app.get("/api/chat/history")
def chat_history(session_id: str = Query(default="default")) -> list[dict[str, Any]]:
    return db.get_chat_history(session_id)


@app.delete("/api/chat/history")
def chat_clear(session_id: str = Query(default="default")) -> dict[str, Any]:
    db.clear_chat(session_id)
    return {"cleared": True}


@app.post("/api/chat")
def chat_ask(payload: ChatRequest) -> dict[str, Any]:
    if not payload.message.strip():
        raise HTTPException(status_code=400, detail="Message cannot be empty.")
    active_paper = db.get_paper(payload.paper_id) if payload.paper_id else None
    bank = db.list_questions()
    provider = payload.provider or get_provider_status()["active_provider"]

    db.append_chat(payload.session_id, "user", payload.message.strip())
    result = answer_query(payload.message, active_paper=active_paper, bank_questions=bank, provider=provider)
    db.append_chat(payload.session_id, "assistant", result["reply"], sources=result["sources"])
    return result


# ---------------- Audit Log ----------------


@app.get("/api/audit")
def audit_entries(paper_id: str | None = Query(default=None)) -> list[dict[str, Any]]:
    return db.list_audit(paper_id=paper_id, limit=40)


# ---------------- Take Exam (Answers Hidden) & Performance Evaluation ----------------


def _extract_correct_option_letter(answer_str: str, options: list[str]) -> str | None:
    ans = (answer_str or "").strip()
    if not ans:
        return None
    m = re.match(r"^\(?([A-Da-d])\)?[\)\.\:\-\s]", ans)
    if m:
        return m.group(1).upper()
    if len(ans) == 1 and ans.upper() in "ABCD":
        return ans.upper()
    ans_low = ans.lower()
    for i, opt in enumerate(options or []):
        if opt.strip().lower() == ans_low and i < 4:
            return "ABCD"[i]
    return None


def _readiness_band(score_pct: float) -> str:
    if score_pct >= 85:
        return "Exam Ready"
    if score_pct >= 70:
        return "Strong"
    if score_pct >= 50:
        return "Developing"
    return "Needs Practice"


def _recompute_evaluation_summary(items: list[dict[str, Any]], neg_mark: float) -> dict[str, Any]:
    total_q = len(items)
    attempted = 0
    correct = 0
    wrong = 0
    skipped = 0
    pending_manual = 0
    max_marks = 0.0
    raw_score = 0.0
    neg_deducted = 0.0

    unit_stats: dict[str, dict[str, Any]] = {}
    diff_stats: dict[str, dict[str, Any]] = {}

    for it in items:
        marks = float(it.get("marks", 0) or 0)
        max_marks += marks
        unit = it.get("unit", "General")
        diff = it.get("difficulty", "Medium")
        u_row = unit_stats.setdefault(unit, {"unit": unit, "total": 0, "correct": 0, "wrong": 0, "skipped": 0, "pending": 0, "earned": 0.0, "max_marks": 0.0})
        d_row = diff_stats.setdefault(diff, {"difficulty": diff, "total": 0, "correct": 0, "wrong": 0, "skipped": 0, "earned": 0.0, "max_marks": 0.0})
        u_row["total"] += 1
        u_row["max_marks"] += marks
        d_row["total"] += 1
        d_row["max_marks"] += marks

        st = it.get("status")
        earned = float(it.get("awarded_marks", 0) or 0)
        if st == "skipped":
            skipped += 1
            u_row["skipped"] += 1
            d_row["skipped"] += 1
        elif st == "correct":
            attempted += 1
            correct += 1
            raw_score += earned
            u_row["correct"] += 1
            d_row["correct"] += 1
            u_row["earned"] += earned
            d_row["earned"] += earned
        elif st == "wrong":
            attempted += 1
            wrong += 1
            pen = float(it.get("penalty", 0) or 0)
            neg_deducted += pen
            u_row["wrong"] += 1
            d_row["wrong"] += 1
            u_row["earned"] -= pen
            d_row["earned"] -= pen
        elif st == "manual_graded":
            attempted += 1
            if earned >= marks * 0.6:
                correct += 1
                u_row["correct"] += 1
                d_row["correct"] += 1
            elif earned == 0:
                wrong += 1
                u_row["wrong"] += 1
                d_row["wrong"] += 1
            raw_score += earned
            u_row["earned"] += earned
            d_row["earned"] += earned
        else:
            attempted += 1
            pending_manual += 1
            u_row["pending"] += 1

    net_score = round(raw_score - neg_deducted, 2)
    scored_obj = correct + wrong
    accuracy = round((correct / scored_obj) * 100, 1) if scored_obj > 0 else 0.0
    score_pct = round(max(0.0, (net_score / max_marks) * 100), 1) if max_marks > 0 else 0.0

    unit_breakdown = []
    for u in unit_stats.values():
        denom = u["correct"] + u["wrong"]
        unit_breakdown.append({
            **u,
            "earned": round(u["earned"], 2),
            "max_marks": round(u["max_marks"], 2),
            "accuracy_percent": round((u["correct"] / denom) * 100, 1) if denom > 0 else 0.0,
            "score_percent": round(max(0.0, (u["earned"] / u["max_marks"]) * 100), 1) if u["max_marks"] > 0 else 0.0,
        })
    unit_breakdown.sort(key=lambda r: r["score_percent"], reverse=True)

    diff_breakdown = []
    for d_name in ("Easy", "Medium", "Hard"):
        if d_name in diff_stats:
            d = diff_stats[d_name]
            denom = d["correct"] + d["wrong"]
            diff_breakdown.append({
                **d,
                "earned": round(d["earned"], 2),
                "max_marks": round(d["max_marks"], 2),
                "accuracy_percent": round((d["correct"] / denom) * 100, 1) if denom > 0 else 0.0,
            })

    strong_units = [u["unit"] for u in unit_breakdown if u["score_percent"] >= 70 and (u["correct"] + u["wrong"]) > 0]
    weak_units = [u["unit"] for u in unit_breakdown if u["score_percent"] < 50 and (u["correct"] + u["wrong"] + u["skipped"]) > 0]

    return {
        "total_questions": total_q,
        "attempted_count": attempted,
        "correct_count": correct,
        "wrong_count": wrong,
        "skipped_count": skipped,
        "pending_manual_count": pending_manual,
        "max_marks": round(max_marks, 2),
        "raw_score": round(raw_score, 2),
        "negative_deducted": round(neg_deducted, 2),
        "net_score": net_score,
        "accuracy_percent": accuracy,
        "score_percent": score_pct,
        "readiness_band": _readiness_band(score_pct),
        "negative_marking_rule": neg_mark,
        "unit_breakdown": unit_breakdown,
        "difficulty_breakdown": diff_breakdown,
        "strong_units": strong_units,
        "weak_units": weak_units,
        "items": items,
    }


@app.get("/api/papers/{paper_id}/take")
def get_paper_for_taking(
    paper_id: str,
    ids: str | None = Query(default=None, description="Optional comma-separated pq_ids for wrong-question retry"),
) -> dict[str, Any]:
    """Return paper questions WITHOUT answer keys, solutions, or shortcuts so users test genuinely."""
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    allowed = {x.strip() for x in ids.split(",") if x.strip()} if ids else None
    sanitized_questions = []
    for idx, q in enumerate(paper["questions"], start=1):
        if allowed is not None and q["id"] not in allowed:
            continue
        sanitized_questions.append({
            "id": q["id"],
            "number": idx,
            "code": q.get("code", ""),
            "unit": q["unit"],
            "question_type": q["question_type"],
            "difficulty": q["difficulty"],
            "marks": q["marks"],
            "question_text": q["question_text"],
            "options": q.get("options", []),
        })
    return {
        "id": paper["id"],
        "paper_code": paper["paper_code"],
        "title": paper["title"],
        "tier": paper.get("tier", "Custom"),
        "duration_minutes": paper.get("duration_minutes", 60),
        "negative_marking": paper.get("negative_marking", 0),
        "video_lock_required": bool(paper.get("video_lock_required")),
        "is_published": bool(paper.get("is_published")),
        "total_marks": round(sum(float(q["marks"]) for q in sanitized_questions), 2),
        "question_count": len(sanitized_questions),
        "questions": sanitized_questions,
    }


@app.post("/api/papers/{paper_id}/submit-attempt")
def submit_paper_attempt(
    paper_id: str,
    payload: SubmitAttemptRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Grade submitted answers server-side and unlock Answer Key & Step-by-Step Solutions."""
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")

    neg_mark = float(paper.get("negative_marking", 0) or 0)
    subset = set(payload.question_ids) if payload.question_ids else None
    graded_items: list[dict[str, Any]] = []

    for idx, q in enumerate(paper["questions"], start=1):
        pq_id = q["id"]
        if subset is not None and pq_id not in subset:
            continue
        user_val = str(payload.answers.get(pq_id, "") or "").strip()
        is_mcq = q.get("question_type") == "MCQ" and bool(q.get("options"))
        marks = float(q.get("marks", 0) or 0)
        correct_letter = _extract_correct_option_letter(q.get("answer", ""), q.get("options", [])) if is_mcq else None

        if not user_val:
            status = "skipped"
            awarded = 0.0
            penalty = 0.0
        elif is_mcq:
            chosen = user_val.upper() if len(user_val) == 1 else user_val
            if chosen == correct_letter or user_val.strip().lower() == str(q.get("answer", "")).strip().lower():
                status = "correct"
                awarded = marks
                penalty = 0.0
            else:
                status = "wrong"
                awarded = 0.0
                penalty = neg_mark
        else:
            status = "pending_manual"
            awarded = 0.0
            penalty = 0.0

        graded_items.append({
            "pq_id": pq_id,
            "number": idx,
            "code": q.get("code", ""),
            "unit": q["unit"],
            "question_type": q["question_type"],
            "difficulty": q["difficulty"],
            "marks": marks,
            "question_text": q["question_text"],
            "options": q.get("options", []),
            "user_answer": user_val,
            "correct_letter": correct_letter,
            "correct_answer": q.get("answer", ""),
            "solution": q.get("solution", ""),
            "shortcut": q.get("shortcut", ""),
            "status": status,
            "awarded_marks": awarded,
            "penalty": penalty,
        })

    if not graded_items:
        raise HTTPException(status_code=400, detail="No questions found to evaluate.")

    summary = _recompute_evaluation_summary(graded_items, neg_mark)
    candidate = (payload.candidate_name or "").strip() or _actor_name(authorization, fallback="Student")

    attempt = db.save_attempt({
        "paper_id": paper["id"],
        "paper_code": paper["paper_code"],
        "paper_title": paper["title"],
        "tier": paper.get("tier", "Custom"),
        "candidate_name": candidate,
        "student_roll": (payload.student_roll or "").strip().upper(),
        "attempt_mode": payload.attempt_mode,
        "total_questions": summary["total_questions"],
        "attempted_count": summary["attempted_count"],
        "correct_count": summary["correct_count"],
        "wrong_count": summary["wrong_count"],
        "skipped_count": summary["skipped_count"],
        "pending_manual_count": summary["pending_manual_count"],
        "max_marks": summary["max_marks"],
        "raw_score": summary["raw_score"],
        "negative_deducted": summary["negative_deducted"],
        "net_score": summary["net_score"],
        "accuracy_percent": summary["accuracy_percent"],
        "score_percent": summary["score_percent"],
        "time_spent_seconds": max(0, int(payload.time_spent_seconds)),
        "video_lock_used": payload.video_lock_used,
        "violation_count": max(0, int(payload.violation_count)),
        "proctor_log": payload.proctor_log[:50],
        "answers": payload.answers,
        "evaluation": summary,
    })
    if payload.student_roll.strip():
        vl_tag = f" [Video Lock: {int(payload.violation_count)} flag(s)]" if payload.video_lock_used else ""
        db.log_student_event(
            payload.student_roll,
            f"Submitted {paper['paper_code']}: {attempt['net_score']:g}/{attempt['max_marks']:g} marks ({attempt['accuracy_percent']}% acc){vl_tag}",
        )
    db.add_audit(
        paper["id"],
        candidate,
        "attempt_submitted",
        f"Completed attempt ({attempt['net_score']:g}/{attempt['max_marks']:g} marks, {attempt['accuracy_percent']}% accuracy{', Video Lock' if payload.video_lock_used else ''}). Keys unlocked.",
    )
    gas_cfg = get_apps_script_status()
    if gas_cfg.get("configured") and gas_cfg.get("auto_log_attempts"):
        recipient = gas_cfg.get("default_email_recipient", "")
        try:
            gas_res = call_apps_script(
                "log_attempt",
                {
                    "attempt": attempt,
                    "send_email": bool(gas_cfg.get("auto_email_reports") and recipient),
                    "recipient_email": recipient,
                },
                timeout=12,
            )
            attempt["apps_script_sync"] = {"ok": True, "sheet_url": gas_res.get("sheet_url", ""), "emailed": gas_res.get("emailed", False)}
        except AppsScriptError as exc:
            attempt["apps_script_sync"] = {"ok": False, "error": str(exc)}
    return attempt


@app.get("/api/attempts")
def list_all_attempts(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    attempts = db.list_attempts()
    sess = _get_session_info(authorization)
    if sess and sess.get("portal_role") == "student":
        roll = (sess.get("student_roll") or "").strip().upper()
        attempts = [a for a in attempts if (a.get("student_roll") or "").strip().upper() == roll]
    if not attempts:
        return {
            "summary": {
                "total_attempts": 0,
                "avg_score_percent": 0.0,
                "avg_accuracy_percent": 0.0,
                "total_correct": 0,
                "total_wrong": 0,
                "total_skipped": 0,
                "best_score_percent": 0.0,
                "unit_aggregates": [],
            },
            "attempts": [],
        }
    total_correct = sum(a["correct_count"] for a in attempts)
    total_wrong = sum(a["wrong_count"] for a in attempts)
    total_skipped = sum(a["skipped_count"] for a in attempts)
    avg_score = round(sum(a["score_percent"] for a in attempts) / len(attempts), 1)
    avg_acc = round(sum(a["accuracy_percent"] for a in attempts) / len(attempts), 1)
    best_score = max(a["score_percent"] for a in attempts)

    unit_acc: dict[str, dict[str, Any]] = {}
    for a in attempts:
        for u in a.get("evaluation", {}).get("unit_breakdown", []):
            row = unit_acc.setdefault(u["unit"], {"unit": u["unit"], "correct": 0, "wrong": 0, "skipped": 0, "earned": 0.0, "max_marks": 0.0})
            row["correct"] += u.get("correct", 0)
            row["wrong"] += u.get("wrong", 0)
            row["skipped"] += u.get("skipped", 0)
            row["earned"] += float(u.get("earned", 0))
            row["max_marks"] += float(u.get("max_marks", 0))
    unit_agg = []
    for row in unit_acc.values():
        denom = row["correct"] + row["wrong"]
        unit_agg.append({
            **row,
            "earned": round(row["earned"], 2),
            "max_marks": round(row["max_marks"], 2),
            "accuracy_percent": round((row["correct"] / denom) * 100, 1) if denom > 0 else 0.0,
            "score_percent": round(max(0.0, (row["earned"] / row["max_marks"]) * 100), 1) if row["max_marks"] > 0 else 0.0,
        })
    unit_agg.sort(key=lambda r: r["score_percent"], reverse=True)

    return {
        "summary": {
            "total_attempts": len(attempts),
            "avg_score_percent": avg_score,
            "avg_accuracy_percent": avg_acc,
            "total_correct": total_correct,
            "total_wrong": total_wrong,
            "total_skipped": total_skipped,
            "best_score_percent": best_score,
            "unit_aggregates": unit_agg,
        },
        "attempts": attempts,
    }


@app.get("/api/attempts/{attempt_id}")
def get_attempt_detail(attempt_id: str) -> dict[str, Any]:
    att = db.get_attempt(attempt_id)
    if not att:
        raise HTTPException(status_code=404, detail="Attempt not found.")
    return att


@app.patch("/api/attempts/{attempt_id}/self-score")
def self_score_descriptive(attempt_id: str, payload: SelfScoreRequest) -> dict[str, Any]:
    att = db.get_attempt(attempt_id)
    if not att:
        raise HTTPException(status_code=404, detail="Attempt not found.")
    ev = att["evaluation"]
    items = ev.get("items", [])
    target = next((x for x in items if x["pq_id"] == payload.pq_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Question not found in attempt.")
    max_m = float(target["marks"])
    if payload.awarded_marks > max_m:
        raise HTTPException(status_code=400, detail=f"Score cannot exceed {max_m:g} marks.")
    target["awarded_marks"] = float(payload.awarded_marks)
    target["status"] = "manual_graded"
    new_ev = _recompute_evaluation_summary(items, float(ev.get("negative_marking_rule", 0)))
    updated = db.update_attempt(attempt_id, {
        **new_ev,
        "evaluation": new_ev,
    })
    return updated


@app.delete("/api/attempts/{attempt_id}")
def remove_attempt(attempt_id: str) -> dict[str, Any]:
    if not db.delete_attempt(attempt_id):
        raise HTTPException(status_code=404, detail="Attempt not found.")
    return {"deleted": True}


# ---------------- Google Apps Script Integration ----------------


class AppsScriptConfigRequest(BaseModel):
    webapp_url: str | None = None
    shared_token: str | None = None
    clear_token: bool = False
    auto_log_attempts: bool | None = None
    auto_email_reports: bool | None = None
    default_email_recipient: str | None = None


class AppsScriptExportDocRequest(BaseModel):
    mode: str = "paper"  # paper | solutions | combined
    template_id: str | None = None
    send_email: bool = False
    recipient_email: str = ""


class AppsScriptEmailPaperRequest(BaseModel):
    recipient_email: str = ""
    mode: str = "paper"  # paper | solutions | combined
    note: str = ""


class AppsScriptSyncAttemptRequest(BaseModel):
    send_email: bool = False
    recipient_email: str = ""


def _apps_script_http_error(exc: AppsScriptError) -> HTTPException:
    return HTTPException(status_code=502, detail=str(exc))


@app.get("/api/settings/apps-script")
def get_gas_settings() -> dict[str, Any]:
    return get_apps_script_status()


@app.post("/api/settings/apps-script")
def save_gas_settings(payload: AppsScriptConfigRequest) -> dict[str, Any]:
    try:
        return update_apps_script_config(
            webapp_url=payload.webapp_url,
            shared_token=payload.shared_token,
            clear_token=payload.clear_token,
            auto_log_attempts=payload.auto_log_attempts,
            auto_email_reports=payload.auto_email_reports,
            default_email_recipient=payload.default_email_recipient,
        )
    except AppsScriptError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


_GA4_MEASUREMENT_ID_RE = re.compile(r"^G-[A-Z0-9]{4,16}$")
_GA4_RUNTIME_SECRET: str = os.getenv("GA4_API_SECRET", "").strip()


class GA4ConfigRequest(BaseModel):
    measurement_id: str = ""
    enabled: bool = True
    debug_mode: bool = False
    api_secret: str = ""
    clear_secret: bool = False


def get_ga4_status() -> dict[str, Any]:
    saved = db.get_setting("ga4") or {}
    env_id = os.getenv("GA4_MEASUREMENT_ID", "").strip().upper()
    measurement_id = str(saved.get("measurement_id") if "measurement_id" in saved else env_id).strip().upper()
    valid = bool(_GA4_MEASUREMENT_ID_RE.match(measurement_id))
    enabled = bool(saved.get("enabled", bool(env_id))) and valid
    return {
        "measurement_id": measurement_id,
        "enabled": enabled,
        "debug_mode": bool(saved.get("debug_mode", False)),
        "configured": valid,
        "api_secret_configured": bool(_GA4_RUNTIME_SECRET),
        "last_status": str(saved.get("last_status", "connected" if enabled else "not_configured")),
        "last_error": str(saved.get("last_error", "")),
        "last_checked_at": str(saved.get("last_checked_at", "")),
    }


@app.get("/api/settings/ga4")
def get_ga4_settings() -> dict[str, Any]:
    return get_ga4_status()


@app.post("/api/settings/ga4")
def save_ga4_settings(
    payload: GA4ConfigRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    global _GA4_RUNTIME_SECRET
    sess = _require_faculty(authorization)
    mid = payload.measurement_id.strip().upper()
    if mid and not _GA4_MEASUREMENT_ID_RE.match(mid):
        raise HTTPException(
            status_code=400,
            detail="Invalid GA4 Measurement ID. Expected format like G-XXXXXXXXXX.",
        )
    if payload.clear_secret:
        _GA4_RUNTIME_SECRET = ""
    elif payload.api_secret.strip():
        _GA4_RUNTIME_SECRET = payload.api_secret.strip()

    prev = db.get_setting("ga4") or {}
    enabled = bool(payload.enabled and mid)
    db.set_setting(
        "ga4",
        {
            "measurement_id": mid,
            "enabled": enabled,
            "debug_mode": bool(payload.debug_mode),
            "last_status": "configured" if enabled else "not_configured",
            "last_error": "",
            "last_checked_at": prev.get("last_checked_at", ""),
        },
    )
    db.add_audit(None, sess.get("display_name", "Faculty"), "ga4_settings", f"Updated GA4 ({mid or 'disabled'}, enabled={enabled}).")
    return get_ga4_status()


@app.post("/api/integrations/ga4/test")
def test_ga4_connection(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    _require_faculty(authorization)
    saved = db.get_setting("ga4") or {}
    cfg = get_ga4_status()
    mid = cfg["measurement_id"]
    if not mid or not _GA4_MEASUREMENT_ID_RE.match(mid):
        raise HTTPException(status_code=400, detail="Enter a valid GA4 Measurement ID (G-XXXXXXXXXX) first.")

    checked_at = db.utc_now()
    try:
        if _GA4_RUNTIME_SECRET:
            url = f"https://www.google-analytics.com/debug/mp/collect?measurement_id={mid}&api_secret={_GA4_RUNTIME_SECRET}"
            body = json.dumps({
                "client_id": "papercraft.test.client",
                "events": [{"name": "papercraft_test_ping", "params": {"source": "settings_test"}}],
            }).encode("utf-8")
            req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8") or "{}")
            msgs = data.get("validationMessages") or []
            if msgs:
                err_txt = "; ".join(m.get("description", "Validation error") for m in msgs)
                raise RuntimeError(err_txt)
            detail_msg = "Measurement Protocol debug ping accepted by Google Analytics 4."
        else:
            url = f"https://www.googletagmanager.com/gtag/js?id={mid}"
            req = urllib.request.Request(url, method="GET", headers={"User-Agent": "PaperCraft-Studio/1.0"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"Google Tag Manager returned HTTP {resp.status}.")
            detail_msg = f"Verified gtag.js script for {mid} is reachable from Google."

        saved.update({
            "measurement_id": mid,
            "enabled": cfg["enabled"],
            "debug_mode": cfg["debug_mode"],
            "last_status": "connected",
            "last_error": "",
            "last_checked_at": checked_at,
        })
        db.set_setting("ga4", saved)
        return {"ok": True, "message": detail_msg, "status": get_ga4_status()}
    except Exception as exc:
        err = str(exc)
        saved.update({
            "measurement_id": mid,
            "enabled": cfg["enabled"],
            "debug_mode": cfg["debug_mode"],
            "last_status": "error",
            "last_error": err[:240],
            "last_checked_at": checked_at,
        })
        db.set_setting("ga4", saved)
        raise HTTPException(status_code=502, detail=f"GA4 verification failed: {err}") from exc


@app.get("/api/integrations/apps-script/code")
def get_gas_code(download: bool = Query(default=False)) -> Response:
    code_path = BASE_DIR / "google-apps-script" / "Code.gs"
    if not code_path.exists():
        raise HTTPException(status_code=404, detail="Code.gs template not found.")
    text = code_path.read_text(encoding="utf-8")
    if download:
        return Response(
            content=text,
            media_type="text/plain; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="Code.gs"'},
        )
    import json as _json
    return Response(
        content=_json.dumps({"filename": "Code.gs", "code": text}),
        media_type="application/json",
    )


@app.post("/api/integrations/apps-script/test")
def test_gas_connection() -> dict[str, Any]:
    try:
        res = call_apps_script("ping")
        return {"result": res, "status": get_apps_script_status()}
    except AppsScriptError as exc:
        record_test_failure(str(exc))
        raise _apps_script_http_error(exc) from exc


@app.post("/api/integrations/apps-script/attempts/{attempt_id}/sync")
def sync_single_attempt_to_gas(attempt_id: str, payload: AppsScriptSyncAttemptRequest) -> dict[str, Any]:
    attempt = db.get_attempt(attempt_id)
    if not attempt:
        raise HTTPException(status_code=404, detail="Attempt not found.")
    cfg = get_apps_script_status()
    recipient = (payload.recipient_email or cfg.get("default_email_recipient") or "").strip()
    try:
        res = call_apps_script(
            "log_attempt",
            {
                "attempt": attempt,
                "send_email": bool(payload.send_email and recipient),
                "recipient_email": recipient,
            },
        )
        db.add_audit(attempt.get("paper_id"), "Apps Script", "gas_sync_attempt", f"Synced attempt {attempt_id} to Google Sheets.")
        return res
    except AppsScriptError as exc:
        raise _apps_script_http_error(exc) from exc


@app.post("/api/integrations/apps-script/attempts/sync-all")
def sync_all_attempts_to_gas() -> dict[str, Any]:
    attempts = db.list_attempts()
    if not attempts:
        return {"ok": True, "synced": 0, "failed": 0, "errors": []}
    synced = 0
    failed = 0
    errors: list[str] = []
    sheet_url = ""
    for a in attempts:
        try:
            res = call_apps_script("log_attempt", {"attempt": a, "send_email": False})
            sheet_url = res.get("sheet_url", sheet_url)
            synced += 1
        except AppsScriptError as exc:
            failed += 1
            errors.append(f"{a['id']}: {exc}")
            if failed == 1 and ("not configured" in str(exc).lower() or "denied" in str(exc).lower()):
                break
    if failed and synced == 0:
        raise HTTPException(status_code=502, detail=errors[0])
    return {"ok": True, "synced": synced, "failed": failed, "errors": errors[:5], "sheet_url": sheet_url}


@app.post("/api/integrations/apps-script/papers/{paper_id}/export-doc")
def export_paper_to_google_doc(paper_id: str, payload: AppsScriptExportDocRequest) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    tpl = db.get_template(payload.template_id or paper["template_id"]) or db.list_templates()[0]
    safe_mode = payload.mode if payload.mode in ("paper", "solutions", "combined") else "paper"
    cfg = get_apps_script_status()
    recipient = (payload.recipient_email or cfg.get("default_email_recipient") or "").strip()
    body = build_organized_paper_payload(paper, tpl, mode=safe_mode)
    body["send_email"] = bool(payload.send_email and recipient)
    body["recipient_email"] = recipient
    try:
        res = call_apps_script("export_paper_doc", body, timeout=40)
        db.add_audit(
            paper_id,
            "Apps Script",
            "gas_export_doc",
            f"Exported {paper['paper_code']} ({safe_mode}) to Google Doc.",
        )
        return res
    except AppsScriptError as exc:
        raise _apps_script_http_error(exc) from exc


@app.post("/api/integrations/apps-script/papers/{paper_id}/email")
def email_paper_via_gas(paper_id: str, payload: AppsScriptEmailPaperRequest) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    cfg = get_apps_script_status()
    recipient = (payload.recipient_email or cfg.get("default_email_recipient") or "").strip()
    if not recipient:
        raise HTTPException(status_code=400, detail="Enter a recipient email or set a default email in Google Apps Script settings.")
    safe_mode = payload.mode if payload.mode in ("paper", "solutions", "combined") else "paper"
    mode_label = "Combined Packet" if safe_mode == "combined" else ("Solutions & Key" if safe_mode == "solutions" else "Student Copy (No Keys)")
    subject = f"PaperCraft Paper: {paper['paper_code']} — {paper['title']} ({mode_label})"
    note_html = f"<p style='color:#334155'>{html.escape(payload.note.strip())}</p>" if payload.note.strip() else ""
    items_html = ""
    for idx, q in enumerate(paper.get("questions", [])[:25], start=1):
        ans_html = (
            f"<div style='color:#0F766E;font-size:12px;margin-top:2px'><strong>Ans:</strong> {html.escape(str(q.get('answer', '')))}</div>"
            if safe_mode != "paper"
            else ""
        )
        items_html += (
            f"<li style='margin-bottom:8px'><strong>Q{idx}.</strong> {html.escape(str(q.get('question_text', '')))} "
            f"<span style='color:#64748B'>[{q.get('marks', 0)} M · {html.escape(str(q.get('unit', '')))}]</span>{ans_html}</li>"
        )
    html_body = (
        f"<div style='font-family:Arial,sans-serif;max-width:680px;color:#172554;border:1px solid #E2E8F0;border-radius:10px;padding:20px'>"
        f"<h2 style='margin:0 0 6px;color:#7C3AED'>{html.escape(paper['title'])}</h2>"
        f"<p style='margin:0 0 12px;color:#475569'>Code: <strong>{html.escape(paper['paper_code'])}</strong> · "
        f"Duration: {paper['duration_minutes']} Min · Max Marks: {paper['total_marks']} · Packet: {html.escape(mode_label)}</p>"
        f"{note_html}<ol style='padding-left:20px'>{items_html}</ol>"
        f"<p style='font-size:11px;color:#64748B;margin-top:16px'>Sent via PaperCraft Studio &times; Google Apps Script.</p></div>"
    )
    try:
        res = call_apps_script(
            "send_email",
            {
                "recipient_email": recipient,
                "subject": subject,
                "html_body": html_body,
                "email_type": f"paper_{safe_mode}",
            },
        )
        db.add_audit(paper_id, "Apps Script", "gas_email", f"Emailed {paper['paper_code']} ({safe_mode}) to {recipient}.")
        return res
    except AppsScriptError as exc:
        raise _apps_script_http_error(exc) from exc


@app.post("/api/integrations/apps-script/bank/push")
def push_bank_to_gas() -> dict[str, Any]:
    bank = db.list_questions()
    try:
        res = call_apps_script("push_bank", {"questions": bank}, timeout=45)
        db.add_audit(None, "Apps Script", "gas_push_bank", f"Pushed {res.get('total_pushed', len(bank))} bank questions to Google Sheets.")
        return res
    except AppsScriptError as exc:
        raise _apps_script_http_error(exc) from exc


@app.post("/api/integrations/apps-script/bank/pull")
def pull_bank_from_gas() -> dict[str, Any]:
    try:
        res = call_apps_script("pull_bank", {}, timeout=40)
    except AppsScriptError as exc:
        raise _apps_script_http_error(exc) from exc

    remote_qs = res.get("questions", []) or []
    existing = db.list_questions()
    existing_codes = {str(q.get("code", "")).strip() for q in existing}
    created = 0
    skipped = 0
    errors: list[str] = []

    for rq in remote_qs:
        q_text = str(rq.get("question_text") or "").strip()
        if not q_text:
            skipped += 1
            continue
        code = str(rq.get("code") or "").strip()
        if code and code in existing_codes:
            skipped += 1
            continue
        sim = find_similar_questions(q_text, existing, threshold=0.80, top_k=1)
        if sim["is_duplicate"]:
            skipped += 1
            continue
        try:
            added = db.add_question({
                "unit": str(rq.get("unit") or "General").strip(),
                "tier": str(rq.get("tier") or "Custom").strip(),
                "exam_family": str(rq.get("exam_family") or "General").strip(),
                "question_type": str(rq.get("question_type") or "MCQ").strip(),
                "difficulty": str(rq.get("difficulty") or "Medium").strip(),
                "marks": float(rq.get("marks") or 2),
                "question_text": q_text,
                "options": rq.get("options") if isinstance(rq.get("options"), list) else [],
                "answer": str(rq.get("answer") or "").strip(),
                "solution": str(rq.get("solution") or "").strip(),
                "shortcut": str(rq.get("shortcut") or "").strip(),
                "source": "google_sheet",
            })
            existing.append(added)
            if code:
                existing_codes.add(code)
            existing_codes.add(added["code"])
            created += 1
        except Exception as exc:
            errors.append(str(exc))

    db.add_audit(None, "Apps Script", "gas_pull_bank", f"Pulled {created} new question(s) from Google Sheets ({skipped} skipped).")
    return {
        "ok": True,
        "remote_total": len(remote_qs),
        "created": created,
        "skipped": skipped,
        "errors": errors[:5],
        "sheet_url": res.get("sheet_url", ""),
    }


# ---------------- College, Syllabus, Pipeline, Analytics & Portals ----------------


class SyllabusDetectRequest(BaseModel):
    text: str


class SyllabusUploadRequest(BaseModel):
    filename: str
    content_base64: str


class PipelineRunRequest(BaseModel):
    raw: str
    syllabus_text: str = ""


class PipelineCommitRequest(BaseModel):
    records: list[dict[str, Any]]


class ApplySwapRequest(BaseModel):
    paper_id: str
    pq_id: str
    bank_id: str


class UpdateQuestionRequest(BaseModel):
    unit: str | None = None
    topic: str | None = None
    question_type: str | None = None
    difficulty: str | None = None
    marks: float | None = None
    question_text: str | None = None
    options: list[str] | None = None
    answer: str | None = None
    solution: str | None = None
    shortcut: str | None = None
    year: str | None = None
    diff_score: int | None = None
    needs_review: bool = False


class PaperFlagsRequest(BaseModel):
    is_published: bool | None = None
    video_lock_required: bool | None = None


class StudentRegisterRequest(BaseModel):
    name: str
    roll: str
    course: str
    semester: str


def _csv_safe(val: Any) -> str:
    s = str(val if val is not None else "")
    if s and s[0] in ("=", "+", "-", "@"):
        s = "'" + s
    return s


@app.get("/api/college/catalog")
def get_college_catalog() -> dict[str, Any]:
    return {"courses": COLLEGE_COURSES, "patterns": COLLEGE_PATTERNS}


@app.post("/api/syllabus/detect")
def syllabus_detect(payload: SyllabusDetectRequest) -> dict[str, Any]:
    units = detect_units(payload.text)
    return {"units": units, "count": len(units)}


@app.post("/api/syllabus/upload")
def syllabus_upload(payload: SyllabusUploadRequest) -> dict[str, Any]:
    try:
        raw_str = payload.content_base64.split(",", 1)[-1]
        raw_bytes = base64.b64decode(raw_str)
        text = extract_syllabus_text(payload.filename, raw_bytes)
        units = detect_units(text)
        return {"filename": payload.filename, "text": text[:24000], "units": units, "count": len(units)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Could not parse syllabus file: {exc}") from exc


@app.get("/api/pipeline/sample")
def pipeline_sample() -> dict[str, Any]:
    return {"raw": MESSY_SAMPLE_CSV, "syllabus_text": DEFAULT_SYLLABUS_TEXT}


@app.post("/api/pipeline/run")
def pipeline_run(payload: PipelineRunRequest) -> dict[str, Any]:
    try:
        return run_etl_pipeline(payload.raw, payload.syllabus_text or DEFAULT_SYLLABUS_TEXT, db.list_questions())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/pipeline/commit")
def pipeline_commit(payload: PipelineCommitRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    added = []
    for rec in payload.records[:500]:
        q_text = str(rec.get("question_text") or "").strip()
        if not q_text:
            continue
        item = db.add_question({
            "exam_family": "PYQ Archive" if rec.get("year") else "Pipeline Import",
            "tier": "Custom",
            "unit": rec.get("unit") or "General",
            "topic": rec.get("topic") or "general",
            "question_type": rec.get("question_type") or "Short Answer",
            "difficulty": rec.get("difficulty") or "Medium",
            "marks": float(rec.get("marks") or 2),
            "question_text": q_text,
            "options": rec.get("options") if isinstance(rec.get("options"), list) else [],
            "answer": str(rec.get("answer") or "").strip(),
            "solution": str(rec.get("solution") or "").strip(),
            "year": str(rec.get("year") or "").strip(),
            "source": "pyq" if rec.get("year") else "etl-import",
            "diff_score": int(rec.get("diff_score") or 5),
            "needs_review": bool(rec.get("needs_review")),
        })
        added.append(item)
    db.add_audit(None, _actor_name(authorization), "pipeline_commit", f"Committed {len(added)} record(s) from ETL Data Pipeline.")
    return {"created": len(added), "questions": added}


@app.get("/api/analytics")
def get_analytics(paper_id: str | None = Query(default=None)) -> dict[str, Any]:
    return compute_analytics(db.list_questions(), db.list_papers(), paper_id=paper_id)


@app.post("/api/analytics/apply-swap")
def analytics_apply_swap(payload: ApplySwapRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    paper = db.get_paper(payload.paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    repl = db.get_question(payload.bank_id)
    if not repl:
        raise HTTPException(status_code=404, detail="Replacement bank question not found.")
    target = next((q for q in paper["questions"] if q["id"] == payload.pq_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Paper question not found.")
    target.update({
        "bank_id": repl["id"],
        "code": repl["code"],
        "unit": repl["unit"],
        "topic": repl.get("topic", "general"),
        "question_type": repl["question_type"],
        "difficulty": repl["difficulty"],
        "question_text": repl["question_text"],
        "options": repl.get("options", []),
        "answer": repl["answer"],
        "solution": repl["solution"],
        "shortcut": repl.get("shortcut", ""),
        "review_status": "pending",
        "reviewer_note": "Swapped via Prescriptive Analytics — re-approve to finalize.",
    })
    paper["status"] = "needs_review"
    saved = db.save_paper(paper)
    db.add_audit(paper["id"], _actor_name(authorization), "analytics_swap", f"Swapped in {repl['code']} ({repl['unit']}).")
    return saved


@app.patch("/api/questions/{q_id}")
def patch_question(q_id: str, payload: UpdateQuestionRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    data = payload.model_dump(exclude_unset=True)
    updated = db.update_question(q_id, data)
    if not updated:
        raise HTTPException(status_code=404, detail="Question not found.")
    db.add_audit(None, _actor_name(authorization), "bank_edit", f"Updated {updated['code']} (PYQ year: {updated.get('year') or 'none'}).")
    return updated


@app.get("/api/questions/export/csv")
def export_bank_csv() -> Response:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["code", "question", "unit", "topic", "type", "marks", "difficulty", "diff_score", "answer", "options", "year", "source", "used", "needs_review"])
    for q in db.list_questions():
        writer.writerow([
            _csv_safe(q.get("code")),
            _csv_safe(q.get("question_text")),
            _csv_safe(q.get("unit")),
            _csv_safe(q.get("topic", "general")),
            _csv_safe(q.get("question_type")),
            q.get("marks", 2),
            _csv_safe(q.get("difficulty")),
            q.get("diff_score", 5),
            _csv_safe(q.get("answer")),
            _csv_safe("|".join(q.get("options") or [])),
            _csv_safe(q.get("year", "")),
            _csv_safe(q.get("source", "bank")),
            bool(q.get("used_count", 0) > 0),
            bool(q.get("needs_review")),
        ])
    return Response(
        content="\ufeff" + buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="papercraft-question-bank.csv"'},
    )


@app.post("/api/papers/{paper_id}/questions/{pq_id}/auto-correct")
def auto_correct_paper_question(paper_id: str, pq_id: str) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    q = next((x for x in paper["questions"] if x["id"] == pq_id), None)
    if not q:
        raise HTTPException(status_code=404, detail="Question not found.")
    return {"pq_id": pq_id, "suggestion": sanitize_question_suggestion(q)}


@app.patch("/api/papers/{paper_id}/flags")
def update_paper_flags(paper_id: str, payload: PaperFlagsRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="Paper not found.")
    if payload.is_published is not None:
        paper["is_published"] = bool(payload.is_published)
    if payload.video_lock_required is not None:
        paper["video_lock_required"] = bool(payload.video_lock_required)
    saved = db.save_paper(paper)
    db.add_audit(
        paper_id,
        _actor_name(authorization),
        "paper_flags",
        f"Published={saved['is_published']}, VideoLock={saved['video_lock_required']}.",
    )
    return saved


class FacultyPortalLoginRequest(BaseModel):
    user_id: str
    password: str


class StudentEventRequest(BaseModel):
    roll: str = ""
    event: str


@app.post("/api/auth/faculty-login")
def faculty_portal_login(payload: FacultyPortalLoginRequest) -> dict[str, Any]:
    user = db.verify_faculty_credentials(payload.user_id, payload.password)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid Faculty User ID or password.")
    token = db.create_portal_session(
        portal_role="faculty",
        user_id=user["id"],
        display_name=user["name"],
    )
    db.add_audit(None, user["name"], "faculty_login", f"Signed in to Faculty Portal ({user['email']}).")
    return {"token": token, "role": "faculty", "user": user}


@app.get("/api/auth/session")
def get_current_portal_session(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    sess = _get_session_info(authorization)
    if not sess:
        return {"authenticated": False, "role": None}
    if sess["portal_role"] == "student":
        stu = db.get_student_by_roll(sess.get("student_roll", ""))
        return {"authenticated": True, "role": "student", "student": stu}
    return {
        "authenticated": True,
        "role": "faculty",
        "user": {"id": sess.get("user_id", ""), "name": sess.get("display_name", "Faculty"), "role": "faculty"},
    }


@app.post("/api/auth/logout")
def portal_logout(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    token = _extract_bearer(authorization)
    sess = db.get_portal_session(token) if token else None
    if sess and sess.get("portal_role") == "student" and sess.get("student_roll"):
        db.log_student_event(sess["student_roll"], "Logged out")
    db.delete_portal_session(token)
    return {"logged_out": True}


@app.post("/api/video-lock/verify-unlock")
def verify_video_lock_unlock(payload: FacultyPortalLoginRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    """Server-side Faculty credential check to unlock a student's Video Lock session."""
    user = db.verify_faculty_credentials(payload.user_id, payload.password)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid Faculty User ID or password.")
    sess = _get_session_info(authorization)
    if sess and sess.get("portal_role") == "student" and sess.get("student_roll"):
        db.log_student_event(sess["student_roll"], f"Video Lock unlocked by Faculty ({user['email'].upper()})")
    db.add_audit(None, user["name"], "video_lock_unlock", f"Authorized Video Lock unlock for {sess['student_roll'] if sess and sess.get('student_roll') else 'active session'}.")
    return {"ok": True, "authorized_by": user["name"]}


@app.post("/api/students/register")
def register_student(payload: StudentRegisterRequest) -> dict[str, Any]:
    if not payload.name.strip() or not payload.roll.strip():
        raise HTTPException(status_code=400, detail="Name and roll number are required.")
    stu = db.register_or_signin_student(payload.name, payload.roll, payload.course, payload.semester)
    token = db.create_portal_session(
        portal_role="student",
        student_roll=stu["roll"],
        display_name=stu["name"],
    )
    return {**stu, "token": token, "role": "student", "student": stu}


@app.post("/api/students/event")
def record_student_event(payload: StudentEventRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    sess = _get_session_info(authorization)
    roll = (sess.get("student_roll") if sess and sess.get("portal_role") == "student" else payload.roll) or ""
    if roll.strip() and payload.event.strip():
        db.log_student_event(roll.strip().upper(), payload.event.strip()[:180])
    return {"ok": True}


@app.get("/api/students")
def get_students(
    authorization: str | None = Header(default=None),
    token: str | None = Query(default=None),
) -> dict[str, Any]:
    _require_faculty(authorization, token)
    return {"students": db.list_students()}


@app.get("/api/students/export/csv")
def export_students_csv(
    authorization: str | None = Header(default=None),
    token: str | None = Query(default=None),
) -> Response:
    _require_faculty(authorization, token)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["name", "roll", "course", "semester", "joined_at", "activity_count", "last_activity"])
    for s in db.list_students():
        log = s.get("log") or []
        writer.writerow([
            _csv_safe(s.get("name")),
            _csv_safe(s.get("roll")),
            _csv_safe(s.get("course")),
            _csv_safe(s.get("semester")),
            _csv_safe(s.get("joined_at")),
            len(log),
            _csv_safe(log[0]["event"] if log else ""),
        ])
    return Response(
        content="\ufeff" + buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="papercraft-students.csv"'},
    )


# ---------------- Static SPA ----------------

if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/favicon.ico")
def favicon() -> Response:
    return Response(status_code=204)


@app.get("/")
def index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"))
