"""Zero-dependency real Word (.docx) and multi-page PDF (.pdf) exporters.

Organized examination paper layout:
1. Institutional Header & Official Status Stamp
2. Structured Metadata Strip (Code, Duration, Max Marks, Negative Marking, Sections)
3. Blueprint & Unit Allocation Summary Table (Unit | Questions | Marks | Weightage %)
4. General Instructions & Section-Specific Notes
5. Part A (Objective MCQ), Part B (Short Answer), Part C (Long Answer & Descriptive)
   — each sub-grouped under clean numbered Unit Headers with sequential Q1..QN numbering,
   aligned 2x2 options, indicative word limits, and right-aligned [Marks] column
6. Separate Answer Key Grid, Step-by-Step Solutions (by Part), & Marking Rubric Table
   (included in 'solutions' and 'combined' modes)
"""

from __future__ import annotations

import io
import textwrap
import xml.sax.saxutils as saxutils
import zipfile
from collections import OrderedDict
from typing import Any


def _safe_ascii_latin(text: str) -> str:
    """Map Unicode symbols to clean WinAnsi/ASCII equivalents for PDF Type1 fonts."""
    replacements = {
        "\u2014": "-",
        "\u2013": "-",
        "\u2212": "-",
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2026": "...",
        "\u2192": "->",
        "\u2190": "<-",
        "\u00d7": "x",
        "\u00f7": "/",
        "\u00b0": " deg",
        "\u00b1": "+/-",
        "\u221a": "sqrt",
        "\u2248": "~=",
        "\u2264": "<=",
        "\u2265": ">=",
        "\u00b2": "^2",
        "\u00b3": "^3",
        "\u20b9": "Rs. ",
        "\u03b1": "alpha",
        "\u03b2": "beta",
        "\u03a9": "Ohm",
        "\u2022": "*",
        "\u2713": "[OK]",
        "\u00b7": "|",
    }
    out = str(text or "")
    for k, v in replacements.items():
        out = out.replace(k, v)
    return out.encode("latin-1", "replace").decode("latin-1")


def _pdf_escape(text: str) -> str:
    clean = _safe_ascii_latin(text)
    return clean.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _estimate_chars_per_line(font_size: float, width_pt: float, bold: bool = False) -> int:
    factor = 0.50 if bold else 0.46
    return max(14, int(width_pt / max(font_size * factor, 1.0)))


def _wrap_text(text: str, font_size: float, width_pt: float, bold: bool = False) -> list[str]:
    cpl = _estimate_chars_per_line(font_size, width_pt, bold=bold)
    lines: list[str] = []
    for para in _safe_ascii_latin(text).split("\n"):
        para = para.rstrip()
        if not para:
            lines.append("")
            continue
        wrapped = textwrap.wrap(para, width=cpl, break_long_words=True, break_on_hyphens=True)
        lines.extend(wrapped if wrapped else [""])
    return lines


def _word_limit_hint(q: dict[str, Any]) -> str:
    q_type = q.get("question_type", "")
    marks = float(q.get("marks", 0) or 0)
    if q_type == "MCQ":
        return ""
    if marks >= 15:
        return "Indicative length: 250-400 words"
    if marks >= 8:
        return "Indicative length: 150-250 words"
    return "Indicative length: 60-120 words"


def _organize_paper(paper: dict[str, Any]) -> dict[str, Any]:
    """Group questions cleanly into Part A / Part B / Part C -> Unit Headers, preserving Q1..QN."""
    questions = paper.get("questions", [])
    unit_summary: "OrderedDict[str, dict[str, Any]]" = OrderedDict()

    part_buckets: dict[str, list[dict[str, Any]]] = {"A": [], "B": [], "C": []}
    for q in questions:
        unit = str(q.get("unit", "General")).strip() or "General"
        marks = float(q.get("marks", 0) or 0)
        u_row = unit_summary.setdefault(unit, {"unit": unit, "count": 0, "marks": 0.0})
        u_row["count"] += 1
        u_row["marks"] += marks

        q_type = q.get("question_type", "MCQ")
        if q_type == "MCQ":
            part_buckets["A"].append(q)
        elif q_type == "Descriptive" or marks >= 8:
            part_buckets["C"].append(q)
        else:
            part_buckets["B"].append(q)

    part_meta = {
        "A": ("PART A - OBJECTIVE / MULTIPLE CHOICE QUESTIONS", "Choose the single most appropriate option for each question."),
        "B": ("PART B - SHORT ANSWER QUESTIONS", "Answer concisely with clear steps, formulas, or key points."),
        "C": ("PART C - LONG ANSWER & DESCRIPTIVE QUESTIONS", "Structure responses with introduction, core analysis, and conclusion."),
    }

    parts: list[dict[str, Any]] = []
    seq = 1
    for code in ("A", "B", "C"):
        raw_items = part_buckets[code]
        if not raw_items:
            continue
        unit_groups: "OrderedDict[str, list[tuple[int, dict[str, Any]]]]" = OrderedDict()
        for q in raw_items:
            unit = str(q.get("unit", "General")).strip() or "General"
            unit_groups.setdefault(unit, []).append((seq, q))
            seq += 1
        part_marks = sum(float(q.get("marks", 0) or 0) for q in raw_items)
        title, guide = part_meta[code]
        parts.append({
            "code": code,
            "title": title,
            "guide": guide,
            "question_count": len(raw_items),
            "marks": round(part_marks, 2),
            "units": [
                {
                    "code": f"{code}.{u_idx}",
                    "unit": u_name,
                    "question_count": len(u_items),
                    "marks": round(sum(float(x[1].get("marks", 0) or 0) for x in u_items), 2),
                    "items": u_items,
                }
                for u_idx, (u_name, u_items) in enumerate(unit_groups.items(), start=1)
            ],
        })

    total_marks = sum(r["marks"] for r in unit_summary.values())
    unit_rows = [
        {
            "unit": r["unit"],
            "count": r["count"],
            "marks": round(r["marks"], 2),
            "percent": round((r["marks"] / total_marks) * 100, 1) if total_marks > 0 else 0.0,
        }
        for r in unit_summary.values()
    ]

    return {
        "parts": parts,
        "unit_rows": unit_rows,
        "total_questions": len(questions),
        "total_marks": round(total_marks, 2),
    }


def _rubric_rows(marks: float) -> list[tuple[str, str, str]]:
    m1 = round(marks * 0.3, 1)
    m2 = round(marks * 0.4, 1)
    m3 = round(marks - m1 - m2, 1)
    return [
        ("Concept & Definition", f"{m1:g} M", "Accurate statement of core rule, term, or context."),
        ("Analysis / Key Steps", f"{m2:g} M", "Logical derivation, constitutional/technical points, or steps."),
        ("Example & Clarity", f"{m3:g} M", "Concrete illustration, structure, and concise conclusion."),
    ]


def export_paper_pdf(
    paper: dict[str, Any],
    template: dict[str, Any],
    mode: str = "paper",
) -> bytes:
    """Build an organized, multi-page A4 PDF (595 x 842 pt) using pure Python PDF 1.4."""
    page_w, page_h = 595.0, 842.0
    margin_x = 44.0
    top_y = page_h - 44.0
    bottom_y = 50.0
    content_w = page_w - 2 * margin_x

    pages_cmds: list[list[str]] = [[]]
    y = top_y

    def new_page() -> None:
        nonlocal y
        pages_cmds.append([])
        y = top_y

    def ensure_space(needed: float) -> None:
        nonlocal y
        if y - needed < bottom_y:
            new_page()

    def draw_line(x1: float, y1: float, x2: float, y2: float, width: float = 0.7, gray: float = 0.35) -> None:
        pages_cmds[-1].append(f"q {gray:.2f} G {width:.2f} w {x1:.1f} {y1:.1f} m {x2:.1f} {y2:.1f} l S Q")

    def draw_rect(x: float, ry: float, w: float, h: float, fill_gray: float | None = None, stroke_gray: float | None = 0.35, width: float = 0.6) -> None:
        cmds = ["q"]
        if fill_gray is not None:
            cmds.append(f"{fill_gray:.2f} g")
        if stroke_gray is not None:
            cmds.append(f"{stroke_gray:.2f} G {width:.2f} w")
        op = "B" if (fill_gray is not None and stroke_gray is not None) else ("f" if fill_gray is not None else "S")
        cmds.append(f"{x:.1f} {ry:.1f} {w:.1f} {h:.1f} re {op} Q")
        pages_cmds[-1].append(" ".join(cmds))

    def draw_text(text: str, x: float, ty: float, font: str = "F1", size: float = 9.5, gray: float = 0.08) -> None:
        pages_cmds[-1].append(
            f"BT {gray:.2f} g /{font} {size:.1f} Tf 1 0 0 1 {x:.1f} {ty:.1f} Tm ({_pdf_escape(text)}) Tj ET"
        )

    def draw_centered(text: str, ty: float, font: str = "F2", size: float = 12.0, gray: float = 0.05) -> None:
        approx_w = len(_safe_ascii_latin(text)) * size * (0.49 if font == "F2" else 0.44)
        x = max(margin_x, (page_w - approx_w) / 2.0)
        draw_text(text, x, ty, font=font, size=size, gray=gray)

    def draw_paragraph(text: str, x: float, width: float, font: str = "F1", size: float = 9.2, leading: float = 12.4, gray: float = 0.1) -> None:
        nonlocal y
        for line in _wrap_text(text, size, width, bold=(font == "F2")):
            ensure_space(leading)
            if line:
                draw_text(line, x, y, font=font, size=size, gray=gray)
            y -= leading

    org = _organize_paper(paper)
    include_paper = mode in ("paper", "combined")
    include_solutions = mode in ("solutions", "combined")

    # -------- Header Block --------
    draw_line(margin_x, y + 6, page_w - margin_x, y + 6, width=2.0, gray=0.10)
    y -= 10
    draw_centered(template.get("institution", "Examination Board").upper(), y, font="F2", size=12.5, gray=0.05)
    y -= 13
    if template.get("department"):
        draw_centered(template["department"], y, font="F1", size=9.2, gray=0.28)
        y -= 13
    draw_centered(paper.get("title", "Question Paper"), y, font="F2", size=11.5, gray=0.08)
    y -= 16

    status_label = "OFFICIAL FINAL" if paper.get("status") == "final" else "DRAFT - REVIEW COPY"
    neg_val = float(paper.get("negative_marking", 0) or 0)
    neg_label = f"-{neg_val:g} / wrong" if (template.get("show_negative_marking") and neg_val > 0) else "None"
    cols = [
        ("PAPER CODE", paper.get("paper_code", "PAPER-01")),
        ("DURATION", f"{paper.get('duration_minutes', 60)} Min"),
        ("MAX MARKS", f"{org['total_marks']:g}"),
        ("NEG. MARKING", neg_label),
        ("STATUS", status_label),
    ]
    col_w = content_w / len(cols)
    draw_rect(margin_x, y - 24, content_w, 28, fill_gray=0.95, stroke_gray=0.65, width=0.5)
    for ci, (k, v) in enumerate(cols):
        cx = margin_x + ci * col_w
        if ci > 0:
            draw_line(cx, y - 24, cx, y + 4, width=0.4, gray=0.72)
        draw_text(k, cx + 6, y - 5, font="F2", size=6.4, gray=0.38)
        draw_text(str(v)[:22], cx + 6, y - 16, font="F2", size=8.0, gray=0.10)
    y -= 36

    if include_paper:
        # Blueprint Allocation Summary Table
        draw_text("SECTION & UNIT ALLOCATION SUMMARY", margin_x, y, font="F2", size=8.0, gray=0.18)
        y -= 14
        col_xs = [margin_x, margin_x + content_w * 0.56, margin_x + content_w * 0.72, margin_x + content_w * 0.86]
        draw_rect(margin_x, y - 4, content_w, 15, fill_gray=0.90, stroke_gray=0.65, width=0.4)
        for txt, cx in zip(["Unit / Syllabus Section", "Questions", "Marks", "Weightage"], col_xs):
            draw_text(txt, cx + 5, y, font="F2", size=7.5, gray=0.12)
        y -= 15
        for row in org["unit_rows"]:
            ensure_space(16)
            draw_rect(margin_x, y - 3, content_w, 14, fill_gray=None, stroke_gray=0.80, width=0.35)
            draw_text(row["unit"][:46], col_xs[0] + 5, y, font="F1", size=7.8, gray=0.12)
            draw_text(str(row["count"]), col_xs[1] + 5, y, font="F1", size=7.8, gray=0.12)
            draw_text(f"{row['marks']:g}", col_xs[2] + 5, y, font="F1", size=7.8, gray=0.12)
            draw_text(f"{row['percent']}%", col_xs[3] + 5, y, font="F1", size=7.8, gray=0.12)
            y -= 14
        draw_rect(margin_x, y - 3, content_w, 14, fill_gray=0.96, stroke_gray=0.65, width=0.4)
        draw_text("TOTAL", col_xs[0] + 5, y, font="F2", size=7.8, gray=0.08)
        draw_text(str(org["total_questions"]), col_xs[1] + 5, y, font="F2", size=7.8, gray=0.08)
        draw_text(f"{org['total_marks']:g}", col_xs[2] + 5, y, font="F2", size=7.8, gray=0.08)
        draw_text("100%", col_xs[3] + 5, y, font="F2", size=7.8, gray=0.08)
        y -= 20

        # General Instructions
        instr = template.get("instructions", [])
        if instr:
            ensure_space(36)
            draw_text("GENERAL INSTRUCTIONS:", margin_x, y, font="F2", size=8.0, gray=0.18)
            y -= 11
            for idx, item in enumerate(instr, start=1):
                draw_paragraph(f"{idx}. {item}", margin_x + 8, content_w - 8, font="F1", size=8.1, leading=11.0, gray=0.22)
            y -= 5
            draw_line(margin_x, y + 2, page_w - margin_x, y + 2, width=0.7, gray=0.55)
            y -= 12

        # Parts -> Units -> Questions
        for part in org["parts"]:
            ensure_space(46)
            draw_rect(margin_x, y - 6, content_w, 20, fill_gray=0.89, stroke_gray=0.45, width=0.5)
            draw_text(part["title"], margin_x + 8, y + 1, font="F2", size=9.2, gray=0.06)
            sub_meta = f"{part['question_count']} Qs | {part['marks']:g} Marks"
            draw_text(sub_meta, page_w - margin_x - 86, y + 1, font="F2", size=7.6, gray=0.22)
            y -= 18
            draw_paragraph(part["guide"], margin_x + 4, content_w - 8, font="F3", size=8.0, leading=10.5, gray=0.30)
            y -= 4

            for ug in part["units"]:
                ensure_space(38)
                draw_line(margin_x, y + 2, page_w - margin_x, y + 2, width=0.45, gray=0.68)
                y -= 9
                draw_text(
                    f"Section {ug['code']} - {ug['unit']}",
                    margin_x + 2,
                    y,
                    font="F2",
                    size=8.6,
                    gray=0.16,
                )
                draw_text(
                    f"({ug['question_count']} Q | {ug['marks']:g} M)",
                    page_w - margin_x - 68,
                    y,
                    font="F2",
                    size=7.6,
                    gray=0.35,
                )
                y -= 13

                for num, q in ug["items"]:
                    ensure_space(44)
                    meta_bits = []
                    if template.get("show_difficulty_tags"):
                        meta_bits.append(q.get("difficulty", ""))
                    hint = _word_limit_hint(q)
                    if hint:
                        meta_bits.append(hint)
                    meta_line = " | ".join(b for b in meta_bits if b)

                    q_lines = _wrap_text(f"Q{num}. {q.get('question_text', '')}", 9.4, content_w - 56, bold=False)
                    for li, line in enumerate(q_lines):
                        ensure_space(12.8)
                        draw_text(line, margin_x + 2, y, font="F1", size=9.4, gray=0.06)
                        if li == 0 and template.get("show_marks_column", True):
                            draw_text(f"[{q.get('marks', 0):g} M]", page_w - margin_x - 42, y, font="F2", size=8.4, gray=0.12)
                        y -= 12.6

                    if meta_line:
                        draw_text(meta_line, margin_x + 18, y, font="F3", size=7.6, gray=0.38)
                        y -= 10.6

                    opts = q.get("options", [])
                    if opts:
                        labels = ["A", "B", "C", "D"]
                        half_w = (content_w - 28) / 2.0
                        for row_i in range(0, len(opts), 2):
                            l_txt = f"({labels[row_i]}) {opts[row_i]}"
                            r_txt = f"({labels[row_i + 1]}) {opts[row_i + 1]}" if row_i + 1 < len(opts) else ""
                            l_lines = _wrap_text(l_txt, 8.7, half_w - 8)
                            r_lines = _wrap_text(r_txt, 8.7, half_w - 8) if r_txt else []
                            row_h = max(len(l_lines), len(r_lines), 1)
                            ensure_space(row_h * 11.4 + 2)
                            for li in range(row_h):
                                if li < len(l_lines):
                                    draw_text(l_lines[li], margin_x + 18, y, font="F1", size=8.7, gray=0.14)
                                if li < len(r_lines):
                                    draw_text(r_lines[li], margin_x + 18 + half_w, y, font="F1", size=8.7, gray=0.14)
                                y -= 11.4
                    y -= 7

    # -------- Answer Key, Solutions & Rubric Booklet --------
    if include_solutions:
        if include_paper:
            new_page()
        draw_line(margin_x, y + 6, page_w - margin_x, y + 6, width=1.8, gray=0.10)
        y -= 10
        draw_centered("ANSWER KEY, SOLUTIONS & MARKING RUBRIC", y, font="F2", size=11.5, gray=0.06)
        y -= 13
        draw_centered(f"{paper.get('title', '')} ({paper.get('paper_code', '')})", y, font="F1", size=8.8, gray=0.30)
        y -= 18

        # Quick Answer Key Grid (Part A MCQs)
        all_numbered = [(n, q) for part in org["parts"] for ug in part["units"] for n, q in ug["items"]]
        mcq_keys = [(n, q) for n, q in all_numbered if q.get("question_type") == "MCQ"]
        if mcq_keys:
            draw_text("QUICK ANSWER KEY (OBJECTIVE QUESTIONS)", margin_x, y, font="F2", size=8.2, gray=0.14)
            y -= 12
            cell_w = content_w / 4.0
            for idx in range(0, len(mcq_keys), 4):
                ensure_space(16)
                for ci in range(4):
                    if idx + ci >= len(mcq_keys):
                        break
                    n, q = mcq_keys[idx + ci]
                    cx = margin_x + ci * cell_w
                    draw_rect(cx, y - 3, cell_w, 14, fill_gray=0.96 if (idx // 4) % 2 == 0 else None, stroke_gray=0.78, width=0.35)
                    draw_text(f"Q{n}: {str(q.get('answer', ''))[:20]}", cx + 5, y, font="F2", size=7.6, gray=0.12)
                y -= 14
            y -= 10

        for part in org["parts"]:
            ensure_space(36)
            draw_rect(margin_x, y - 5, content_w, 17, fill_gray=0.90, stroke_gray=0.55, width=0.45)
            draw_text(f"{part['title']} - SOLUTIONS", margin_x + 8, y, font="F2", size=8.8, gray=0.08)
            y -= 18

            for ug in part["units"]:
                for num, q in ug["items"]:
                    ensure_space(48)
                    draw_paragraph(
                        f"Q{num}. [{ug['unit']} | {q.get('marks', 0):g} M | {q.get('difficulty', '')}] Answer: {q.get('answer', '')}",
                        margin_x,
                        content_w,
                        font="F2",
                        size=8.6,
                        leading=11.8,
                        gray=0.08,
                    )
                    draw_paragraph(q.get("solution", ""), margin_x + 10, content_w - 10, font="F1", size=8.4, leading=11.4, gray=0.16)
                    if q.get("shortcut"):
                        draw_paragraph(f"Shortcut / Tip: {q['shortcut']}", margin_x + 10, content_w - 10, font="F3", size=8.0, leading=10.8, gray=0.30)

                    # Rubric table for non-MCQ questions
                    if q.get("question_type") != "MCQ":
                        ensure_space(52)
                        r_cols = [margin_x + 10, margin_x + content_w * 0.30, margin_x + content_w * 0.42]
                        draw_text("Marking Rubric:", margin_x + 10, y, font="F2", size=7.6, gray=0.20)
                        y -= 11
                        for crit, mk, desc in _rubric_rows(float(q.get("marks", 0) or 0)):
                            draw_rect(margin_x + 10, y - 3, content_w - 10, 12.5, fill_gray=0.97, stroke_gray=0.80, width=0.3)
                            draw_text(crit, r_cols[0] + 4, y, font="F2", size=7.2, gray=0.14)
                            draw_text(mk, r_cols[1] + 4, y, font="F2", size=7.2, gray=0.14)
                            draw_text(desc[:68], r_cols[2] + 4, y, font="F1", size=7.2, gray=0.24)
                            y -= 12.5
                    y -= 7

    # Stamp footers onto all pages
    total_pages = len(pages_cmds)
    footer_left = template.get("footer_text", "PaperCraft Studio - Verified Examination Booklet")
    for p_idx, cmds in enumerate(pages_cmds, start=1):
        cmds.append(f"q 0.70 G 0.5 w {margin_x:.1f} 36 m {page_w - margin_x:.1f} 36 l S Q")
        cmds.append(f"BT 0.38 g /F1 7.4 Tf 1 0 0 1 {margin_x:.1f} 24 Tm ({_pdf_escape(footer_left[:85])}) Tj ET")
        cmds.append(f"BT 0.25 g /F2 7.4 Tf 1 0 0 1 {page_w - margin_x - 55:.1f} 24 Tm ({_pdf_escape(f'Page {p_idx} of {total_pages}')}) Tj ET")

    # Assemble PDF 1.4 objects
    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog_id = add_obj(b"")
    pages_id = add_obj(b"")
    f1_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>")
    f2_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>")
    f3_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>")

    page_ids: list[int] = []
    for cmds in pages_cmds:
        stream = "\n".join(cmds).encode("latin-1", "replace")
        content_id = add_obj(f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"\nendstream")
        p_id = add_obj(
            f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 {page_w:.0f} {page_h:.0f}] "
            f"/Resources << /Font << /F1 {f1_id} 0 R /F2 {f2_id} 0 R /F3 {f3_id} 0 R >> >> "
            f"/Contents {content_id} 0 R >>".encode("ascii")
        )
        page_ids.append(p_id)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")
    objects[pages_id - 1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")

    buf = io.BytesIO()
    buf.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for idx, obj in enumerate(objects, start=1):
        offsets.append(buf.tell())
        buf.write(f"{idx} 0 obj\n".encode("ascii"))
        buf.write(obj)
        buf.write(b"\nendobj\n")
    xref_pos = buf.tell()
    buf.write(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    buf.write(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.write(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.write(
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    return buf.getvalue()


def _xml_esc(text: str) -> str:
    return saxutils.escape(str(text or ""))


def _w_para(
    text: str,
    bold: bool = False,
    italic: bool = False,
    size_hp: int = 19,
    color: str = "0F172A",
    align: str = "left",
    space_after: int = 60,
    space_before: int = 0,
    border_bottom: str | None = None,
    shading: str | None = None,
    indent_left: int = 0,
) -> str:
    ppr = [f'<w:jc w:val="{align}"/>', f'<w:spacing w:before="{space_before}" w:after="{space_after}"/>']
    if indent_left:
        ppr.append(f'<w:ind w:left="{indent_left}"/>')
    if border_bottom:
        ppr.append(f'<w:pBdr><w:bottom w:val="single" w:sz="10" w:space="4" w:color="{border_bottom}"/></w:pBdr>')
    if shading:
        ppr.append(f'<w:shd w:val="clear" w:color="auto" w:fill="{shading}"/>')

    rpr = [
        '<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:cs="Georgia"/>',
        f'<w:sz w:val="{size_hp}"/>',
        f'<w:szCs w:val="{size_hp}"/>',
        f'<w:color w:val="{color}"/>',
    ]
    if bold:
        rpr.append("<w:b/>")
    if italic:
        rpr.append("<w:i/>")

    lines = str(text or "").split("\n")
    runs = []
    for i, line in enumerate(lines):
        if i > 0:
            runs.append("<w:r><w:br/></w:r>")
        runs.append(f'<w:r><w:rPr>{"".join(rpr)}</w:rPr><w:t xml:space="preserve">{_xml_esc(line)}</w:t></w:r>')
    return f'<w:p><w:pPr>{"".join(ppr)}</w:pPr>{"".join(runs)}</w:p>'


def _w_table(rows: list[list[tuple[str, bool, str | None]]], col_widths: list[int], border_color: str = "CBD5E1") -> str:
    """Build a crisp bordered OOXML Word table."""
    grid = "".join(f'<w:gridCol w:w="{w}"/>' for w in col_widths)
    tbl_pr = (
        '<w:tblPr>'
        f'<w:tblW w:w="{sum(col_widths)}" w:type="dxa"/>'
        '<w:tblBorders>'
        f'<w:top w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        f'<w:left w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        f'<w:bottom w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        f'<w:right w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        f'<w:insideH w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        f'<w:insideV w:val="single" w:sz="4" w:space="0" w:color="{border_color}"/>'
        '</w:tblBorders>'
        '<w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="100" w:type="dxa"/>'
        '<w:bottom w:w="70" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>'
        '</w:tblPr>'
    )
    tr_xml = []
    for r in rows:
        tcs = []
        for ci, (txt, bold, fill) in enumerate(r):
            w = col_widths[ci] if ci < len(col_widths) else col_widths[-1]
            shd = f'<w:shd w:val="clear" w:color="auto" w:fill="{fill}"/>' if fill else ""
            p = _w_para(txt, bold=bold, size_hp=16, color="172554" if bold else "0F172A", space_after=0, space_before=0)
            tcs.append(f'<w:tc><w:tcPr><w:tcW w:w="{w}" w:type="dxa"/>{shd}</w:tcPr>{p}</w:tc>')
        tr_xml.append(f'<w:tr>{"".join(tcs)}</w:tr>')
    return f'<w:tbl>{tbl_pr}<w:tblGrid>{grid}</w:tblGrid>{"".join(tr_xml)}</w:tbl>'


def _w_page_break() -> str:
    return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'


def export_paper_docx(
    paper: dict[str, Any],
    template: dict[str, Any],
    mode: str = "paper",
) -> bytes:
    """Generate a structured, authentic OOXML Microsoft Word (.docx) exam booklet."""
    org = _organize_paper(paper)
    include_paper = mode in ("paper", "combined")
    include_solutions = mode in ("solutions", "combined")
    body: list[str] = []

    body.append(_w_para(template.get("institution", "Examination Board").upper(), bold=True, size_hp=26, color="172554", align="center", space_after=30))
    if template.get("department"):
        body.append(_w_para(template["department"], size_hp=18, color="475569", align="center", space_after=50))
    body.append(_w_para(paper.get("title", "Question Paper"), bold=True, size_hp=23, color="172554", align="center", space_after=80, border_bottom="7C3AED"))

    status_label = "OFFICIAL FINAL PAPER" if paper.get("status") == "final" else "DRAFT - REVIEW COPY"
    neg_val = float(paper.get("negative_marking", 0) or 0)
    neg_label = f"-{neg_val:g} / wrong" if (template.get("show_negative_marking") and neg_val > 0) else "None"
    body.append(_w_para("", space_after=40))
    body.append(
        _w_table(
            [
                [("PAPER CODE", True, "F1F5F9"), ("DURATION", True, "F1F5F9"), ("MAX MARKS", True, "F1F5F9"), ("NEG. MARKING", True, "F1F5F9"), ("STATUS", True, "F1F5F9")],
                [(paper.get("paper_code", ""), True, None), (f"{paper.get('duration_minutes', 60)} min", False, None), (f"{org['total_marks']:g}", True, None), (neg_label, False, None), (status_label, False, None)],
            ],
            col_widths=[2100, 1500, 1600, 1950, 2550],
            border_color="CBD5E1",
        )
    )

    if include_paper:
        body.append(_w_para("SECTION & UNIT ALLOCATION SUMMARY", bold=True, size_hp=17, color="172554", space_before=140, space_after=50))
        alloc_rows: list[list[tuple[str, bool, str | None]]] = [
            [("Unit / Syllabus Section", True, "EEF2FF"), ("Questions", True, "EEF2FF"), ("Marks", True, "EEF2FF"), ("Weightage", True, "EEF2FF")]
        ]
        for r in org["unit_rows"]:
            alloc_rows.append([(r["unit"], False, None), (str(r["count"]), False, None), (f"{r['marks']:g}", False, None), (f"{r['percent']}%", False, None)])
        alloc_rows.append([("TOTAL", True, "F8FAFC"), (str(org["total_questions"]), True, "F8FAFC"), (f"{org['total_marks']:g}", True, "F8FAFC"), ("100%", True, "F8FAFC")])
        body.append(_w_table(alloc_rows, col_widths=[5300, 1450, 1450, 1500], border_color="CBD5E1"))

        instr = template.get("instructions", [])
        if instr:
            body.append(_w_para("GENERAL INSTRUCTIONS", bold=True, size_hp=17, color="172554", space_before=140, space_after=40))
            for i, line in enumerate(instr, start=1):
                body.append(_w_para(f"{i}. {line}", size_hp=16, color="334155", indent_left=240, space_after=30))

        for part in org["parts"]:
            body.append(_w_para(f"{part['title']}   ({part['question_count']} Questions · {part['marks']:g} Marks)", bold=True, size_hp=19, color="172554", space_before=180, space_after=35, shading="EEF2FF", border_bottom="2563EB"))
            body.append(_w_para(part["guide"], italic=True, size_hp=16, color="475569", space_after=70))

            for ug in part["units"]:
                body.append(_w_para(f"Section {ug['code']} — {ug['unit']}  ({ug['question_count']} Q · {ug['marks']:g} M)", bold=True, size_hp=17, color="7C3AED", space_before=110, space_after=45, border_bottom="E2E8F0"))
                for num, q in ug["items"]:
                    marks_txt = f"   [{q.get('marks', 0):g} M]" if template.get("show_marks_column", True) else ""
                    body.append(_w_para(f"Q{num}. {q.get('question_text', '')}{marks_txt}", bold=False, size_hp=19, space_before=60, space_after=25))
                    meta_bits = []
                    if template.get("show_difficulty_tags"):
                        meta_bits.append(q.get("difficulty", ""))
                    hint = _word_limit_hint(q)
                    if hint:
                        meta_bits.append(hint)
                    if meta_bits:
                        body.append(_w_para(" · ".join(b for b in meta_bits if b), italic=True, size_hp=15, color="64748B", indent_left=280, space_after=25))

                    opts = q.get("options", [])
                    if opts:
                        labels = ["A", "B", "C", "D"]
                        opt_rows = []
                        for ri in range(0, len(opts), 2):
                            c1 = (f"({labels[ri]}) {opts[ri]}", False, None)
                            c2 = (f"({labels[ri + 1]}) {opts[ri + 1]}", False, None) if ri + 1 < len(opts) else ("", False, None)
                            opt_rows.append([c1, c2])
                        body.append(_w_table(opt_rows, col_widths=[4850, 4850], border_color="E2E8F0"))

    if include_solutions:
        if include_paper:
            body.append(_w_page_break())
        body.append(_w_para("ANSWER KEY, SOLUTIONS & MARKING RUBRIC", bold=True, size_hp=23, color="172554", align="center", space_after=50, border_bottom="7C3AED"))
        body.append(_w_para(f"{paper.get('title', '')} ({paper.get('paper_code', '')})", italic=True, size_hp=17, color="475569", align="center", space_after=100))

        all_numbered = [(n, q) for part in org["parts"] for ug in part["units"] for n, q in ug["items"]]
        mcq_keys = [(n, q) for n, q in all_numbered if q.get("question_type") == "MCQ"]
        if mcq_keys:
            body.append(_w_para("QUICK ANSWER KEY (OBJECTIVE)", bold=True, size_hp=17, color="172554", space_after=40))
            k_rows = []
            for idx in range(0, len(mcq_keys), 4):
                row = []
                for ci in range(4):
                    if idx + ci < len(mcq_keys):
                        n, q = mcq_keys[idx + ci]
                        row.append((f"Q{n}: {str(q.get('answer', ''))[:22]}", True if ci % 2 == 0 else False, "F8FAFC" if (idx // 4) % 2 == 0 else None))
                    else:
                        row.append(("", False, None))
                k_rows.append(row)
            body.append(_w_table(k_rows, col_widths=[2425, 2425, 2425, 2425], border_color="CBD5E1"))

        for part in org["parts"]:
            body.append(_w_para(f"{part['title']} — SOLUTIONS", bold=True, size_hp=18, color="172554", space_before=160, space_after=50, shading="EEF2FF"))
            for ug in part["units"]:
                for num, q in ug["items"]:
                    body.append(
                        _w_para(
                            f"Q{num}. [{ug['unit']} | {q.get('marks', 0):g} M | {q.get('difficulty', '')}] Answer: {q.get('answer', '')}",
                            bold=True,
                            size_hp=17,
                            color="047857",
                            space_before=90,
                            space_after=25,
                        )
                    )
                    body.append(_w_para(q.get("solution", ""), size_hp=16, color="0F172A", indent_left=220, space_after=25))
                    if q.get("shortcut"):
                        body.append(_w_para(f"Shortcut / Tip: {q['shortcut']}", italic=True, size_hp=15, color="475569", indent_left=220, space_after=40))
                    if q.get("question_type") != "MCQ":
                        r_rows: list[list[tuple[str, bool, str | None]]] = [[("Criterion", True, "F1F5F9"), ("Marks", True, "F1F5F9"), ("Expected Key Points", True, "F1F5F9")]]
                        for crit, mk, desc in _rubric_rows(float(q.get("marks", 0) or 0)):
                            r_rows.append([(crit, True, None), (mk, False, None), (desc, False, None)])
                        body.append(_w_table(r_rows, col_widths=[2500, 1100, 6100], border_color="E2E8F0"))

    footer_txt = template.get("footer_text", "Generated by PaperCraft Studio")
    body.append(_w_para(footer_txt, italic=True, size_hp=15, color="64748B", align="center", space_before=220, space_after=0))

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f'<w:body>{"".join(body)}'
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000" w:header="600" w:footer="600" w:gutter="0"/>'
        '</w:sectPr></w:body></w:document>'
    )

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
        '</Types>'
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '</Relationships>'
    )
    doc_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>'
        '</Relationships>'
    )
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
        '</w:styles>'
    )
    settings_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:defaultTabStop w:val="720"/>'
        '</w:settings>'
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", rels_xml)
        zf.writestr("word/document.xml", document_xml)
        zf.writestr("word/_rels/document.xml.rels", doc_rels_xml)
        zf.writestr("word/styles.xml", styles_xml)
        zf.writestr("word/settings.xml", settings_xml)
    return buf.getvalue()
