"""SQLite persistence & teacher account layer for PaperCraft Studio.

Designed with clean repository functions so swapping SQLite -> Cloud Firestore
and local PBKDF2 sessions -> Firebase Auth is straightforward once Cloud connects.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Generator

from app.seed_data import DEFAULT_TEMPLATES, SEED_QUESTIONS

DATA_DIR = Path(os.environ.get("PAPERCRAFT_DATA_DIR", str(Path(__file__).resolve().parent.parent / "data")))
DB_PATH = DATA_DIR / "papercraft.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000).hex()
    return digest, salt


def verify_password(password: str, digest: str, salt: str) -> bool:
    check, _ = hash_password(password, salt)
    return hmac.compare_digest(check, digest)


@contextmanager
def get_conn() -> Generator[sqlite3.Connection, None, None]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                email TEXT UNIQUE NOT NULL,
                role TEXT NOT NULL DEFAULT 'teacher',
                department TEXT NOT NULL DEFAULT 'Assessment Cell',
                password_hash TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS questions (
                id TEXT PRIMARY KEY,
                code TEXT UNIQUE NOT NULL,
                exam_family TEXT NOT NULL,
                tier TEXT NOT NULL DEFAULT '2-Tier',
                unit TEXT NOT NULL,
                question_type TEXT NOT NULL DEFAULT 'MCQ',
                difficulty TEXT NOT NULL DEFAULT 'Medium',
                marks REAL NOT NULL DEFAULT 2,
                question_text TEXT NOT NULL,
                options_json TEXT NOT NULL DEFAULT '[]',
                answer TEXT NOT NULL,
                solution TEXT NOT NULL,
                shortcut TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'bank',
                used_count INTEGER NOT NULL DEFAULT 0,
                used_in_papers_json TEXT NOT NULL DEFAULT '[]',
                last_used_at TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS templates (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                institution TEXT NOT NULL,
                department TEXT NOT NULL,
                exam_code TEXT NOT NULL,
                duration_label TEXT NOT NULL,
                instructions_json TEXT NOT NULL DEFAULT '[]',
                layout_style TEXT NOT NULL DEFAULT 'college',
                show_marks_column INTEGER NOT NULL DEFAULT 1,
                show_unit_tags INTEGER NOT NULL DEFAULT 1,
                show_difficulty_tags INTEGER NOT NULL DEFAULT 0,
                show_negative_marking INTEGER NOT NULL DEFAULT 0,
                footer_text TEXT NOT NULL DEFAULT '',
                is_default INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS papers (
                id TEXT PRIMARY KEY,
                paper_code TEXT NOT NULL,
                title TEXT NOT NULL,
                exam_id TEXT,
                exam_name TEXT,
                tier TEXT,
                source_mode TEXT NOT NULL DEFAULT 'preset',
                syllabus_notes TEXT NOT NULL DEFAULT '',
                template_id TEXT NOT NULL,
                total_marks REAL NOT NULL,
                duration_minutes INTEGER NOT NULL DEFAULT 60,
                negative_marking REAL NOT NULL DEFAULT 0,
                similarity_threshold REAL NOT NULL DEFAULT 0.65,
                exclude_used INTEGER NOT NULL DEFAULT 1,
                blueprint_json TEXT NOT NULL DEFAULT '{}',
                questions_json TEXT NOT NULL DEFAULT '[]',
                balance_report_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'needs_review',
                reviewer_name TEXT NOT NULL DEFAULT '',
                review_notes TEXT NOT NULL DEFAULT '',
                llm_provider TEXT NOT NULL DEFAULT 'demo',
                published_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audit_log (
                id TEXT PRIMARY KEY,
                paper_id TEXT,
                actor TEXT NOT NULL,
                action TEXT NOT NULL,
                detail TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_history (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                sources_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS attempts (
                id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                paper_code TEXT NOT NULL,
                paper_title TEXT NOT NULL,
                tier TEXT NOT NULL DEFAULT 'Custom',
                candidate_name TEXT NOT NULL DEFAULT 'Student',
                attempt_mode TEXT NOT NULL DEFAULT 'full',
                total_questions INTEGER NOT NULL DEFAULT 0,
                attempted_count INTEGER NOT NULL DEFAULT 0,
                correct_count INTEGER NOT NULL DEFAULT 0,
                wrong_count INTEGER NOT NULL DEFAULT 0,
                skipped_count INTEGER NOT NULL DEFAULT 0,
                pending_manual_count INTEGER NOT NULL DEFAULT 0,
                max_marks REAL NOT NULL DEFAULT 0,
                raw_score REAL NOT NULL DEFAULT 0,
                negative_deducted REAL NOT NULL DEFAULT 0,
                net_score REAL NOT NULL DEFAULT 0,
                accuracy_percent REAL NOT NULL DEFAULT 0,
                score_percent REAL NOT NULL DEFAULT 0,
                time_spent_seconds INTEGER NOT NULL DEFAULT 0,
                answers_json TEXT NOT NULL DEFAULT '{}',
                evaluation_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS students (
                id TEXT PRIMARY KEY,
                roll TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                course TEXT NOT NULL,
                semester TEXT NOT NULL,
                log_json TEXT NOT NULL DEFAULT '[]',
                joined_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS portal_sessions (
                token TEXT PRIMARY KEY,
                portal_role TEXT NOT NULL,
                user_id TEXT NOT NULL DEFAULT '',
                student_roll TEXT NOT NULL DEFAULT '',
                display_name TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            """
        )

        # Safe incremental column migrations for existing databases
        def _ensure_col(table: str, col: str, ddl: str) -> None:
            existing = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
            if col not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")

        _ensure_col("questions", "topic", "TEXT NOT NULL DEFAULT 'general'")
        _ensure_col("questions", "year", "TEXT NOT NULL DEFAULT ''")
        _ensure_col("questions", "diff_score", "INTEGER NOT NULL DEFAULT 5")
        _ensure_col("questions", "needs_review", "INTEGER NOT NULL DEFAULT 0")
        _ensure_col("papers", "is_published", "INTEGER NOT NULL DEFAULT 0")
        _ensure_col("papers", "video_lock_required", "INTEGER NOT NULL DEFAULT 0")
        _ensure_col("papers", "paper_kind", "TEXT NOT NULL DEFAULT 'competitive'")
        _ensure_col("attempts", "student_roll", "TEXT NOT NULL DEFAULT ''")
        _ensure_col("attempts", "video_lock_used", "INTEGER NOT NULL DEFAULT 0")
        _ensure_col("attempts", "violation_count", "INTEGER NOT NULL DEFAULT 0")
        _ensure_col("attempts", "proctor_log_json", "TEXT NOT NULL DEFAULT '[]'")

        # Seed starter PYQ questions idempotently (keeps Predictive Analytics ready immediately)
        from .syllabus_pipeline import SAMPLE_PYQS, diff_bucket
        now_pyq = utc_now()
        for pyq in SAMPLE_PYQS:
            ds = int(pyq["diff_score"])
            conn.execute(
                """
                INSERT OR IGNORE INTO questions (
                    id, code, exam_family, tier, unit, question_type, difficulty, marks,
                    question_text, options_json, answer, solution, shortcut, source,
                    topic, year, diff_score, needs_review,
                    used_count, used_in_papers_json, last_used_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '[]', NULL, ?)
                """,
                (
                    f"pyq-{pyq['code'].lower()}",
                    pyq["code"],
                    "PYQ Archive (Sample)",
                    "2-Tier",
                    pyq["unit"],
                    "Short Answer",
                    diff_bucket(ds),
                    2.0,
                    pyq["question_text"],
                    "[]",
                    pyq["answer"],
                    f"Previous year reference question ({pyq['year']}) on {pyq['topic']}.",
                    "",
                    "pyq",
                    pyq["topic"],
                    pyq["year"],
                    ds,
                    0,
                    now_pyq,
                ),
            )

        # Seed default teacher & reviewer accounts
        user_count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if user_count == 0:
            now = utc_now()
            for name, email, role, dept, pw in [
                ("Dr. Ananya Rao", "ananya@papercraft.edu", "teacher", "Examination Controller", "demo1234"),
                ("Prof. Vikram Menon", "vikram@papercraft.edu", "reviewer", "Subject Review Committee", "demo1234"),
            ]:
                ph, ps = hash_password(pw)
                conn.execute(
                    "INSERT INTO users (id, name, email, role, department, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (f"usr-{uuid.uuid4().hex[:8]}", name, email, role, dept, ph, ps, now),
                )

        # Ensure configured Faculty Portal user ID (NSP123) exists (hashed with salted PBKDF2)
        if not conn.execute("SELECT 1 FROM users WHERE LOWER(email) = 'nsp123'").fetchone():
            ph, ps = hash_password("123456")
            conn.execute(
                "INSERT INTO users (id, name, email, role, department, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("usr-nsp123", "Faculty Portal (NSP123)", "nsp123", "faculty", "Faculty Examination Cell", ph, ps, utc_now()),
            )

        # Seed templates
        for tpl in DEFAULT_TEMPLATES:
            conn.execute(
                """
                INSERT OR IGNORE INTO templates (
                    id, name, institution, department, exam_code, duration_label,
                    instructions_json, layout_style, show_marks_column, show_unit_tags,
                    show_difficulty_tags, show_negative_marking, footer_text, is_default, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    tpl["id"],
                    tpl["name"],
                    tpl["institution"],
                    tpl["department"],
                    tpl["exam_code"],
                    tpl["duration_label"],
                    json.dumps(tpl["instructions"]),
                    tpl["layout_style"],
                    1 if tpl["show_marks_column"] else 0,
                    1 if tpl["show_unit_tags"] else 0,
                    1 if tpl["show_difficulty_tags"] else 0,
                    1 if tpl["show_negative_marking"] else 0,
                    tpl["footer_text"],
                    1 if tpl.get("is_default") else 0,
                    utc_now(),
                ),
            )

        # Seed question bank
        q_count = conn.execute("SELECT COUNT(*) FROM questions").fetchone()[0]
        if q_count == 0:
            now = utc_now()
            for q in SEED_QUESTIONS:
                used_papers = q.get("used_in_papers", [])
                conn.execute(
                    """
                    INSERT INTO questions (
                        id, code, exam_family, tier, unit, question_type, difficulty, marks,
                        question_text, options_json, answer, solution, shortcut, source,
                        used_count, used_in_papers_json, last_used_at, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"q-{q['code'].lower()}",
                        q["code"],
                        q["exam_family"],
                        q["tier"],
                        q["unit"],
                        q["question_type"],
                        q["difficulty"],
                        q["marks"],
                        q["question_text"],
                        json.dumps(q.get("options", [])),
                        q["answer"],
                        q["solution"],
                        q.get("shortcut", ""),
                        "verified-bank",
                        len(used_papers),
                        json.dumps(used_papers),
                        "2025-11-18T09:00:00+00:00" if used_papers else None,
                        now,
                    ),
                )


def _row_to_question(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "code": row["code"],
        "exam_family": row["exam_family"],
        "tier": row["tier"],
        "unit": row["unit"],
        "question_type": row["question_type"],
        "difficulty": row["difficulty"],
        "marks": row["marks"],
        "question_text": row["question_text"],
        "options": json.loads(row["options_json"] or "[]"),
        "answer": row["answer"],
        "solution": row["solution"],
        "shortcut": row["shortcut"],
        "source": row["source"],
        "topic": row["topic"] if "topic" in keys else "general",
        "year": row["year"] if "year" in keys else "",
        "diff_score": int(row["diff_score"]) if "diff_score" in keys and row["diff_score"] is not None else 5,
        "needs_review": bool(row["needs_review"]) if "needs_review" in keys else False,
        "used_count": row["used_count"],
        "used_in_papers": json.loads(row["used_in_papers_json"] or "[]"),
        "last_used_at": row["last_used_at"],
        "created_at": row["created_at"],
    }


def _row_to_template(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "institution": row["institution"],
        "department": row["department"],
        "exam_code": row["exam_code"],
        "duration_label": row["duration_label"],
        "instructions": json.loads(row["instructions_json"] or "[]"),
        "layout_style": row["layout_style"],
        "show_marks_column": bool(row["show_marks_column"]),
        "show_unit_tags": bool(row["show_unit_tags"]),
        "show_difficulty_tags": bool(row["show_difficulty_tags"]),
        "show_negative_marking": bool(row["show_negative_marking"]),
        "footer_text": row["footer_text"],
        "is_default": bool(row["is_default"]),
        "created_at": row["created_at"],
    }


def _row_to_paper(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    questions = json.loads(row["questions_json"] or "[]")
    approved = sum(1 for q in questions if q.get("review_status") == "approved")
    flagged = sum(1 for q in questions if q.get("review_status") == "flagged")
    return {
        "id": row["id"],
        "paper_code": row["paper_code"],
        "title": row["title"],
        "exam_id": row["exam_id"],
        "exam_name": row["exam_name"],
        "tier": row["tier"],
        "source_mode": row["source_mode"],
        "syllabus_notes": row["syllabus_notes"],
        "template_id": row["template_id"],
        "total_marks": row["total_marks"],
        "duration_minutes": row["duration_minutes"],
        "negative_marking": row["negative_marking"],
        "similarity_threshold": row["similarity_threshold"],
        "exclude_used": bool(row["exclude_used"]),
        "blueprint": json.loads(row["blueprint_json"] or "{}"),
        "questions": questions,
        "balance_report": json.loads(row["balance_report_json"] or "{}"),
        "status": row["status"],
        "reviewer_name": row["reviewer_name"],
        "review_notes": row["review_notes"],
        "llm_provider": row["llm_provider"],
        "is_published": bool(row["is_published"]) if "is_published" in keys else False,
        "video_lock_required": bool(row["video_lock_required"]) if "video_lock_required" in keys else False,
        "paper_kind": row["paper_kind"] if "paper_kind" in keys and row["paper_kind"] else "competitive",
        "review_summary": {
            "total": len(questions),
            "approved": approved,
            "flagged": flagged,
            "pending": max(0, len(questions) - approved - flagged),
            "ready_to_finalize": len(questions) > 0 and approved == len(questions),
        },
        "published_at": row["published_at"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_questions() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM questions ORDER BY unit, code").fetchall()
        return [_row_to_question(r) for r in rows]


def get_question(q_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        return _row_to_question(row) if row else None


def add_question(data: dict[str, Any]) -> dict[str, Any]:
    with get_conn() as conn:
        q_id = data.get("id") or f"q-{uuid.uuid4().hex[:8]}"
        code = data.get("code") or f"CU-{uuid.uuid4().hex[:4].upper()}"
        now = utc_now()
        year = str(data.get("year") or "").strip()
        source = data.get("source") or ("pyq" if year else "teacher-added")
        conn.execute(
            """
            INSERT INTO questions (
                id, code, exam_family, tier, unit, question_type, difficulty, marks,
                question_text, options_json, answer, solution, shortcut, source,
                topic, year, diff_score, needs_review,
                used_count, used_in_papers_json, last_used_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                q_id,
                code,
                data.get("exam_family", "Custom / General"),
                data.get("tier", "Custom"),
                data.get("unit", "General Awareness"),
                data.get("question_type", "MCQ"),
                data.get("difficulty", "Medium"),
                float(data.get("marks", 2)),
                data["question_text"].strip(),
                json.dumps(data.get("options", [])),
                data.get("answer", "").strip(),
                data.get("solution", "").strip(),
                data.get("shortcut", "").strip(),
                source,
                str(data.get("topic") or "general").strip() or "general",
                year,
                int(data.get("diff_score", 5)),
                1 if data.get("needs_review") else 0,
                0,
                "[]",
                None,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        return _row_to_question(row)


def update_question(q_id: str, data: dict[str, Any]) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        if not row:
            return None
        year = str(data["year"] if "year" in data else (row["year"] or "")).strip()
        source = str(data.get("source") or row["source"] or "bank")
        if year and source in ("bank", "teacher-added", "etl-import"):
            source = "pyq"
        elif not year and source == "pyq":
            source = "bank"
        opts = data["options"] if "options" in data else json.loads(row["options_json"] or "[]")
        conn.execute(
            """
            UPDATE questions SET
                unit=?, topic=?, question_type=?, difficulty=?, marks=?,
                question_text=?, options_json=?, answer=?, solution=?, shortcut=?,
                year=?, source=?, diff_score=?, needs_review=?
            WHERE id=?
            """,
            (
                str(data.get("unit") or row["unit"]).strip(),
                str(data.get("topic") or row["topic"] or "general").strip() or "general",
                str(data.get("question_type") or row["question_type"]).strip(),
                str(data.get("difficulty") or row["difficulty"]).strip(),
                float(data["marks"] if "marks" in data and data["marks"] is not None else row["marks"]),
                str(data.get("question_text") or row["question_text"]).strip(),
                json.dumps(opts),
                str(data["answer"] if "answer" in data else row["answer"]).strip(),
                str(data["solution"] if "solution" in data else row["solution"]).strip(),
                str(data["shortcut"] if "shortcut" in data else row["shortcut"]).strip(),
                year,
                source,
                int(data["diff_score"] if "diff_score" in data and data["diff_score"] is not None else (row["diff_score"] or 5)),
                1 if data.get("needs_review", False) else 0,
                q_id,
            ),
        )
        updated = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        return _row_to_question(updated)


def update_question_usage(q_id: str, paper_code: str | None = None, reset: bool = False) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        if not row:
            return None
        if reset:
            conn.execute(
                "UPDATE questions SET used_count = 0, used_in_papers_json = '[]', last_used_at = NULL WHERE id = ?",
                (q_id,),
            )
        else:
            papers = json.loads(row["used_in_papers_json"] or "[]")
            tag = paper_code or f"MANUAL-{datetime.now().strftime('%Y%m%d')}"
            if tag not in papers:
                papers.append(tag)
            conn.execute(
                "UPDATE questions SET used_count = ?, used_in_papers_json = ?, last_used_at = ? WHERE id = ?",
                (len(papers), json.dumps(papers), utc_now(), q_id),
            )
        updated = conn.execute("SELECT * FROM questions WHERE id = ?", (q_id,)).fetchone()
        return _row_to_question(updated)


def delete_question(q_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM questions WHERE id = ?", (q_id,))
        return cur.rowcount > 0


def list_templates() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM templates ORDER BY is_default DESC, created_at ASC").fetchall()
        return [_row_to_template(r) for r in rows]


def get_template(tpl_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM templates WHERE id = ?", (tpl_id,)).fetchone()
        return _row_to_template(row) if row else None


def save_template(data: dict[str, Any]) -> dict[str, Any]:
    with get_conn() as conn:
        tpl_id = data.get("id") or f"tpl-{uuid.uuid4().hex[:8]}"
        existing = conn.execute("SELECT id, is_default FROM templates WHERE id = ?", (tpl_id,)).fetchone()
        instructions = data.get("instructions", [])
        if isinstance(instructions, str):
            instructions = [line.strip() for line in instructions.splitlines() if line.strip()]
        if existing:
            conn.execute(
                """
                UPDATE templates SET
                    name=?, institution=?, department=?, exam_code=?, duration_label=?,
                    instructions_json=?, layout_style=?, show_marks_column=?, show_unit_tags=?,
                    show_difficulty_tags=?, show_negative_marking=?, footer_text=?
                WHERE id=?
                """,
                (
                    data["name"],
                    data["institution"],
                    data.get("department", ""),
                    data.get("exam_code", "CUSTOM-2026"),
                    data.get("duration_label", "90 Minutes"),
                    json.dumps(instructions),
                    data.get("layout_style", "custom"),
                    1 if data.get("show_marks_column", True) else 0,
                    1 if data.get("show_unit_tags", True) else 0,
                    1 if data.get("show_difficulty_tags", False) else 0,
                    1 if data.get("show_negative_marking", False) else 0,
                    data.get("footer_text", ""),
                    tpl_id,
                ),
            )
        else:
            conn.execute(
                """
                INSERT INTO templates (
                    id, name, institution, department, exam_code, duration_label,
                    instructions_json, layout_style, show_marks_column, show_unit_tags,
                    show_difficulty_tags, show_negative_marking, footer_text, is_default, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                """,
                (
                    tpl_id,
                    data["name"],
                    data["institution"],
                    data.get("department", ""),
                    data.get("exam_code", "CUSTOM-2026"),
                    data.get("duration_label", "90 Minutes"),
                    json.dumps(instructions),
                    data.get("layout_style", "custom"),
                    1 if data.get("show_marks_column", True) else 0,
                    1 if data.get("show_unit_tags", True) else 0,
                    1 if data.get("show_difficulty_tags", False) else 0,
                    1 if data.get("show_negative_marking", False) else 0,
                    data.get("footer_text", ""),
                    utc_now(),
                ),
            )
        row = conn.execute("SELECT * FROM templates WHERE id = ?", (tpl_id,)).fetchone()
        return _row_to_template(row)


def list_papers() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM papers ORDER BY updated_at DESC").fetchall()
        return [_row_to_paper(r) for r in rows]


def get_paper(paper_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM papers WHERE id = ?", (paper_id,)).fetchone()
        return _row_to_paper(row) if row else None


def save_paper(paper: dict[str, Any]) -> dict[str, Any]:
    with get_conn() as conn:
        paper_id = paper.get("id") or f"ppr-{uuid.uuid4().hex[:8]}"
        now = utc_now()
        exists = conn.execute("SELECT id FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if exists:
            conn.execute(
                """
                UPDATE papers SET
                    paper_code=?, title=?, exam_id=?, exam_name=?, tier=?, source_mode=?,
                    syllabus_notes=?, template_id=?, total_marks=?, duration_minutes=?,
                    negative_marking=?, similarity_threshold=?, exclude_used=?,
                    blueprint_json=?, questions_json=?, balance_report_json=?,
                    status=?, reviewer_name=?, review_notes=?, llm_provider=?,
                    is_published=?, video_lock_required=?, paper_kind=?,
                    published_at=?, updated_at=?
                WHERE id=?
                """,
                (
                    paper["paper_code"],
                    paper["title"],
                    paper.get("exam_id"),
                    paper.get("exam_name", ""),
                    paper.get("tier", "Custom"),
                    paper.get("source_mode", "preset"),
                    paper.get("syllabus_notes", ""),
                    paper["template_id"],
                    float(paper["total_marks"]),
                    int(paper.get("duration_minutes", 60)),
                    float(paper.get("negative_marking", 0)),
                    float(paper.get("similarity_threshold", 0.65)),
                    1 if paper.get("exclude_used", True) else 0,
                    json.dumps(paper.get("blueprint", {})),
                    json.dumps(paper.get("questions", [])),
                    json.dumps(paper.get("balance_report", {})),
                    paper.get("status", "needs_review"),
                    paper.get("reviewer_name", ""),
                    paper.get("review_notes", ""),
                    paper.get("llm_provider", "demo"),
                    1 if paper.get("is_published") else 0,
                    1 if paper.get("video_lock_required") else 0,
                    paper.get("paper_kind", "competitive"),
                    paper.get("published_at"),
                    now,
                    paper_id,
                ),
            )
        else:
            conn.execute(
                """
                INSERT INTO papers (
                    id, paper_code, title, exam_id, exam_name, tier, source_mode,
                    syllabus_notes, template_id, total_marks, duration_minutes,
                    negative_marking, similarity_threshold, exclude_used,
                    blueprint_json, questions_json, balance_report_json,
                    status, reviewer_name, review_notes, llm_provider,
                    is_published, video_lock_required, paper_kind,
                    published_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    paper_id,
                    paper["paper_code"],
                    paper["title"],
                    paper.get("exam_id"),
                    paper.get("exam_name", ""),
                    paper.get("tier", "Custom"),
                    paper.get("source_mode", "preset"),
                    paper.get("syllabus_notes", ""),
                    paper["template_id"],
                    float(paper["total_marks"]),
                    int(paper.get("duration_minutes", 60)),
                    float(paper.get("negative_marking", 0)),
                    float(paper.get("similarity_threshold", 0.65)),
                    1 if paper.get("exclude_used", True) else 0,
                    json.dumps(paper.get("blueprint", {})),
                    json.dumps(paper.get("questions", [])),
                    json.dumps(paper.get("balance_report", {})),
                    paper.get("status", "needs_review"),
                    paper.get("reviewer_name", ""),
                    paper.get("review_notes", ""),
                    paper.get("llm_provider", "demo"),
                    1 if paper.get("is_published") else 0,
                    1 if paper.get("video_lock_required") else 0,
                    paper.get("paper_kind", "competitive"),
                    paper.get("published_at"),
                    now,
                    now,
                ),
            )
        row = conn.execute("SELECT * FROM papers WHERE id = ?", (paper_id,)).fetchone()
        return _row_to_paper(row)


def delete_paper(paper_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM papers WHERE id = ?", (paper_id,))
        return cur.rowcount > 0


def add_audit(paper_id: str | None, actor: str, action: str, detail: str) -> None:
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO audit_log (id, paper_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (f"aud-{uuid.uuid4().hex[:8]}", paper_id, actor, action, detail, utc_now()),
        )


def list_audit(paper_id: str | None = None, limit: int = 30) -> list[dict[str, Any]]:
    with get_conn() as conn:
        if paper_id:
            rows = conn.execute(
                "SELECT * FROM audit_log WHERE paper_id = ? ORDER BY created_at DESC LIMIT ?",
                (paper_id, limit),
            ).fetchall()
        else:
            rows = conn.execute("SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]


def append_chat(session_id: str, role: str, content: str, sources: list[str] | None = None) -> None:
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO chat_history (id, session_id, role, content, sources_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (f"msg-{uuid.uuid4().hex[:8]}", session_id, role, content, json.dumps(sources or []), utc_now()),
        )


def get_chat_history(session_id: str, limit: int = 40) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM chat_history WHERE session_id = ? ORDER BY created_at ASC LIMIT ?",
            (session_id, limit),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "role": r["role"],
                "content": r["content"],
                "sources": json.loads(r["sources_json"] or "[]"),
                "created_at": r["created_at"],
            }
            for r in rows
        ]


def clear_chat(session_id: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM chat_history WHERE session_id = ?", (session_id,))


def create_user(name: str, email: str, password: str, role: str = "teacher", department: str = "Faculty") -> dict[str, Any]:
    with get_conn() as conn:
        ph, ps = hash_password(password)
        uid = f"usr-{uuid.uuid4().hex[:8]}"
        conn.execute(
            "INSERT INTO users (id, name, email, role, department, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (uid, name.strip(), email.strip().lower(), role, department.strip(), ph, ps, utc_now()),
        )
        token = secrets.token_urlsafe(24)
        conn.execute("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", (token, uid, utc_now()))
        return {"token": token, "user": {"id": uid, "name": name.strip(), "email": email.strip().lower(), "role": role, "department": department.strip()}}


def authenticate_user(email: str, password: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE email = ?", (email.strip().lower(),)).fetchone()
        if not row:
            return None
        if not verify_password(password, row["password_hash"], row["password_salt"]):
            return None
        token = secrets.token_urlsafe(24)
        conn.execute("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", (token, row["id"], utc_now()))
        return {
            "token": token,
            "user": {"id": row["id"], "name": row["name"], "email": row["email"], "role": row["role"], "department": row["department"]},
        }


def get_user_by_token(token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    with get_conn() as conn:
        row = conn.execute(
            "SELECT u.id, u.name, u.email, u.role, u.department FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token = ?",
            (token,),
        ).fetchone()
        return dict(row) if row else None


def list_demo_users() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, name, email, role, department FROM users WHERE LOWER(email) != 'nsp123' ORDER BY created_at ASC LIMIT 6"
        ).fetchall()
        return [dict(r) for r in rows]


def _row_to_attempt(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "paper_id": row["paper_id"],
        "paper_code": row["paper_code"],
        "paper_title": row["paper_title"],
        "tier": row["tier"],
        "candidate_name": row["candidate_name"],
        "student_roll": row["student_roll"] if "student_roll" in keys else "",
        "attempt_mode": row["attempt_mode"],
        "total_questions": row["total_questions"],
        "attempted_count": row["attempted_count"],
        "correct_count": row["correct_count"],
        "wrong_count": row["wrong_count"],
        "skipped_count": row["skipped_count"],
        "pending_manual_count": row["pending_manual_count"],
        "max_marks": row["max_marks"],
        "raw_score": row["raw_score"],
        "negative_deducted": row["negative_deducted"],
        "net_score": row["net_score"],
        "accuracy_percent": row["accuracy_percent"],
        "score_percent": row["score_percent"],
        "time_spent_seconds": row["time_spent_seconds"],
        "video_lock_used": bool(row["video_lock_used"]) if "video_lock_used" in keys else False,
        "violation_count": int(row["violation_count"]) if "violation_count" in keys and row["violation_count"] is not None else 0,
        "proctor_log": json.loads(row["proctor_log_json"] or "[]") if "proctor_log_json" in keys else [],
        "answers": json.loads(row["answers_json"] or "{}"),
        "evaluation": json.loads(row["evaluation_json"] or "{}"),
        "created_at": row["created_at"],
    }


def save_attempt(data: dict[str, Any]) -> dict[str, Any]:
    with get_conn() as conn:
        a_id = data.get("id") or f"att-{uuid.uuid4().hex[:8]}"
        now = utc_now()
        conn.execute(
            """
            INSERT INTO attempts (
                id, paper_id, paper_code, paper_title, tier, candidate_name, student_roll, attempt_mode,
                total_questions, attempted_count, correct_count, wrong_count, skipped_count,
                pending_manual_count, max_marks, raw_score, negative_deducted, net_score,
                accuracy_percent, score_percent, time_spent_seconds,
                video_lock_used, violation_count, proctor_log_json,
                answers_json, evaluation_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                a_id,
                data["paper_id"],
                data["paper_code"],
                data["paper_title"],
                data.get("tier", "Custom"),
                data.get("candidate_name", "Student"),
                str(data.get("student_roll") or "").strip(),
                data.get("attempt_mode", "full"),
                int(data["total_questions"]),
                int(data["attempted_count"]),
                int(data["correct_count"]),
                int(data["wrong_count"]),
                int(data["skipped_count"]),
                int(data.get("pending_manual_count", 0)),
                float(data["max_marks"]),
                float(data["raw_score"]),
                float(data["negative_deducted"]),
                float(data["net_score"]),
                float(data["accuracy_percent"]),
                float(data["score_percent"]),
                int(data.get("time_spent_seconds", 0)),
                1 if data.get("video_lock_used") else 0,
                int(data.get("violation_count", 0)),
                json.dumps(data.get("proctor_log", [])),
                json.dumps(data.get("answers", {})),
                json.dumps(data.get("evaluation", {})),
                now,
            ),
        )
        row = conn.execute("SELECT * FROM attempts WHERE id = ?", (a_id,)).fetchone()
        return _row_to_attempt(row)


def update_attempt(attempt_id: str, data: dict[str, Any]) -> dict[str, Any] | None:
    with get_conn() as conn:
        exists = conn.execute("SELECT id FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        if not exists:
            return None
        conn.execute(
            """
            UPDATE attempts SET
                raw_score=?, negative_deducted=?, net_score=?, accuracy_percent=?,
                score_percent=?, pending_manual_count=?, correct_count=?, wrong_count=?,
                evaluation_json=?
            WHERE id=?
            """,
            (
                float(data["raw_score"]),
                float(data["negative_deducted"]),
                float(data["net_score"]),
                float(data["accuracy_percent"]),
                float(data["score_percent"]),
                int(data.get("pending_manual_count", 0)),
                int(data["correct_count"]),
                int(data["wrong_count"]),
                json.dumps(data.get("evaluation", {})),
                attempt_id,
            ),
        )
        row = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        return _row_to_attempt(row)


def list_attempts() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM attempts ORDER BY created_at DESC").fetchall()
        return [_row_to_attempt(r) for r in rows]


def get_attempt(attempt_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        return _row_to_attempt(row) if row else None


def delete_attempt(attempt_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM attempts WHERE id = ?", (attempt_id,))
        return cur.rowcount > 0


def get_setting(key: str) -> Any:
    with get_conn() as conn:
        row = conn.execute("SELECT value_json FROM app_settings WHERE key = ?", (key,)).fetchone()
        if not row:
            return None
        try:
            return json.loads(row["value_json"])
        except Exception:
            return None


def set_setting(key: str, value: Any) -> None:
    now = utc_now()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (key, json.dumps(value), now),
        )


def _row_to_student(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "roll": row["roll"],
        "name": row["name"],
        "course": row["course"],
        "semester": row["semester"],
        "log": json.loads(row["log_json"] or "[]"),
        "joined_at": row["joined_at"],
        "updated_at": row["updated_at"],
    }


def register_or_signin_student(name: str, roll: str, course: str, semester: str) -> dict[str, Any]:
    clean_roll = roll.strip().upper()
    clean_name = name.strip()
    clean_course = course.strip()
    clean_sem = str(semester).strip()
    now = utc_now()
    with get_conn() as conn:
        existing = conn.execute("SELECT * FROM students WHERE roll = ?", (clean_roll,)).fetchone()
        if existing:
            log = json.loads(existing["log_json"] or "[]")
            log.insert(0, {"t": now, "event": "Signed in"})
            log = log[:40]
            conn.execute(
                "UPDATE students SET name=?, course=?, semester=?, log_json=?, updated_at=? WHERE roll=?",
                (clean_name, clean_course, clean_sem, json.dumps(log), now, clean_roll),
            )
            row = conn.execute("SELECT * FROM students WHERE roll = ?", (clean_roll,)).fetchone()
            return _row_to_student(row)
        s_id = f"stu-{uuid.uuid4().hex[:8]}"
        log = [{"t": now, "event": "Registered"}]
        conn.execute(
            "INSERT INTO students (id, roll, name, course, semester, log_json, joined_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (s_id, clean_roll, clean_name, clean_course, clean_sem, json.dumps(log), now, now),
        )
        row = conn.execute("SELECT * FROM students WHERE id = ?", (s_id,)).fetchone()
        return _row_to_student(row)


def log_student_event(roll: str, event: str) -> None:
    clean_roll = (roll or "").strip().upper()
    if not clean_roll:
        return
    now = utc_now()
    with get_conn() as conn:
        row = conn.execute("SELECT log_json FROM students WHERE roll = ?", (clean_roll,)).fetchone()
        if not row:
            return
        log = json.loads(row["log_json"] or "[]")
        log.insert(0, {"t": now, "event": event})
        conn.execute(
            "UPDATE students SET log_json=?, updated_at=? WHERE roll=?",
            (json.dumps(log[:40]), now, clean_roll),
        )


def list_students() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM students ORDER BY updated_at DESC").fetchall()
        return [_row_to_student(r) for r in rows]


def get_student_by_roll(roll: str) -> dict[str, Any] | None:
    clean = (roll or "").strip().upper()
    if not clean:
        return None
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM students WHERE roll = ?", (clean,)).fetchone()
        return _row_to_student(row) if row else None


def verify_faculty_credentials(identifier: str, password: str) -> dict[str, Any] | None:
    ident = (identifier or "").strip().lower()
    if not ident or not password:
        return None
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE LOWER(email) = ?", (ident,)).fetchone()
        if not row:
            return None
        if not verify_password(password, row["password_hash"], row["password_salt"]):
            return None
        return {
            "id": row["id"],
            "name": row["name"],
            "email": row["email"],
            "role": row["role"],
            "department": row["department"],
        }


def create_portal_session(
    portal_role: str,
    user_id: str = "",
    student_roll: str = "",
    display_name: str = "",
) -> str:
    token = secrets.token_urlsafe(28)
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO portal_sessions (token, portal_role, user_id, student_roll, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (token, portal_role, user_id, student_roll.upper() if student_roll else "", display_name, utc_now()),
        )
        if portal_role == "faculty" and user_id:
            conn.execute(
                "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
                (token, user_id, utc_now()),
            )
    return token


def get_portal_session(token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    with get_conn() as conn:
        row = conn.execute(
            "SELECT token, portal_role, user_id, student_roll, display_name, created_at FROM portal_sessions WHERE token = ?",
            (token,),
        ).fetchone()
        if row:
            return dict(row)
        # Fallback for legacy teacher tokens stored only in sessions
        legacy = conn.execute(
            "SELECT s.token, u.id AS user_id, u.name AS display_name FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token = ?",
            (token,),
        ).fetchone()
        if legacy:
            return {
                "token": legacy["token"],
                "portal_role": "faculty",
                "user_id": legacy["user_id"],
                "student_roll": "",
                "display_name": legacy["display_name"],
                "created_at": "",
            }
        return None


def delete_portal_session(token: str | None) -> None:
    if not token:
        return
    with get_conn() as conn:
        conn.execute("DELETE FROM portal_sessions WHERE token = ?", (token,))
        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))



