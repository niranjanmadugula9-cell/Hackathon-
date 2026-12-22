"""Provider-agnostic LLM & retrieval-grounded synthesizer for PaperCraft Studio.

Supports:
- Built-in Demo Mode (works offline immediately with zero API keys!)
- Google Gemini API (via GEMINI_API_KEY in env or runtime memory)
- OpenAI API (via OPENAI_API_KEY in env or runtime memory)

API keys are never logged, persisted to SQLite, or returned in API responses.
"""

from __future__ import annotations

import json
import os
import random
import re
import urllib.error
import urllib.request
import uuid
from typing import Any

from app.seed_data import CORE_OVERLAPPING_SECTIONS, EXAMS_DIRECTORY, TIER_OVERVIEW
from app.similarity import compare_questions, find_similar_questions, normalize_text, tokenize

# Runtime in-memory config (initialized from env vars, never written to DB)
_RUNTIME_CONFIG: dict[str, Any] = {
    "provider": os.environ.get("PAPERCRAFT_DEFAULT_PROVIDER", "demo"),
    "gemini_model": os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"),
    "openai_model": os.environ.get("OPENAI_MODEL", "gpt-4o-mini"),
    "gemini_api_key": os.environ.get("GEMINI_API_KEY", ""),
    "openai_api_key": os.environ.get("OPENAI_API_KEY", ""),
}


def get_provider_status() -> dict[str, Any]:
    return {
        "active_provider": _RUNTIME_CONFIG["provider"],
        "gemini_configured": bool(_RUNTIME_CONFIG["gemini_api_key"]),
        "openai_configured": bool(_RUNTIME_CONFIG["openai_api_key"]),
        "gemini_model": _RUNTIME_CONFIG["gemini_model"],
        "openai_model": _RUNTIME_CONFIG["openai_model"],
    }


def update_provider_config(
    provider: str | None = None,
    gemini_api_key: str | None = None,
    openai_api_key: str | None = None,
    gemini_model: str | None = None,
    openai_model: str | None = None,
) -> dict[str, Any]:
    if provider in ("demo", "gemini", "openai"):
        _RUNTIME_CONFIG["provider"] = provider
    if gemini_api_key is not None and gemini_api_key.strip() != "":
        _RUNTIME_CONFIG["gemini_api_key"] = gemini_api_key.strip()
    if openai_api_key is not None and openai_api_key.strip() != "":
        _RUNTIME_CONFIG["openai_api_key"] = openai_api_key.strip()
    if gemini_model:
        _RUNTIME_CONFIG["gemini_model"] = gemini_model.strip()
    if openai_model:
        _RUNTIME_CONFIG["openai_model"] = openai_model.strip()
    return get_provider_status()


def _extract_json_block(text: str) -> Any:
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"(\{[\s\S]*\}|\[[\s\S]*\])", text)
        if match:
            return json.loads(match.group(1))
        raise


def _call_gemini(prompt: str, system_prompt: str = "", json_mode: bool = False) -> str:
    api_key = _RUNTIME_CONFIG["gemini_api_key"]
    if not api_key:
        raise ValueError("Gemini API key is not configured.")
    model = _RUNTIME_CONFIG["gemini_model"]
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    payload: dict[str, Any] = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.4},
    }
    if system_prompt:
        payload["systemInstruction"] = {"parts": [{"text": system_prompt}]}
    if json_mode:
        payload["generationConfig"]["responseMimeType"] = "application/json"

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=45) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    candidates = data.get("candidates", [])
    if not candidates:
        raise RuntimeError("Gemini returned no candidates.")
    return candidates[0]["content"]["parts"][0]["text"]


def _call_openai(prompt: str, system_prompt: str = "", json_mode: bool = False) -> str:
    api_key = _RUNTIME_CONFIG["openai_api_key"]
    if not api_key:
        raise ValueError("OpenAI API key is not configured.")
    model = _RUNTIME_CONFIG["openai_model"]
    url = "https://api.openai.com/v1/chat/completions"
    messages = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": prompt})
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": 0.4,
    }
    if json_mode:
        payload["response_format"] = {"type": "json_object"}

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=45) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["choices"][0]["message"]["content"]


def _call_active_llm(provider: str, prompt: str, system_prompt: str = "", json_mode: bool = False) -> str:
    if provider == "gemini":
        return _call_gemini(prompt, system_prompt, json_mode=json_mode)
    if provider == "openai":
        return _call_openai(prompt, system_prompt, json_mode=json_mode)
    raise ValueError(f"Unsupported external provider: {provider}")


def _extract_sentences_from_notes(notes: str) -> list[str]:
    if not notes or not notes.strip():
        return []
    raw = re.split(r"[\n.;!?]+", notes)
    cleaned = [s.strip(" -•*\t") for s in raw if len(s.strip()) >= 20]
    return cleaned[:16]


def _synthesize_question_from_notes(
    unit_name: str,
    marks: float,
    difficulty: str,
    q_type: str,
    notes: str,
    seed_idx: int,
) -> dict[str, Any]:
    """Generate a deterministic, syllabus-grounded question from custom notes in Demo Mode."""
    sentences = _extract_sentences_from_notes(notes)
    topic_snippet = sentences[seed_idx % len(sentences)] if sentences else unit_name
    keywords = [w for w in re.findall(r"[A-Za-z][A-Za-z\-]{4,}", topic_snippet) if w.lower() not in {"which", "their", "about", "there", "these", "those", "where", "should", "would", "could", "using", "based", "every"}]
    key_term = keywords[0].title() if keywords else unit_name

    if q_type == "MCQ" and marks <= 4:
        if difficulty == "Easy":
            q_text = f"In the context of {unit_name}, which statement best aligns with the key concept '{key_term}' from the syllabus notes?"
            options = [
                topic_snippet[:110],
                f"{key_term} is unrelated to {unit_name} and is excluded from assessment.",
                f"{key_term} only applies after removing all foundational principles of {unit_name}.",
                f"Neither definition nor application of {key_term} is covered in the provided syllabus.",
            ]
            answer = "A) " + options[0]
            solution = f"Step 1: Recall the syllabus note for {unit_name}: \"{topic_snippet}\".\nStep 2: Option A accurately reflects this stated principle, while Options B–D contradict it.\nStep 3: Mark for faculty review to refine distractors if deploying in a live exam."
        else:
            q_text = f"When applying '{key_term}' within {unit_name}, which analytical conclusion is most directly supported by the provided material?"
            options = [
                f"It should be treated purely as an optional footnote unrelated to core {unit_name} outcomes.",
                f"It connects directly to the rule: {topic_snippet[:95]}",
                f"It reverses the cause-effect relationship stated in {unit_name}.",
                f"It guarantees identical results without verifying input assumptions.",
            ]
            answer = "B) " + options[1]
            solution = f"Step 1: Anchor on the syllabus statement: \"{topic_snippet}\".\nStep 2: Option B preserves the core relationship; Options A, C, and D introduce logical distortions.\nStep 3: Recommended teacher check: verify wording aligns with lecture terminology."
        return {
            "question_text": q_text,
            "options": options,
            "answer": answer,
            "solution": solution,
            "shortcut": f"Match the key concept '{key_term}' directly against the exact syllabus clause.",
            "question_type": "MCQ",
        }

    # Short Answer / Descriptive
    verb = "Define and illustrate" if difficulty == "Easy" else ("Analyze and compare" if difficulty == "Medium" else "Critically evaluate and design a solution for")
    q_text = f"{verb} the concept of '{key_term}' in {unit_name}, specifically addressing: \"{topic_snippet[:140]}\"."
    return {
        "question_text": q_text,
        "options": [],
        "answer": f"Full-credit responses accurately define '{key_term}', tie it to the syllabus premise, and provide one concrete example or derivation ({marks:g} marks).",
        "solution": (
            f"Suggested Marking Rubric ({marks:g} marks):\n"
            f"1. Core Definition & Syllabus Context ({round(marks * 0.3, 1):g} marks): Accurately reference \"{topic_snippet[:110]}\".\n"
            f"2. Technical / Analytical Explanation ({round(marks * 0.4, 1):g} marks): Explain mechanism, assumptions, and implications in {unit_name}.\n"
            f"3. Practical Example / Verification ({round(marks * 0.3, 1):g} marks): Demonstrate application clearly."
        ),
        "shortcut": "Use Definition -> Mechanism -> Example structure to hit every rubric point.",
        "question_type": "Descriptive" if marks >= 8 else "Short Answer",
    }


def _allocate_item_marks(unit_marks: int, count: int) -> list[float]:
    if count <= 0:
        return []
    base = unit_marks // count
    rem = unit_marks - (base * count)
    if base == 0:
        # Handle fractional marks if marks < count
        val = round(unit_marks / count, 2)
        arr = [val] * count
        arr[-1] = round(unit_marks - sum(arr[:-1]), 2)
        return arr
    return [float(base + (1 if i < rem else 0)) for i in range(count)]


def _allocate_difficulties(count: int, diff_mix: dict[str, int]) -> list[str]:
    if count <= 0:
        return []
    easy_n = round(count * (diff_mix.get("Easy", 30) / 100.0))
    hard_n = round(count * (diff_mix.get("Hard", 20) / 100.0))
    med_n = max(0, count - easy_n - hard_n)
    arr = ["Easy"] * easy_n + ["Medium"] * med_n + ["Hard"] * hard_n
    while len(arr) < count:
        arr.append("Medium")
    return arr[:count]


def generate_questions_for_blueprint(
    exam_name: str,
    units: list[dict[str, Any]],
    difficulty_mix: dict[str, int],
    bank_questions: list[dict[str, Any]],
    syllabus_notes: str = "",
    exclude_used: bool = True,
    similarity_threshold: float = 0.65,
    preferred_type: str = "Mixed",
    provider: str = "demo",
) -> dict[str, Any]:
    """Assemble a balanced, similarity-checked set of questions + step-by-step solutions."""
    used_provider = provider
    fallback_note = ""

    # If user explicitly picked gemini/openai and configured it, try live LLM generation
    if provider in ("gemini", "openai"):
        has_key = (provider == "gemini" and _RUNTIME_CONFIG["gemini_api_key"]) or (
            provider == "openai" and _RUNTIME_CONFIG["openai_api_key"]
        )
        if has_key:
            try:
                generated_items = _generate_via_external_llm(
                    provider=provider,
                    exam_name=exam_name,
                    units=units,
                    difficulty_mix=difficulty_mix,
                    syllabus_notes=syllabus_notes,
                    bank_questions=bank_questions,
                    exclude_used=exclude_used,
                    similarity_threshold=similarity_threshold,
                    preferred_type=preferred_type,
                )
                return {
                    "questions": generated_items,
                    "provider_used": provider,
                    "fallback_note": "",
                }
            except Exception as exc:
                fallback_note = f"Live {provider.title()} call failed ({exc}); fell back to built-in Demo Synthesizer."
                used_provider = "demo"
        else:
            fallback_note = f"No {provider.title()} API key set yet; generated using built-in Demo Synthesizer."
            used_provider = "demo"

    # Built-in Demo Synthesizer: draws unused bank items first, checks similarity, and synthesizes gaps
    selected: list[dict[str, Any]] = []
    chosen_ids: set[str] = set()
    chosen_texts: list[dict[str, Any]] = list(bank_questions)
    synth_counter = 0

    for u in units:
        u_name = u["name"].strip()
        u_count = max(1, int(u.get("question_count", 1)))
        u_marks = max(1, int(u.get("marks", 2)))
        marks_slots = _allocate_item_marks(u_marks, u_count)
        diff_slots = _allocate_difficulties(u_count, difficulty_mix)
        random.shuffle(diff_slots)

        # Gather candidate bank questions for this unit
        unit_pool = [
            q for q in bank_questions
            if q["unit"].strip().lower() == u_name.lower()
            and q["id"] not in chosen_ids
            and (not exclude_used or q.get("used_count", 0) == 0)
        ]

        # Also support fuzzy match if user wrote custom unit name containing keywords
        if not unit_pool:
            u_tokens = set(tokenize(u_name))
            if u_tokens:
                unit_pool = [
                    q for q in bank_questions
                    if q["id"] not in chosen_ids
                    and (not exclude_used or q.get("used_count", 0) == 0)
                    and len(u_tokens & set(tokenize(q["unit"] + " " + q["question_text"]))) >= 2
                ]

        for i in range(u_count):
            target_m = marks_slots[i]
            target_d = diff_slots[i]
            want_type = preferred_type if preferred_type in ("MCQ", "Short Answer", "Descriptive") else (
                "Descriptive" if target_m >= 8 else ("Short Answer" if target_m >= 5 else "MCQ")
            )

            picked = None
            # Prefer exact difficulty + matching type, then matching type, then any unused in unit pool
            ranked = sorted(
                [q for q in unit_pool if q["id"] not in chosen_ids],
                key=lambda q: (
                    0 if q["difficulty"] == target_d else 1,
                    0 if q["question_type"] == want_type else 1,
                    abs(float(q["marks"]) - target_m),
                ),
            )
            for cand in ranked:
                # Check similarity against already-selected questions in this paper
                paper_sim = find_similar_questions(
                    cand["question_text"],
                    selected,
                    threshold=similarity_threshold,
                    exclude_ids={cand["id"]},
                    top_k=1,
                )
                if not paper_sim["is_duplicate"]:
                    picked = cand
                    break

            if picked:
                chosen_ids.add(picked["id"])
                bank_sim = find_similar_questions(
                    picked["question_text"],
                    bank_questions,
                    threshold=similarity_threshold,
                    exclude_ids={picked["id"]},
                    top_k=1,
                )
                item = {
                    "id": f"pq-{uuid.uuid4().hex[:8]}",
                    "bank_id": picked["id"],
                    "code": picked["code"],
                    "unit": u_name,
                    "question_type": picked["question_type"],
                    "difficulty": picked["difficulty"],
                    "marks": target_m,
                    "question_text": picked["question_text"],
                    "options": picked.get("options", []),
                    "answer": picked["answer"],
                    "solution": picked["solution"],
                    "shortcut": picked.get("shortcut", ""),
                    "source": "verified-bank",
                    "similarity_percent": bank_sim["max_percent"],
                    "similarity_flagged": bank_sim["is_duplicate"],
                    "closest_match_code": bank_sim["closest_match"]["code"] if bank_sim["closest_match"] else "",
                    "was_used_before": picked.get("used_count", 0) > 0,
                    "review_status": "pending",
                    "reviewer_note": "",
                    "flag_reason": "",
                }
            else:
                synth_counter += 1
                gen = _synthesize_question_from_notes(
                    unit_name=u_name,
                    marks=target_m,
                    difficulty=target_d,
                    q_type=want_type,
                    notes=syllabus_notes,
                    seed_idx=synth_counter + i,
                )
                sim = find_similar_questions(
                    gen["question_text"],
                    chosen_texts,
                    threshold=similarity_threshold,
                    top_k=1,
                )
                item = {
                    "id": f"pq-{uuid.uuid4().hex[:8]}",
                    "bank_id": None,
                    "code": f"SYN-{synth_counter:02d}",
                    "unit": u_name,
                    "question_type": gen["question_type"],
                    "difficulty": target_d,
                    "marks": target_m,
                    "question_text": gen["question_text"],
                    "options": gen["options"],
                    "answer": gen["answer"],
                    "solution": gen["solution"],
                    "shortcut": gen["shortcut"],
                    "source": "demo-synthesizer",
                    "similarity_percent": sim["max_percent"],
                    "similarity_flagged": sim["is_duplicate"],
                    "closest_match_code": sim["closest_match"]["code"] if sim["closest_match"] else "",
                    "was_used_before": False,
                    "review_status": "pending",
                    "reviewer_note": "",
                    "flag_reason": "",
                }
                chosen_texts.append(item)
            selected.append(item)

    return {
        "questions": selected,
        "provider_used": used_provider,
        "fallback_note": fallback_note,
    }


def _generate_via_external_llm(
    provider: str,
    exam_name: str,
    units: list[dict[str, Any]],
    difficulty_mix: dict[str, int],
    syllabus_notes: str,
    bank_questions: list[dict[str, Any]],
    exclude_used: bool,
    similarity_threshold: float,
    preferred_type: str,
) -> list[dict[str, Any]]:
    used_samples = [
        q["question_text"][:120]
        for q in bank_questions
        if exclude_used and q.get("used_count", 0) > 0
    ][:15]

    unit_spec = json.dumps(units, indent=2)
    system_prompt = (
        "You are an expert academic and Indian Government Exam paper setter. "
        "Return ONLY valid JSON with key 'questions' containing an array of question objects. "
        "Every question MUST have: unit, question_type ('MCQ' | 'Short Answer' | 'Descriptive'), "
        "difficulty ('Easy' | 'Medium' | 'Hard'), marks (number), question_text, options (4 strings for MCQ else []), "
        "answer, solution (clear step-by-step derivation), shortcut (concise tip)."
    )
    prompt = (
        f"Exam / Course: {exam_name}\n"
        f"Preferred question type: {preferred_type}\n"
        f"Target difficulty mix: {json.dumps(difficulty_mix)}\n"
        f"Exact unit blueprint (every unit MUST appear and unit marks MUST match exactly):\n{unit_spec}\n"
        f"Additional syllabus/study notes:\n{syllabus_notes[:3000] or '(none provided)'}\n"
        f"DO NOT repeat or paraphrase these previously used questions:\n{json.dumps(used_samples)}\n"
        "Ensure all math/factual answers are double-checked and step-by-step solutions match the options."
    )
    raw = _call_active_llm(provider, prompt, system_prompt=system_prompt, json_mode=True)
    parsed = _extract_json_block(raw)
    items = parsed.get("questions", parsed if isinstance(parsed, list) else [])

    normalized: list[dict[str, Any]] = []
    for idx, q in enumerate(items, start=1):
        sim = find_similar_questions(
            q.get("question_text", ""),
            bank_questions + normalized,
            threshold=similarity_threshold,
            top_k=1,
        )
        normalized.append(
            {
                "id": f"pq-{uuid.uuid4().hex[:8]}",
                "bank_id": None,
                "code": f"AI-{idx:02d}",
                "unit": q.get("unit", units[0]["name"]),
                "question_type": q.get("question_type", "MCQ"),
                "difficulty": q.get("difficulty", "Medium"),
                "marks": float(q.get("marks", 2)),
                "question_text": str(q.get("question_text", "")).strip(),
                "options": list(q.get("options", [])) if isinstance(q.get("options"), list) else [],
                "answer": str(q.get("answer", "")).strip(),
                "solution": str(q.get("solution", "")).strip(),
                "shortcut": str(q.get("shortcut", "")).strip(),
                "source": f"{provider}-llm",
                "similarity_percent": sim["max_percent"],
                "similarity_flagged": sim["is_duplicate"],
                "closest_match_code": sim["closest_match"]["code"] if sim["closest_match"] else "",
                "was_used_before": False,
                "review_status": "pending",
                "reviewer_note": "",
                "flag_reason": "",
            }
        )
    return normalized


def regenerate_single_question(
    target_question: dict[str, Any],
    existing_paper_questions: list[dict[str, Any]],
    bank_questions: list[dict[str, Any]],
    syllabus_notes: str = "",
    similarity_threshold: float = 0.65,
    provider: str = "demo",
) -> dict[str, Any]:
    """Replace one flagged/rejected question with a fresh non-duplicate alternative."""
    avoid_ids = {q.get("bank_id") for q in existing_paper_questions if q.get("bank_id")}
    avoid_ids.add(target_question.get("bank_id"))
    unit_name = target_question["unit"]
    marks = float(target_question["marks"])
    diff = target_question.get("difficulty", "Medium")

    if provider in ("gemini", "openai") and (
        (provider == "gemini" and _RUNTIME_CONFIG["gemini_api_key"])
        or (provider == "openai" and _RUNTIME_CONFIG["openai_api_key"])
    ):
        try:
            prompt = (
                f"Generate ONE replacement question for unit '{unit_name}', marks={marks}, difficulty='{diff}', "
                f"type='{target_question.get('question_type', 'MCQ')}'. "
                f"Do NOT repeat or paraphrase: \"{target_question['question_text']}\". "
                f"Syllabus context: {syllabus_notes[:1200]}. "
                "Return JSON object with keys: question_text, options, answer, solution, shortcut, question_type, difficulty."
            )
            raw = _call_active_llm(provider, prompt, "Return only valid JSON.", json_mode=True)
            data = _extract_json_block(raw)
            sim = find_similar_questions(
                data.get("question_text", ""),
                bank_questions + existing_paper_questions,
                threshold=similarity_threshold,
                top_k=1,
            )
            return {
                **target_question,
                "id": target_question["id"],
                "bank_id": None,
                "code": f"RG-{uuid.uuid4().hex[:3].upper()}",
                "question_text": data["question_text"],
                "options": data.get("options", []),
                "answer": data["answer"],
                "solution": data["solution"],
                "shortcut": data.get("shortcut", ""),
                "source": f"{provider}-regenerated",
                "similarity_percent": sim["max_percent"],
                "similarity_flagged": sim["is_duplicate"],
                "closest_match_code": sim["closest_match"]["code"] if sim["closest_match"] else "",
                "review_status": "pending",
                "flag_reason": "",
                "reviewer_note": "Regenerated replacement — ready for review.",
            }
        except Exception:
            pass

    # Demo fallback: pull an unused non-duplicate bank question in the same unit
    candidates = [
        q for q in bank_questions
        if q["unit"].lower() == unit_name.lower()
        and q["id"] not in avoid_ids
        and q.get("used_count", 0) == 0
    ]
    for cand in candidates:
        sim = find_similar_questions(
            cand["question_text"],
            existing_paper_questions,
            threshold=similarity_threshold,
            exclude_ids={target_question["id"]},
            top_k=1,
        )
        if not sim["is_duplicate"]:
            bank_sim = find_similar_questions(
                cand["question_text"],
                bank_questions,
                threshold=similarity_threshold,
                exclude_ids={cand["id"]},
                top_k=1,
            )
            return {
                **target_question,
                "bank_id": cand["id"],
                "code": cand["code"],
                "question_type": cand["question_type"],
                "difficulty": cand["difficulty"],
                "marks": marks,
                "question_text": cand["question_text"],
                "options": cand.get("options", []),
                "answer": cand["answer"],
                "solution": cand["solution"],
                "shortcut": cand.get("shortcut", ""),
                "source": "verified-bank-swap",
                "similarity_percent": bank_sim["max_percent"],
                "similarity_flagged": bank_sim["is_duplicate"],
                "closest_match_code": bank_sim["closest_match"]["code"] if bank_sim["closest_match"] else "",
                "review_status": "pending",
                "flag_reason": "",
                "reviewer_note": f"Swapped with unused bank item {cand['code']}.",
            }

    gen = _synthesize_question_from_notes(
        unit_name=unit_name,
        marks=marks,
        difficulty=diff,
        q_type=target_question.get("question_type", "Short Answer"),
        notes=syllabus_notes or target_question["question_text"],
        seed_idx=random.randint(1, 20),
    )
    sim = find_similar_questions(gen["question_text"], existing_paper_questions, threshold=similarity_threshold, top_k=1)
    return {
        **target_question,
        "bank_id": None,
        "code": f"RG-{uuid.uuid4().hex[:3].upper()}",
        "question_text": gen["question_text"],
        "options": gen["options"],
        "answer": gen["answer"],
        "solution": gen["solution"],
        "shortcut": gen["shortcut"],
        "source": "demo-regenerated",
        "similarity_percent": sim["max_percent"],
        "similarity_flagged": sim["is_duplicate"],
        "closest_match_code": sim["closest_match"]["code"] if sim["closest_match"] else "",
        "review_status": "pending",
        "flag_reason": "",
        "reviewer_note": "Synthesized replacement — verify before approval.",
    }


def answer_query(
    message: str,
    active_paper: dict[str, Any] | None,
    bank_questions: list[dict[str, Any]],
    provider: str = "demo",
) -> dict[str, Any]:
    """Context-aware query bot grounded in the Exams Guide, Active Paper, and Question Bank."""
    q_clean = message.strip()
    q_low = normalize_text(q_clean)
    sources: list[str] = []

    # Retrieve relevant context from active paper, exam directory, and question bank
    context_chunks: list[str] = []

    # 1. Check if user asks about a specific question number like Q1, Q2, question 3
    q_num_match = re.search(r"\b(?:q|question)\s*#?\s*(\d+)\b", q_low)
    matched_paper_q = None
    if active_paper and q_num_match:
        idx = int(q_num_match.group(1)) - 1
        qs = active_paper.get("questions", [])
        if 0 <= idx < len(qs):
            matched_paper_q = (idx + 1, qs[idx])
            sources.append(f"Active Paper {active_paper['paper_code']} — Q{idx + 1}")
            context_chunks.append(
                f"Active Paper Q{idx + 1}: {qs[idx]['question_text']}\nAnswer: {qs[idx]['answer']}\nSolution: {qs[idx]['solution']}\nShortcut: {qs[idx].get('shortcut', '')}"
            )

    # 2. Match relevant Indian Government Exams from PDF directory
    matched_exams = []
    for ex in EXAMS_DIRECTORY:
        ex_blob = f"{ex['name']} {ex['short_name']} {ex['tier']} {ex['category']} {ex['flow']} {ex['notes']}"
        score = compare_questions(q_clean, ex_blob)["score"]
        if ex["short_name"].lower() in q_clean.lower() or ex["id"].replace("-", " ") in q_low:
            score += 0.5
        if score >= 0.14:
            matched_exams.append((score, ex))
    matched_exams.sort(key=lambda x: x[0], reverse=True)
    for _, ex in matched_exams[:4]:
        sources.append(f"Exams Guide — {ex['short_name']} ({ex['tier']})")
        context_chunks.append(
            f"{ex['name']} [{ex['tier']}, Interview: {'Yes' if ex['interview'] else 'No'}]: {ex['flow']}. Posts: {ex['posts']}. Notes: {ex['notes']}"
        )

    # 3. Match relevant bank questions
    bank_matches = find_similar_questions(q_clean, bank_questions, threshold=0.25, top_k=3)["matches"]
    for bm in bank_matches:
        full_q = next((x for x in bank_questions if x["id"] == bm["id"]), None)
        if full_q:
            sources.append(f"Question Bank — {full_q['code']}")
            context_chunks.append(
                f"Bank {full_q['code']} ({full_q['unit']}): {full_q['question_text']} | Answer: {full_q['answer']} | Solution: {full_q['solution'][:260]}"
            )

    if active_paper:
        bal = active_paper.get("balance_report", {})
        rev = active_paper.get("review_summary", {})
        context_chunks.append(
            f"Active Paper Status: {active_paper['title']} ({active_paper['paper_code']}), "
            f"Total Marks={active_paper['total_marks']}, Balanced={bal.get('is_valid')}, "
            f"Approved={rev.get('approved', 0)}/{rev.get('total', 0)}, Status={active_paper['status']}"
        )

    # If external LLM configured & selected, ground its answer in retrieved context
    if provider in ("gemini", "openai") and (
        (provider == "gemini" and _RUNTIME_CONFIG["gemini_api_key"])
        or (provider == "openai" and _RUNTIME_CONFIG["openai_api_key"])
    ):
        try:
            system_prompt = (
                "You are PaperCraft Query Bot, an accurate academic & Indian Government Exam assistant. "
                "Answer concisely using the provided context (Exams Selection Guide PDF, Active Paper, Question Bank). "
                "Cite question numbers, exam tiers, or step-by-step math clearly. Do not invent facts."
            )
            prompt = f"Context:\n" + "\n---\n".join(context_chunks[:8]) + f"\n\nUser Question: {q_clean}"
            reply = _call_active_llm(provider, prompt, system_prompt=system_prompt, json_mode=False)
            return {"reply": reply.strip(), "sources": list(dict.fromkeys(sources))[:5], "provider_used": provider}
        except Exception:
            pass

    # Intelligent Demo Mode response engine
    if matched_paper_q:
        num, pq = matched_paper_q
        lines = [
            f"**Q{num} ({pq['unit']} · {pq['difficulty']} · {pq['marks']:g} marks)**",
            f"> {pq['question_text']}",
            f"\n**Correct Answer / Key:** {pq['answer']}",
            f"\n**Step-by-Step Solution:**\n{pq['solution']}",
        ]
        if pq.get("shortcut"):
            lines.append(f"\n**Quick Shortcut:** {pq['shortcut']}")
        if pq.get("similarity_percent") is not None:
            lines.append(
                f"\n*Deduplication audit: {pq['similarity_percent']}% max overlap · Review status: {pq.get('review_status', 'pending').upper()}.*"
            )
        return {"reply": "\n".join(lines), "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if any(k in q_low for k in ("balance", "blueprint", "unit coverage", "review status", "ready", "finalize")) and active_paper:
        bal = active_paper.get("balance_report", {})
        rev = active_paper.get("review_summary", {})
        issues = bal.get("issues", [])
        issue_txt = "\n".join(f"- {it['message']}" for it in issues) if issues else "- None — every unit is covered and total marks match exactly."
        sources.insert(0, f"Active Paper {active_paper['paper_code']}")
        reply = (
            f"**Audit for {active_paper['title']} (`{active_paper['paper_code']}`)**\n"
            f"- **Blueprint Balance:** {'Passed' if bal.get('is_valid') else 'Needs Attention'} ({bal.get('actual_total_marks', active_paper['total_marks']):g} / {active_paper['total_marks']:g} marks across {bal.get('covered_units', 0)}/{bal.get('unit_count', 0)} units)\n"
            f"- **Teacher Review Gate:** {rev.get('approved', 0)}/{rev.get('total', 0)} approved, {rev.get('flagged', 0)} flagged, {rev.get('pending', 0)} pending\n"
            f"- **Paper Status:** `{active_paper['status']}`\n\n"
            f"**Balance Findings:**\n{issue_txt}"
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if any(k in q_low for k in ("compare", "difference", "vs")) and len(matched_exams) >= 2:
        ex1, ex2 = matched_exams[0][1], matched_exams[1][1]
        shared = sorted(set(ex1["core_overlap"]) & set(ex2["core_overlap"]))
        reply = (
            f"**Comparison: {ex1['short_name']} vs {ex2['short_name']}**\n\n"
            f"- **{ex1['short_name']}** — *{ex1['tier']}* · Interview: **{'Yes' if ex1['interview'] else 'No'}**\n"
            f"  Flow: {ex1['flow']}\n"
            f"- **{ex2['short_name']}** — *{ex2['tier']}* · Interview: **{'Yes' if ex2['interview'] else 'No'}**\n"
            f"  Flow: {ex2['flow']}\n\n"
            f"**Overlapping Core Sections:** {', '.join(shared) if shared else 'Check individual syllabus units.'}\n"
            f"*Tip:* Both can be prepared together by building a balanced paper across the overlapping sections."
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if ("3 tier" in q_low or "three tier" in q_low or "interview" in q_low) and "no interview" not in q_low:
        three = [e["short_name"] for e in EXAMS_DIRECTORY if e["tier"] == "3-Tier"]
        sources.append("Exams Guide — Tier Overview (Page 1–2)")
        reply = (
            "**Three-Tier Exams (Prelims → Mains → Interview / Personality Test)**\n"
            "Reserved primarily for Group A, Group B, and officer-level roles:\n"
            + ", ".join(three[:16])
            + ("\n\n**Strategic Note:** Many share Quantitative Aptitude, Reasoning, English Language, and General Awareness.")
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if "no interview" in q_low or "1 tier" in q_low or "one tier" in q_low or "2 tier" in q_low or "two tier" in q_low:
        t1 = [e["short_name"] for e in EXAMS_DIRECTORY if e["tier"] == "1-Tier"]
        t2 = [e["short_name"] for e in EXAMS_DIRECTORY if e["tier"] == "2-Tier"]
        sources.append("Exams Guide — 1-Tier & 2-Tier (Page 1, 3–4)")
        reply = (
            "**Exams Without a Personal Interview**\n"
            f"- **1-Tier (Single Written/CBT → Skill/PET → DV):** {', '.join(t1)}\n"
            f"- **2-Tier (Tier 1 Screening → Tier 2 Merit → Typing/LPT/CPT → DV):** {', '.join(t2)}"
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if "overlap" in q_low or "strategy" in q_low or "prepare" in q_low:
        sources.append("Exams Guide — Strategic Note (Page 4)")
        reply = (
            "**Strategic Overlap Across Indian Government Exams**\n"
            f"The four core overlapping sections are: **{', '.join(CORE_OVERLAPPING_SECTIONS)}**.\n\n"
            "Preparing rigorously for a **3-tier** exam (e.g., RBI Grade B, SBI PO, UPSC CSE) or a strong **2-tier** exam (e.g., SSC CGL) naturally prepares you for overlapping 1-tier and clerical examinations. Always verify the latest official notification for post-specific eligibility, age limits, and syllabus updates."
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if "ignite" in q_low or "limitation" in q_low or "repeat" in q_low or "format" in q_low or "review" in q_low:
        sources.append("IGNITE-2026 Problem Statement")
        reply = (
            "**How PaperCraft Studio Solves All 4 IGNITE-2026 Limitations**\n"
            "1. **Questions repeat:** Every question tracks prior usage (`used_in_papers`) and runs multi-metric similarity detection (token cosine + word bigram + char 4-gram) before insertion.\n"
            "2. **Unbalanced papers:** Blueprint rules enforce every syllabus unit appears and exact total marks match before finalizing.\n"
            "3. **AI errors:** Generated papers enter `Needs Review` — teachers must approve, edit, flag, or regenerate every item before marking the paper Final.\n"
            "4. **Custom college formats:** Switch templates (College Semester, UPSC Descriptive, SSC/Banking CBT, or Custom) and export directly to PDF or Word (`.docx`)."
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if matched_exams:
        ex = matched_exams[0][1]
        reply = (
            f"**{ex['name']}** (`{ex['tier']}`)\n"
            f"- **Selection Flow:** {ex['flow']}\n"
            f"- **Interview:** {'Yes' if ex['interview'] else 'No'}\n"
            f"- **Representative Posts:** {ex['posts']}\n"
            f"- **Notes:** {ex['notes']}\n\n"
            f"You can open the **Exams & Syllabus** tab and click **Create Paper** on *{ex['short_name']}* to build a balanced mock with solutions!"
        )
        return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    if bank_matches:
        top = next((x for x in bank_questions if x["id"] == bank_matches[0]["id"]), None)
        if top:
            reply = (
                f"**Closest match from the Question Bank (`{top['code']}` · {top['unit']})**\n"
                f"> {top['question_text']}\n\n"
                f"**Answer:** {top['answer']}\n"
                f"**Solution:**\n{top['solution']}"
            )
            return {"reply": reply, "sources": list(dict.fromkeys(sources))[:4], "provider_used": "demo"}

    tier_summary = "; ".join(f"{t['tier']}: {t['major_examples']}" for t in TIER_OVERVIEW)
    return {
        "reply": (
            "I can help with anything across your **Active Question Paper**, the **Indian Government Exams Selection Guide**, "
            "and the **Verified Question Bank**.\n\nTry asking:\n"
            "- *\"Explain Q1 step by step with a shortcut\"*\n"
            "- *\"Which 3-tier exams have an interview?\"*\n"
            "- *\"Compare SSC CGL and APPSC Group 2\"*\n"
            "- *\"Is this paper balanced across units?\"*\n"
            "- *\"How do you prevent repeated questions?\"*\n\n"
            f"*Loaded tiers:* {tier_summary}."
        ),
        "sources": ["Exams Guide", "IGNITE-2026 Problem Statement"],
        "provider_used": "demo",
    }
