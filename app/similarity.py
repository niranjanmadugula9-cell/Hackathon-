"""Similarity & deduplication engine for PaperCraft Studio (IGNITE-2026 Limitation 01).

Combines:
- Normalized token TF-IDF / cosine similarity (with lightweight stemming & stopword removal)
- Word bigram Jaccard similarity
- Character 4-gram Jaccard similarity (catches minor rewording/typos)
"""

from __future__ import annotations

import math
import re
from collections import Counter
from typing import Any

STOPWORDS = {
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
    "of", "in", "to", "for", "on", "with", "at", "by", "from", "as", "into",
    "about", "between", "through", "during", "before", "after", "above", "below",
    "and", "or", "but", "if", "while", "that", "this", "these", "those", "which",
    "who", "whom", "what", "when", "where", "why", "how", "do", "does", "did",
    "have", "has", "had", "can", "could", "will", "would", "shall", "should",
    "may", "might", "must", "it", "its", "they", "them", "their", "we", "our",
    "you", "your", "he", "him", "his", "she", "her", "following", "correct",
    "choose", "select", "option", "given", "below", "find", "calculate", "determine",
    "state", "explain", "briefly", "with", "respect", "regarding", "one", "each",
}


def normalize_text(text: str) -> str:
    text = (text or "").lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def lightweight_stem(word: str) -> str:
    if len(word) <= 3:
        return word
    for suffix in ("ingly", "edly", "ation", "ition", "ment", "ness", "ities", "ity", "ing", "ied", "ies", "ers", "ed", "es", "s"):
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            return word[: -len(suffix)]
    return word


def tokenize(text: str, remove_stops: bool = True) -> list[str]:
    norm = normalize_text(text)
    tokens = [t for t in norm.split(" ") if t]
    if remove_stops:
        filtered = [lightweight_stem(t) for t in tokens if t not in STOPWORDS and len(t) > 1]
        if filtered:
            return filtered
    return [lightweight_stem(t) for t in tokens if len(t) > 1]


def word_bigrams(tokens: list[str]) -> set[str]:
    if len(tokens) < 2:
        return set(tokens)
    return {f"{tokens[i]}_{tokens[i + 1]}" for i in range(len(tokens) - 1)}


def char_ngrams(text: str, n: int = 4) -> set[str]:
    norm = normalize_text(text).replace(" ", "")
    if len(norm) < n:
        return {norm} if norm else set()
    return {norm[i : i + n] for i in range(len(norm) - n + 1)}


def jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / len(a | b)


def cosine_counts(a: Counter[str], b: Counter[str]) -> float:
    if not a or not b:
        return 0.0
    common = set(a.keys()) & set(b.keys())
    if not common:
        return 0.0
    dot = sum(a[k] * b[k] for k in common)
    mag_a = math.sqrt(sum(v * v for v in a.values()))
    mag_b = math.sqrt(sum(v * v for v in b.values()))
    if mag_a == 0 or mag_b == 0:
        return 0.0
    return dot / (mag_a * mag_b)


def compare_questions(candidate_text: str, existing_text: str) -> dict[str, Any]:
    """Compute a composite similarity score (0..1) and overlapping terms."""
    norm_a = normalize_text(candidate_text)
    norm_b = normalize_text(existing_text)
    if not norm_a or not norm_b:
        return {"score": 0.0, "token_cosine": 0.0, "bigram_jaccard": 0.0, "char_jaccard": 0.0, "shared_terms": []}
    if norm_a == norm_b:
        tokens = tokenize(candidate_text)
        return {
            "score": 1.0,
            "token_cosine": 1.0,
            "bigram_jaccard": 1.0,
            "char_jaccard": 1.0,
            "shared_terms": sorted(set(tokens))[:10],
        }

    toks_a = tokenize(candidate_text)
    toks_b = tokenize(existing_text)
    cos = cosine_counts(Counter(toks_a), Counter(toks_b))
    bg = jaccard(word_bigrams(toks_a), word_bigrams(toks_b))
    cg = jaccard(char_ngrams(candidate_text, 4), char_ngrams(existing_text, 4))

    # Weighted blend tuned to catch paraphrases without penalizing shared boilerplate
    score = (0.50 * cos) + (0.25 * bg) + (0.25 * cg)

    raw_a = {w for w in norm_a.split() if w not in STOPWORDS and len(w) > 2}
    raw_b = {w for w in norm_b.split() if w not in STOPWORDS and len(w) > 2}
    shared = sorted(raw_a & raw_b)[:10]

    return {
        "score": round(min(1.0, max(0.0, score)), 4),
        "token_cosine": round(cos, 4),
        "bigram_jaccard": round(bg, 4),
        "char_jaccard": round(cg, 4),
        "shared_terms": shared,
    }


def find_similar_questions(
    candidate_text: str,
    bank_questions: list[dict[str, Any]],
    threshold: float = 0.65,
    exclude_ids: set[str] | None = None,
    top_k: int = 5,
) -> dict[str, Any]:
    """Check candidate text against every banked question and return matches."""
    exclude_ids = exclude_ids or set()
    matches: list[dict[str, Any]] = []
    for q in bank_questions:
        if q.get("id") in exclude_ids:
            continue
        res = compare_questions(candidate_text, q.get("question_text", ""))
        if res["score"] >= 0.15:
            matches.append(
                {
                    "id": q.get("id"),
                    "code": q.get("code") or q.get("id"),
                    "question_text": q.get("question_text"),
                    "unit": q.get("unit"),
                    "exam_family": q.get("exam_family"),
                    "is_used": bool(q.get("used_count", 0) > 0),
                    "used_in_papers": q.get("used_in_papers", []),
                    **res,
                    "flagged": res["score"] >= threshold,
                }
            )
    matches.sort(key=lambda m: m["score"], reverse=True)
    max_score = matches[0]["score"] if matches else 0.0
    flagged = [m for m in matches if m["flagged"]]
    return {
        "max_score": round(max_score, 4),
        "max_percent": round(max_score * 100, 1),
        "threshold": threshold,
        "threshold_percent": round(threshold * 100, 1),
        "is_duplicate": len(flagged) > 0,
        "closest_match": matches[0] if matches else None,
        "matches": matches[:top_k],
    }
