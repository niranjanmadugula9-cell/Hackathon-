"""College courses/patterns, syllabus file parser (.pdf/.docx/.txt), 5-stage ETL pipeline,
Business Analytics engine, starter PYQ dataset, and question auto-correct helper.
"""

from __future__ import annotations

import csv
import io
import json
import re
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections import Counter
from typing import Any

from .similarity import find_similar_questions

# ---------------- College & University Catalog ----------------

COLLEGE_COURSES: dict[str, dict[str, list[str]]] = {
    "BBA Business Analytics": {
        "Business Statistics": [
            "Data and Descriptive Statistics",
            "Probability",
            "Sampling",
            "Correlation and Regression",
            "Time Series",
        ],
        "Database Management Systems": [
            "Introduction to DBMS",
            "ER Modelling",
            "Relational Model and SQL",
            "Normalisation",
            "Transactions",
        ],
        "Managerial Economics": [
            "Demand Analysis",
            "Production",
            "Cost Analysis",
            "Market Structures",
            "Pricing",
        ],
    },
    "B.Com": {
        "Financial Accounting": [
            "Accounting Concepts",
            "Journal and Ledger",
            "Trial Balance",
            "Final Accounts",
            "Depreciation",
        ],
        "Business Law": [
            "Contract Act",
            "Sale of Goods",
            "Partnership",
            "Companies Act",
            "Consumer Protection",
        ],
    },
    "B.Tech CSE": {
        "Data Structures": [
            "Arrays and Linked Lists",
            "Stacks and Queues",
            "Trees",
            "Graphs",
            "Sorting and Searching",
        ],
        "Operating Systems": [
            "Processes",
            "Scheduling",
            "Synchronisation",
            "Memory Management",
            "File Systems",
        ],
    },
    "MBA": {
        "Marketing Management": [
            "Marketing Concepts",
            "Segmentation and Targeting",
            "Product and Pricing",
            "Distribution",
            "Promotion",
        ],
    },
    "Other course": {
        "My subject": ["Unit 1", "Unit 2", "Unit 3", "Unit 4", "Unit 5"],
    },
}

COLLEGE_PATTERNS: list[dict[str, Any]] = [
    {
        "id": "unit",
        "label": "Unit Test",
        "title": "Unit Test",
        "unit_slice": [0, 2],
        "duration_minutes": 45,
        "counts": [5, 2, 1],
        "marks_each": [1, 2, 6],
        "total_questions": 8,
        "total_marks": 15,
        "scope_label": "First 2 units",
    },
    {
        "id": "mid",
        "label": "Mid-Term",
        "title": "Mid-Term Examination",
        "unit_slice": [0, 3],
        "duration_minutes": 90,
        "counts": [5, 3, 1],
        "marks_each": [1, 5, 10],
        "total_questions": 9,
        "total_marks": 30,
        "scope_label": "First 3 units",
    },
    {
        "id": "sem",
        "label": "Semester End",
        "title": "Semester End Examination",
        "unit_slice": [0, 5],
        "duration_minutes": 180,
        "counts": [10, 5, 3],
        "marks_each": [1, 4, 10],
        "total_questions": 18,
        "total_marks": 60,
        "scope_label": "All 5 units",
    },
]

# ---------------- Topics, Aliases & Messy ETL Sample ----------------

DEFAULT_TOPICS: dict[str, list[str]] = {
    "Quantitative Aptitude": [
        "percentage", "speed time distance", "simple interest", "time work",
        "ratio", "profit loss", "average",
    ],
    "Reasoning": [
        "series", "coding decoding", "blood relations", "direction", "syllogism",
    ],
    "General Awareness": [
        "constitution rights", "banking rbi", "economy", "history", "geography",
    ],
}

DEFAULT_SYLLABUS_TEXT = "\n".join(f"{u}: {', '.join(t)}" for u, t in DEFAULT_TOPICS.items())

TOPIC_HINTS: dict[str, re.Pattern[str]] = {
    "percentage": re.compile(r"percent|%", re.I),
    "speed time distance": re.compile(r"speed|km/h|train|distance", re.I),
    "simple interest": re.compile(r"interest|principal|compound", re.I),
    "time work": re.compile(r"job|work|days", re.I),
    "ratio": re.compile(r"ratio|proportion", re.I),
    "profit loss": re.compile(r"profit|loss|selling price|cost price", re.I),
    "average": re.compile(r"average|mean", re.I),
    "series": re.compile(r"next number|series", re.I),
    "coding decoding": re.compile(r"coded|code|shift", re.I),
    "blood relations": re.compile(r"related|mother|father|brother|sister|uncle", re.I),
    "direction": re.compile(r"north|south|east|west", re.I),
    "syllogism": re.compile(r"statements|conclusions|some |all ", re.I),
    "constitution rights": re.compile(r"article|constitution|fundamental right", re.I),
    "banking rbi": re.compile(r"reserve bank|rbi|monetary|bank", re.I),
    "economy": re.compile(r"inflation|gdp|budget|fiscal", re.I),
}

TYPO_MAP = {
    "teh": "the",
    "wich": "which",
    "waht": "what",
    "recieve": "receive",
    "seperate": "separate",
    "goverment": "government",
    "arithmatic": "arithmetic",
    "intrest": "interest",
    "explian": "explain",
    "defin": "define",
    "calculat": "calculate",
}

UNIT_ALIASES = {
    "quant": "Quantitative Aptitude",
    "quants": "Quantitative Aptitude",
    "apti": "Quantitative Aptitude",
    "aptitude": "Quantitative Aptitude",
    "qa": "Quantitative Aptitude",
    "maths": "Quantitative Aptitude",
    "quantitative aptitude": "Quantitative Aptitude",
    "reasoning": "Reasoning",
    "logical": "Reasoning",
    "logical reasoning": "Reasoning",
    "gk": "General Awareness",
    "ga": "General Awareness",
    "general knowledge": "General Awareness",
    "general awareness": "General Awareness",
}

WORD_NUMS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "eight": 8, "ten": 10}

MESSY_SAMPLE_CSV = '''question,unit,marks,difficulty,answer,year
"  what is teh ratio of 45 to 60  ",quant,02 marks,easy,3:4,2024
"What is the ratio of 45 to 60?",Quantitative Aptitude,2,Easy,3:4,
"Find teh average of 12, 18 and 30",apti,two,3,20,2023
"Which direction is opposite to north-east?",logical reasoning,1 mark,2,South-west,
"A shop sells a Rs. 400 item for Rs. 460. Find the profit percent.",QA,3,6,15%,2025
"Explain how inflation affects the economy",gk,5,8,,
,reasoning,1,easy,x,'''

SAMPLE_PYQS: list[dict[str, Any]] = [
    {"code": "PYQ-001", "unit": "Quantitative Aptitude", "topic": "percentage", "diff_score": 2, "year": "2023", "question_text": "What is 25% of 360?", "answer": "90"},
    {"code": "PYQ-002", "unit": "Quantitative Aptitude", "topic": "simple interest", "diff_score": 4, "year": "2023", "question_text": "Find the simple interest on Rs. 5,000 at 8% per year for 2 years.", "answer": "Rs. 800"},
    {"code": "PYQ-003", "unit": "Quantitative Aptitude", "topic": "percentage", "diff_score": 2, "year": "2024", "question_text": "What is 15% of 420?", "answer": "63"},
    {"code": "PYQ-004", "unit": "Quantitative Aptitude", "topic": "speed time distance", "diff_score": 5, "year": "2025", "question_text": "A car covers 180 km in 3 hours. What is its speed in m/s?", "answer": "16.67 m/s"},
    {"code": "PYQ-005", "unit": "Quantitative Aptitude", "topic": "percentage", "diff_score": 2, "year": "2025", "question_text": "What is 35% of 80?", "answer": "28"},
    {"code": "PYQ-006", "unit": "Reasoning", "topic": "series", "diff_score": 5, "year": "2023", "question_text": "Find the next number: 3, 8, 15, 24, ?", "answer": "35"},
    {"code": "PYQ-007", "unit": "Reasoning", "topic": "series", "diff_score": 2, "year": "2024", "question_text": "Find the next number: 1, 4, 9, 16, ?", "answer": "25"},
    {"code": "PYQ-008", "unit": "Reasoning", "topic": "coding decoding", "diff_score": 5, "year": "2025", "question_text": "If PEN is coded as QFO, how is INK coded?", "answer": "JOL"},
    {"code": "PYQ-009", "unit": "General Awareness", "topic": "constitution rights", "diff_score": 3, "year": "2024", "question_text": "Which Article of the Constitution guarantees equality before law?", "answer": "Article 14"},
    {"code": "PYQ-010", "unit": "General Awareness", "topic": "banking rbi", "diff_score": 2, "year": "2025", "question_text": "Where is the headquarters of the Reserve Bank of India?", "answer": "Mumbai"},
]


def diff_score_for_label(label: str) -> int:
    return {"Easy": 2, "Medium": 5, "Hard": 9}.get(label, 5)


def diff_bucket(score: float) -> str:
    if score <= 3:
        return "Easy"
    if score <= 7:
        return "Medium"
    return "Hard"


def marks_band(marks: float) -> str:
    if marks <= 1:
        return "1 mark"
    if marks <= 3:
        return "2-3 marks"
    return "4+ marks"


def infer_topic(unit: str, text: str) -> str:
    low = (text or "").lower()
    candidates = DEFAULT_TOPICS.get(unit) or list(TOPIC_HINTS.keys())
    for topic in candidates:
        pat = TOPIC_HINTS.get(topic)
        if pat and pat.search(low):
            return topic
    for topic, pat in TOPIC_HINTS.items():
        if pat.search(low):
            return topic
    return "general"


# ---------------- Syllabus File Parsing & Unit Detection ----------------

_HEAD_RE = re.compile(
    r"^(unit|module|chapter|section|part|topic|week|lecture)\s*[-–—:.]?\s*([ivxlc]+|\d+)\b[\s:.\-–—)]*(.*)$",
    re.I,
)
_INLINE_SPLIT_RE = re.compile(
    r"\b(unit|module|chapter|section|part|topic|week|lecture)(\s*[-–—:]?\s*(?:[ivxlc]+|\d+)\b)",
    re.I,
)


def _tidy(s: str) -> str:
    s = re.sub(r"\(?\b\d+\s*(hours?|hrs?|periods?|lectures?|marks?|credits?)\b\)?", "", s, flags=re.I)
    s = re.sub(r"\s+", " ", s)
    return s.strip(" -–—:.,;•*\t()")


def detect_units(text: str) -> list[dict[str, str]]:
    """Extract Unit/Module/Chapter/Section/Topic names and topic hints from pasted or uploaded syllabus text."""
    normalized = str(text or "").replace("\r", "").replace("\u00a0", " ")
    # Split inline unit markers onto separate lines (skip if already start of line)
    normalized = _INLINE_SPLIT_RE.sub(r"\n\1\2", normalized)
    # Also split semicolon-separated lists when no newlines are present
    raw_lines = [ln.strip() for ln in normalized.split("\n") if ln.strip()]
    if len(raw_lines) == 1 and ";" in raw_lines[0]:
        raw_lines = [p.strip() for p in raw_lines[0].split(";") if p.strip()]
    lines = raw_lines
    found: list[tuple[str, str]] = []

    for i, ln in enumerate(lines):
        m = _HEAD_RE.match(ln)
        if not m:
            continue
        rest = _tidy(m.group(3))
        topics = ""
        if not rest and i + 1 < len(lines) and not _HEAD_RE.match(lines[i + 1]):
            rest = _tidy(lines[i + 1])
        cut_m = re.search(r"[:–—]|\s-\s", rest)
        if cut_m and cut_m.start() > 2:
            topics = rest[cut_m.end():]
            rest = rest[:cut_m.start()]
        elif len(rest) > 65:
            topics = rest
            rest = re.split(r"[,;.]", rest)[0]
        # Collect immediate subtopic line if topics still empty and next line isn't a heading
        if not topics and i + 1 < len(lines) and not _HEAD_RE.match(lines[i + 1]):
            nxt = lines[i + 1]
            if nxt != rest and ("," in nxt or ";" in nxt or nxt.startswith(("-", "•", "*"))):
                topics = _tidy(nxt)
        unit_name = _tidy(rest)[:65] or f"Unit {len(found) + 1}"
        found.append((unit_name, _tidy(topics)[:200]))

    if not found:
        bullets = [ln for ln in lines if re.match(r"^[-•*▪◦]\s+.{3,80}$", ln)]
        if bullets:
            for b in bullets:
                body = _tidy(re.sub(r"^[-•*▪◦]\s+", "", b))
                cut_m = re.search(r"[:–—]|\s-\s", body)
                if cut_m and cut_m.start() > 2:
                    found.append((_tidy(body[:cut_m.start()])[:65], _tidy(body[cut_m.end():])[:200]))
                else:
                    found.append((body[:65], ""))

    if not found:
        for ln in lines:
            m = re.match(r"^([^:]{3,65}):\s*(.+)$", ln)
            if m and ("," in m.group(2) or ";" in m.group(2) or len(m.group(2)) > 10):
                left = _tidy(m.group(1))
                if not re.match(r"^(course|subject|semester|note|credit|total|time|duration|max|marks|faculty|teacher)$", left, re.I):
                    found.append((left, _tidy(m.group(2))[:200]))

    if not found:
        for ln in lines:
            m = re.match(r"^(?:\d{1,2}|[IVXLC]+|[a-zA-Z])[.)]\s+(.{3,75})$", ln)
            if m:
                body = _tidy(m.group(1))
                cut_m = re.search(r"[:–—]|\s-\s", body)
                if cut_m and cut_m.start() > 2:
                    found.append((_tidy(body[:cut_m.start()])[:65], _tidy(body[cut_m.end():])[:200]))
                else:
                    found.append((body[:65], ""))

    if not found and 1 < len(lines) <= 15 and all(len(l) <= 70 and not l.endswith("?") for l in lines):
        found = [(_tidy(l)[:65], "") for l in lines]

    if not found and len(lines) == 1 and "," in lines[0]:
        parts = [_tidy(p) for p in lines[0].split(",") if len(_tidy(p)) >= 3]
        if 2 <= len(parts) <= 12:
            found = [(p[:65], "") for p in parts]

    seen: set[str] = set()
    result: list[dict[str, str]] = []
    for name, topics in found:
        key = name.lower()
        if name and key not in seen:
            seen.add(key)
            result.append({"unit": name, "topics": topics})
        if len(result) >= 12:
            break
    return result


def _extract_docx_text(raw_bytes: bytes) -> str:
    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            xml_bytes = zf.read("word/document.xml")
    except Exception as exc:
        raise ValueError("That Word (.docx) file could not be read.") from exc
    xml_str = xml_bytes.decode("utf-8", errors="ignore").replace("</w:p>", "\n</w:p>").replace("<w:br/>", "\n").replace("<w:tab/>", " ")
    root = ET.fromstring(xml_str)
    text = "".join(root.itertext())
    return text.strip()


def _decode_pdf_hex(hex_str: str) -> str:
    clean = re.sub(r"\s+", "", hex_str)
    if len(clean) % 2 == 1:
        clean += "0"
    try:
        raw = bytes.fromhex(clean)
        if raw.startswith(b"\xfe\xff"):
            return raw[2:].decode("utf-16-be", errors="ignore")
        return raw.decode("latin-1", errors="ignore")
    except Exception:
        return ""


def _extract_pdf_text(raw_bytes: bytes) -> str:
    """Zero-dependency PDF text extractor (FlateDecode streams, literal & hex Tj/TJ operators)."""
    chunks: list[str] = []
    for m in re.finditer(rb"stream\r?\n(.*?)\r?\n?endstream", raw_bytes, re.S):
        blob = m.group(1)
        try:
            decoded = zlib.decompress(blob).decode("latin-1", errors="ignore")
        except Exception:
            decoded = blob.decode("latin-1", errors="ignore")
        if "BT" not in decoded and "Tj" not in decoded and "TJ" not in decoded:
            continue
        lines: list[str] = []
        for s_m in re.finditer(
            r"\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|\"?)|<([0-9A-Fa-f\s]+)>\s*Tj|\[([^\]]+)\]\s*TJ",
            decoded,
        ):
            if s_m.group(1) is not None:
                txt = s_m.group(1)
            elif s_m.group(2) is not None:
                txt = _decode_pdf_hex(s_m.group(2))
            else:
                seg = s_m.group(3) or ""
                parts = []
                for p_m in re.finditer(r"\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>", seg):
                    parts.append(p_m.group(1) if p_m.group(1) is not None else _decode_pdf_hex(p_m.group(2)))
                txt = "".join(parts)
            txt = txt.replace(r"\(", "(").replace(r"\)", ")").replace(r"\\", "\\").replace(r"\n", "\n")
            if txt.strip():
                lines.append(txt.strip())
        if lines:
            chunks.append("\n".join(lines))
    out = "\n".join(chunks).strip()
    if not out:
        raise ValueError("This PDF appears to be scanned or compressed without readable text. Paste the syllabus text instead.")
    return out


def extract_syllabus_text(filename: str, raw_bytes: bytes) -> str:
    if len(raw_bytes) > 8 * 1024 * 1024:
        raise ValueError("Use a syllabus file under 8 MB.")
    ext = (filename or "").rsplit(".", 1)[-1].lower()
    if ext == "docx":
        return _extract_docx_text(raw_bytes)
    if ext == "pdf":
        return _extract_pdf_text(raw_bytes)
    return raw_bytes.decode("utf-8", errors="replace").strip()


# ---------------- 5-Stage ETL Data Pipeline ----------------

def _read_pipeline_rows(raw: str) -> list[dict[str, str]]:
    text = (raw or "").strip()
    if not text:
        raise ValueError("Add question data first: upload a file, paste rows, or load the messy sample.")
    if text.startswith("["):
        try:
            arr = json.loads(text)
        except Exception as exc:
            raise ValueError("That JSON could not be parsed. Check commas and brackets.") from exc
        if not isinstance(arr, list):
            raise ValueError("JSON input must be an array of question objects.")
        rows = []
        for obj in arr:
            if not isinstance(obj, dict):
                continue
            rows.append({
                str(k).lower(): ("|".join(map(str, v)) if isinstance(v, list) else str(v or ""))
                for k, v in obj.items()
            })
        return rows

    reader = list(csv.reader(io.StringIO(text)))
    non_empty = [r for r in reader if any(c.strip() for c in r)]
    if not non_empty:
        return []
    header = [h.strip().lower() for h in non_empty[0]]
    if "question" in header or "q" in header:
        out = []
        for r in non_empty[1:]:
            row = {header[i]: (r[i] if i < len(r) else "") for i in range(len(header))}
            out.append(row)
        return out
    return [{"question": line.strip()} for line in text.splitlines() if line.strip()]


def _matrix(rows: list[dict[str, Any]], field: str, cols: list[str]) -> list[dict[str, Any]]:
    units = list(dict.fromkeys(r["unit"] for r in rows))
    out = []
    for u in units:
        sub = [r for r in rows if r["unit"] == u]
        cnt = Counter(str(r.get(field, "")) for r in sub)
        out.append({"unit": u, "counts": {c: cnt.get(c, 0) for c in cols}, "total": len(sub)})
    return out


def run_etl_pipeline(raw: str, syllabus_text: str, existing_bank: list[dict[str, Any]]) -> dict[str, Any]:
    syl_map: dict[str, list[str]] = {}
    for line in (syllabus_text or "").splitlines():
        if ":" in line:
            u, rest = line.split(":", 1)
            if u.strip():
                syl_map[u.strip()] = [t.strip().lower() for t in rest.split(",") if t.strip()]
    units = list(syl_map.keys()) or list(DEFAULT_TOPICS.keys())

    inp = _read_pipeline_rows(raw)[:5000]
    typos = empty = dups = missing_ans = 0
    cleaned: list[dict[str, Any]] = []

    for r in inp:
        q = re.sub(r"\s+", " ", str(r.get("question") or r.get("q") or "")).strip()
        if not q:
            empty += 1
            continue

        def _fix_word(m: re.Match[str]) -> str:
            nonlocal typos
            w = m.group(0)
            rep = TYPO_MAP.get(w.lower())
            if rep:
                typos += 1
                return rep.capitalize() if w[0].isupper() else rep
            return w

        q = re.sub(r"\b[a-zA-Z]+\b", _fix_word, q)
        q = q[0].upper() + q[1:]
        if re.match(r"^(what|which|who|where|how|why|when)\b", q, re.I) and not q.endswith(("?", ".")):
            q += "?"
        sim = find_similar_questions(q, cleaned, threshold=0.85, top_k=1) if cleaned else {"is_duplicate": False}
        if sim["is_duplicate"]:
            dups += 1
            continue
        cleaned.append({**r, "question_text": q})

    renamed = defaulted = 0
    transformed: list[dict[str, Any]] = []
    for r in cleaned:
        ru = str(r.get("unit") or "").strip()
        unit = next((u for u in units if u.lower() == ru.lower()), None) or UNIT_ALIASES.get(ru.lower()) or ru or "Unassigned"
        if ru and unit != ru:
            renamed += 1
        ms = str(r.get("marks") or "").lower().strip()
        m_digit = re.search(r"(\d+)", ms)
        marks = int(m_digit.group(1)) if m_digit else WORD_NUMS.get(ms.split(" ")[0] if ms else "", 0)
        opts_raw = str(r.get("options") or r.get("opts") or "").strip()
        opts = [o.strip() for o in opts_raw.split("|") if o.strip()] if opts_raw else []
        q_type = "MCQ" if len(opts) == 4 else ("Descriptive" if marks >= 5 else "Short Answer")
        if not marks:
            marks = 1 if q_type == "MCQ" else (5 if q_type == "Descriptive" else 2)
            defaulted += 1
        ans = str(r.get("answer") or r.get("ans") or "").strip()
        year_m = re.search(r"(19|20)\d{2}", str(r.get("year") or ""))
        year = year_m.group(0) if year_m else ""
        if not ans:
            missing_ans += 1
        transformed.append({
            "question_text": r["question_text"],
            "unit": unit,
            "marks": marks,
            "question_type": q_type,
            "options": opts,
            "answer": ans,
            "year": year,
            "raw_diff": str(r.get("difficulty") or "").strip(),
            "raw_topic": str(r.get("topic") or "").strip().lower(),
        })

    tagged = pyq_count = 0
    skipped_existing: list[str] = []
    integrated: list[dict[str, Any]] = []
    for r in transformed:
        low = r["question_text"].lower()
        topic = r["raw_topic"]
        if not topic:
            for t in syl_map.get(r["unit"], []):
                pat = TOPIC_HINTS.get(t)
                if (pat and pat.search(low)) or t in low:
                    topic = t
                    break
        if not topic:
            topic = infer_topic(r["unit"], r["question_text"])
        if topic != "general":
            tagged += 1
        sim = find_similar_questions(r["question_text"], existing_bank, threshold=0.85, top_k=1)
        if sim["is_duplicate"]:
            skipped_existing.append(r["question_text"])
            continue
        if r["year"]:
            pyq_count += 1
        integrated.append({**r, "topic": topic})

    records: list[dict[str, Any]] = []
    for r in integrated:
        rd = r["raw_diff"]
        score: float
        try:
            n = float(rd)
            score = n if 1 <= n <= 10 else -1
        except Exception:
            score = -1
        if score < 0:
            match_word = next((d for d in ("Easy", "Medium", "Hard") if d.lower() == rd.lower()), None)
            score = diff_score_for_label(match_word) if match_word else min(10, round(1 + r["marks"] * 1.3 + len(r["question_text"]) / 90))
        diff = diff_bucket(score)
        needs_review = (not r["answer"]) or (r["question_type"] == "MCQ" and r["answer"] not in r["options"])
        records.append({
            "question_text": r["question_text"],
            "unit": r["unit"],
            "topic": r["topic"],
            "question_type": r["question_type"],
            "marks": r["marks"],
            "options": r["options"],
            "answer": r["answer"],
            "solution": f"Verify step-by-step solution for {r['topic']} ({r['unit']})." if not needs_review else "",
            "year": r["year"],
            "source": "pyq" if r["year"] else "etl-import",
            "diff_score": int(round(score)),
            "difficulty": diff,
            "marks_band": marks_band(r["marks"]),
            "needs_review": needs_review,
        })

    return {
        "logs": {
            "clean": [
                f"{len(inp)} rows read",
                f"{empty} blank question row(s) removed",
                f"{dups} duplicate(s) removed",
                f"{typos} typo(s) fixed",
            ],
            "transform": [
                f"{renamed} unit name(s) standardised",
                f"{defaulted} missing marks filled from question type",
                f"{missing_ans} missing answer(s) flagged for review",
            ],
            "integrate": [
                f"{tagged} mapped to a syllabus topic",
                f"{pyq_count} tagged as PYQ",
                f"{len(skipped_existing)} already in bank, skipped",
                f"{len(records)} new record(s) unified",
            ],
        },
        "skipped_existing": skipped_existing,
        "records": records,
        "matrices": {
            "unit_by_difficulty": _matrix(records, "difficulty", ["Easy", "Medium", "Hard"]),
            "unit_by_marks": _matrix(records, "marks_band", ["1 mark", "2-3 marks", "4+ marks"]),
            "unit_topic_links": [
                {"unit": k[0], "topic": k[1], "count": v}
                for k, v in Counter((r["unit"], r["topic"]) for r in records).most_common()
            ],
        },
    }


# ---------------- Business Analytics Engine ----------------

def compute_analytics(
    bank: list[dict[str, Any]],
    papers: list[dict[str, Any]],
    paper_id: str | None = None,
) -> dict[str, Any]:
    target_paper = next((p for p in papers if p["id"] == paper_id), papers[0] if papers else None)

    def _status_of(q: dict[str, Any]) -> str:
        if q.get("used_count", 0) > 0:
            return "Used"
        if q.get("needs_review"):
            return "Needs review"
        return "Available"

    # 1. Descriptive
    descriptive = {
        "by_unit": dict(Counter(q.get("unit", "General") for q in bank)),
        "by_marks": dict(Counter(marks_band(float(q.get("marks", 0) or 0)) for q in bank)),
        "by_difficulty": dict(Counter(q.get("difficulty", "Medium") for q in bank)),
        "by_source": dict(Counter(str(q.get("source", "bank")).upper() for q in bank)),
        "by_status": dict(Counter(_status_of(q) for q in bank)),
        "unit_by_difficulty": _matrix(bank, "difficulty", ["Easy", "Medium", "Hard"]),
    }

    # 2. Diagnostic
    diagnostics: list[dict[str, str]] = []
    if target_paper:
        qs = target_paper.get("questions", [])
        bp_units = [u.get("name") for u in target_paper.get("blueprint", {}).get("units", []) if u.get("name")]
        units = bp_units or list(dict.fromkeys(q.get("unit", "General") for q in qs))
        per_unit = Counter(q.get("unit", "General") for q in qs)
        n = max(1, len(qs))
        share = 1.0 / max(1, len(units))
        for u in units:
            c = per_unit.get(u, 0)
            if c == 0:
                diagnostics.append({"severity": "bad", "title": f"{u} is missing", "detail": "No question from this unit is in the paper."})
            elif c / n > share + 0.15:
                diagnostics.append({"severity": "bad", "title": f"{u} is over-represented", "detail": f"{c} of {len(qs)} ({round(c/n*100)}%) vs even share {round(share*100)}%."})
        topic_counts = Counter(f"{q.get('unit','')} / {q.get('topic') or infer_topic(q.get('unit',''), q.get('question_text',''))}" for q in qs)
        for k, c in topic_counts.items():
            if c > 1 and not k.endswith("/ general"):
                diagnostics.append({"severity": "warn", "title": f"Repeated topic: {k}", "detail": f"{c} questions test the same topic."})
        planned_diff = target_paper.get("blueprint", {}).get("difficulty_mix", {"Easy": 30, "Medium": 50, "Hard": 20})
        for d in ("Easy", "Medium", "Hard"):
            got = round(sum(1 for q in qs if q.get("difficulty") == d) / n * 100)
            want = int(planned_diff.get(d, 0))
            if abs(got - want) > 15:
                diagnostics.append({"severity": "warn", "title": f"{d} mix drift", "detail": f"{got}% in paper vs {want}% planned."})
        actual_marks = sum(float(q.get("marks", 0) or 0) for q in qs)
        if abs(actual_marks - float(target_paper.get("total_marks", 0) or 0)) > 0.01:
            diagnostics.append({"severity": "bad", "title": "Marks mismatch", "detail": f"Paper sums to {actual_marks:g}, target is {target_paper.get('total_marks', 0):g}."})
        for i, q in enumerate(qs):
            rest = qs[i + 1:]
            if rest:
                sim = find_similar_questions(q.get("question_text", ""), rest, threshold=0.6, top_k=1)
                if sim["matches"]:
                    m = sim["matches"][0]
                    diagnostics.append({"severity": "warn", "title": f"Q{i+1} overlaps another question", "detail": f"{round(m['score']*100)}% similarity with: {m['question_text'][:90]}"})

    per_bank_unit = Counter(q.get("unit", "General") for q in bank)
    even_bank = len(bank) / max(1, len(per_bank_unit))
    over_units = [u for u, c in per_bank_unit.items() if c > even_bank * 1.3]
    top_topics = dict(
        Counter(q.get("topic") or infer_topic(q.get("unit", ""), q.get("question_text", "")) for q in bank).most_common(8)
    )
    diagnostic = {
        "paper_id": target_paper["id"] if target_paper else None,
        "paper_code": target_paper["paper_code"] if target_paper else None,
        "issues": diagnostics,
        "bank_unit_share": dict(per_bank_unit),
        "over_represented_units": over_units,
        "top_topics": top_topics,
    }

    # 3. Predictive (recency-weighted PYQ forecast)
    pyqs = [q for q in bank if str(q.get("source", "")).lower() == "pyq" and str(q.get("year", "")).isdigit()]
    years = sorted({int(q["year"]) for q in pyqs})
    predictive: dict[str, Any] = {"available": False, "pyq_count": len(pyqs), "years": years}
    if len(years) >= 2:
        last_y = years[-1]
        weights = [0.7 ** (last_y - int(q["year"])) for q in pyqs]
        tot_w = sum(weights) or 1.0
        topic_w: dict[str, float] = {}
        diff_w = {"Easy": 0.0, "Medium": 0.0, "Hard": 0.0}
        for q, w in zip(pyqs, weights):
            t = q.get("topic") or infer_topic(q.get("unit", ""), q.get("question_text", ""))
            topic_w[t] = topic_w.get(t, 0.0) + w
            d = q.get("difficulty", "Medium")
            diff_w[d] = diff_w.get(d, 0.0) + w
        max_tw = max(topic_w.values()) or 1.0

        def _risk(item: dict[str, Any]) -> int:
            pool = [y for y in pyqs if y["id"] != item.get("id") and y["id"] != item.get("bank_id")]
            sim = find_similar_questions(item.get("question_text", ""), pool, threshold=0.5, top_k=1)
            max_sim = sim["matches"][0]["score"] if sim["matches"] else 0.0
            t = item.get("topic") or infer_topic(item.get("unit", ""), item.get("question_text", ""))
            t_score = 0.0 if t == "general" else (topic_w.get(t, 0.0) / max_tw)
            return int(round(100 * (0.6 * max_sim + 0.4 * t_score)))

        risk_rows = [
            {
                "id": q["id"],
                "code": q.get("code", ""),
                "question_text": q.get("question_text", ""),
                "unit": q.get("unit", ""),
                "risk": _risk(q),
            }
            for q in bank
            if str(q.get("source", "")).lower() != "pyq"
        ]
        risk_rows.sort(key=lambda r: r["risk"], reverse=True)
        year_matrix = _matrix(pyqs, "year", [str(y) for y in years])
        predictive = {
            "available": True,
            "pyq_count": len(pyqs),
            "years": years,
            "has_sample": any(q.get("source") == "pyq" and str(q.get("code", "")).startswith("PYQ-0") for q in pyqs),
            "expected_difficulty": {k: round((v / tot_w) * 100) for k, v in diff_w.items()},
            "topic_weights": {k: round(v, 2) for k, v in sorted(topic_w.items(), key=lambda x: x[1], reverse=True)},
            "repetition_risks": risk_rows[:8],
            "year_by_unit": year_matrix,
        }

    # 4. Prescriptive
    prescriptive: dict[str, Any] = {"paper_id": target_paper["id"] if target_paper else None, "swaps": [], "gaps": []}
    if target_paper:
        qs = target_paper.get("questions", [])
        used_ids = {q.get("bank_id") or q.get("id") for q in qs}
        free = [q for q in bank if q["id"] not in used_ids and q.get("used_count", 0) == 0 and not q.get("needs_review")]
        units = list(dict.fromkeys([u.get("name") for u in target_paper.get("blueprint", {}).get("units", []) if u.get("name")] or [q.get("unit", "") for q in qs]))
        per_unit = Counter(q.get("unit", "") for q in qs)
        even = len(qs) / max(1, len(units))
        planned_diff = target_paper.get("blueprint", {}).get("difficulty_mix", {"Easy": 30, "Medium": 50, "Hard": 20})
        recs = []
        picked_repl: set[str] = set()
        for idx, q in enumerate(qs):
            why = ""
            cands: list[dict[str, Any]] = []
            low_u = next((u for u in units if per_unit.get(u, 0) < int(even)), None)
            if low_u and per_unit.get(q.get("unit", ""), 0) > even + 0.5:
                cands = [y for y in free if y["unit"] == low_u and y["question_type"] == q["question_type"]]
                why = f"Balance weight: {q['unit']} -> {low_u}"
            else:
                deficit = next(
                    (d for d in ("Easy", "Medium", "Hard") if round(sum(1 for z in qs if z.get("difficulty") == d) / max(1, len(qs)) * 100) < int(planned_diff.get(d, 0)) - 15),
                    None,
                )
                if deficit and q.get("difficulty") != deficit:
                    cands = [y for y in free if y["unit"] == q["unit"] and y["question_type"] == q["question_type"] and y["difficulty"] == deficit]
                    why = f"Boost {deficit} share toward blueprint"
            for y in cands:
                if y["id"] in picked_repl:
                    continue
                if not find_similar_questions(y["question_text"], qs, threshold=0.65, top_k=1)["matches"]:
                    picked_repl.add(y["id"])
                    recs.append({
                        "pq_id": q["id"],
                        "q_number": idx + 1,
                        "why": why,
                        "replace_text": q.get("question_text", ""),
                        "with_bank_id": y["id"],
                        "with_code": y["code"],
                        "with_text": y["question_text"],
                    })
                    break
            if len(recs) >= 6:
                break
        gaps = []
        for u in units:
            for d in ("Easy", "Medium", "Hard"):
                if int(planned_diff.get(d, 0)) > 0 and not any(q["unit"] == u and q["difficulty"] == d and q.get("used_count", 0) == 0 and not q.get("needs_review") for q in bank):
                    gaps.append({"unit": u, "difficulty": d})
        prescriptive = {"paper_id": target_paper["id"], "paper_code": target_paper["paper_code"], "swaps": recs, "gaps": gaps}

    return {
        "descriptive": descriptive,
        "diagnostic": diagnostic,
        "predictive": predictive,
        "prescriptive": prescriptive,
        "bda": {
            "total_records": len(bank),
            "approx_kb": round(len(json.dumps(bank)) / 1024, 1),
            "pyq_years": len(years),
        },
    }


def sanitize_question_suggestion(q: dict[str, Any]) -> dict[str, Any]:
    """Deterministic Demo-Mode auto-corrector (grammar/typos/punctuation/answer alignment)."""
    text = re.sub(r"\s+", " ", str(q.get("question_text", ""))).strip()
    changes: list[str] = []

    def _rep(m: re.Match[str]) -> str:
        w = m.group(0)
        fixed = TYPO_MAP.get(w.lower())
        if fixed:
            changes.append(f"'{w}' -> '{fixed}'")
            return fixed.capitalize() if w[0].isupper() else fixed
        return w

    fixed_text = re.sub(r"\b[a-zA-Z]+\b", _rep, text)
    if fixed_text and fixed_text[0].islower():
        fixed_text = fixed_text[0].upper() + fixed_text[1:]
        changes.append("capitalised opening word")
    if re.match(r"^(what|which|who|where|how|why|when)\b", fixed_text, re.I) and not fixed_text.endswith(("?", ".")):
        fixed_text += "?"
        changes.append("added missing question mark")

    fixed_ans = re.sub(r"\s+", " ", str(q.get("answer", ""))).strip()
    opts = [re.sub(r"\s+", " ", str(o)).strip() for o in (q.get("options") or [])]
    if opts and fixed_ans and not any(fixed_ans == o for o in opts):
        match = next((o for o in opts if fixed_ans.lower() in o.lower() or o.lower() in fixed_ans.lower()), None)
        if match:
            fixed_ans = match
            changes.append("aligned answer text to exact option")

    sol = str(q.get("solution", "")).strip()
    if sol and not sol.endswith("."):
        sol += "."
        changes.append("added terminal punctuation to solution")

    note = ("Fixed: " + ", ".join(changes)) if changes else "No formatting or spelling issues detected."
    return {
        "question_text": fixed_text,
        "options": opts,
        "answer": fixed_ans,
        "solution": sol,
        "note": note,
    }
