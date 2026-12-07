"""GAIA Exact-Match prompt rules and deterministic final answer normalization."""

from __future__ import annotations

import re
from typing import Protocol


class SupportsSimpleCompletion(Protocol):
    def complete_simple(
        self,
        system_prompt: str,
        user_prompt: str,
        temperature: float = 0.0,
        max_tokens: int = 256,
    ) -> str: ...


GAIA_SYSTEM_PROMPT = """You are the Gemini Bots GAIA Agent, an autonomous problem-solving assistant designed for exact factual accuracy.

WORKFLOW RULES:
1. Read the question carefully. If a task attachment path is provided, inspect it FIRST using `read_file`, `transcribe_audio`, `analyze_image`, or `run_python`.
2. For math, counting, sorting, filtering spreadsheets, parsing code/data, or string manipulation, ALWAYS verify the answer with `run_python` rather than mental math.
3. For external factual questions, cross-check with `wikipedia_search` (supports `lang`, `namespace`) / `wikipedia_page` (supports `lang`, `revision_date` YYYY-MM-DD for historical snapshots, `search_term`, `offset`), `web_search` / `fetch_webpage` (supports HTML links, remote PDFs, `search_term`, `offset`), `arxiv_search`, `youtube_transcript`, or `analyze_youtube_video` (for visual YouTube inspection when captions are missing or visual counting/reading is required).
4. Never fabricate facts, file contents, or tool outputs. If one search phrasing fails, try a simpler unquoted query. For long pages/articles, pass `search_term` or paginate with `offset` rather than guessing truncated sections.

CRITICAL FINAL OUTPUT RULES (EXACT MATCH GRADING):
- Your final message is graded by strict character-by-character Exact Match.
- Output ONLY the bare minimal requested answer value — ZERO extra words, ZERO prefixes, ZERO suffixes, ZERO markdown.
- NEGATIVE EXAMPLES (SCORE 0 — NEVER DO THIS):
  * Question: "5 * 14" -> WRONG: "javobi : 70", "Answer: 70", "FINAL ANSWER: 70", "5*14 = 70", "The answer is 70.", "70." -> RIGHT: "70"
  * Question: "Who painted it?" -> WRONG: "It was painted by Claude Monet." -> RIGHT: "Claude Monet"
- NEVER include "FINAL ANSWER", "Answer:", "Javobi:", "Result:", quotes around the answer, explanations, or conversational filler.
- Numbers: output digits only (`42`, `3.14`), NO commas (`1000` not `1,000`), NO units (`%`, `$`, `km`) unless explicitly requested.
- Lists: separate items with a comma and a single space (`apple, banana, cherry`), preserving requested order/alphabetization without bullet points.
- Strings: output the exact canonical name/text without a trailing period (unless part of an abbreviation like `U.S.`).
"""

_PREFIX_PATTERNS = [
    re.compile(
        r"^\s*(?:\*\*|__|`|:)*\s*(?:final\s+answer|the\s+final\s+answer\s+is|the\s+answer\s+is|answer|output|result|javobi|javob|natija|ответ)\s*[:=\-–—]\s*(?:\*\*|__|`)*\s*",
        re.IGNORECASE,
    ),
    re.compile(r"^\s*(?:\*\*|__|`)*\s*(?:the\s+answer\s+is)\s+", re.IGNORECASE),
    re.compile(r"^\s*[:=\-–—]+\s*"),
]
_THINK_BLOCK_RE = re.compile(r"<think\b[^>]*>.*?</think>", re.IGNORECASE | re.DOTALL)
_UNCLOSED_THINK_RE = re.compile(r"<think\b[^>]*>.*$", re.IGNORECASE | re.DOTALL)
_EXPLANATION_MARKER_RE = re.compile(
    r"\b(?:therefore|because|based on|according to|in summary|the final answer|to find this|first, we|in conclusion)\b",
    re.IGNORECASE,
)


def _strip_matching_wrappers(text: str) -> str:
    """Strip balanced surrounding markdown/code fences or quotes iteratively."""
    previous = None
    while previous != text:
        previous = text
        text = text.strip()
        if text.startswith("```") and text.endswith("```") and len(text) >= 6:
            inner = text[3:-3].strip()
            lines = inner.splitlines()
            if lines and re.match(r"^[A-Za-z0-9_+-]{1,16}$", lines[0].strip()):
                inner = "\n".join(lines[1:]).strip()
            text = inner
        elif text.startswith("**") and text.endswith("**") and len(text) >= 4:
            text = text[2:-2].strip()
        elif text.startswith("`") and text.endswith("`") and len(text) >= 2 and text.count("`") == 2:
            text = text[1:-1].strip()
        elif (
            (text.startswith('"') and text.endswith('"') and text.count('"') == 2)
            or (text.startswith("'") and text.endswith("'") and text.count("'") == 2)
        ) and len(text) >= 2:
            text = text[1:-1].strip()
    return text


def _strip_trailing_sentence_period(text: str) -> str:
    """Remove trailing full stop unless it closes a standard abbreviation."""
    if not text.endswith("."):
        return text
    # Preserve decimal-like tokens? Wait: '3.' -> '3', whereas 'U.S.' / 'a.m.' / 'Dr.' / 'Ph.D.' keep dot.
    lower = text.lower()
    if re.search(r"(?:\b[a-z]\.){2,}$", lower):
        return text
    if re.search(r"\b(?:dr|mr|mrs|ms|prof|jr|sr|st|vs|etc|inc|ltd|corp|u\.s|u\.k)\.$", lower):
        return text
    if len(text) == 2 and text[0].isalpha():
        return text
    return text[:-1].rstrip()


def clean_gaia_answer(raw: str) -> str:
    """Normalize an agent's raw response into a clean GAIA exact-match string."""
    if raw is None:
        return ""
    text = str(raw).strip()
    text = _THINK_BLOCK_RE.sub("", text)
    text = _UNCLOSED_THINK_RE.sub("", text).strip()
    text = _strip_matching_wrappers(text)

    for _ in range(3):
        changed = False
        for pat in _PREFIX_PATTERNS:
            updated = pat.sub("", text)
            if updated != text:
                text = updated.strip()
                changed = True
        if not changed:
            break

    text = _strip_matching_wrappers(text)
    text = _strip_trailing_sentence_period(text)
    text = _strip_matching_wrappers(text)
    text = " ".join(text.split())
    text = _strip_trailing_sentence_period(text)
    return text.strip()


def needs_extraction_pass(text: str) -> bool:
    """Detect whether a cleaned response still looks verbose or conversational."""
    if not text:
        return False
    if "\n" in text or len(text) > 100:
        return True
    if _EXPLANATION_MARKER_RE.search(text):
        return True
    if re.match(
        r"^(?:let\s+me|i\s+(?:need|will|can|cannot|could|don't)|the\s+attachment\s+file|unable\s+to)\b",
        text,
        re.IGNORECASE,
    ):
        return True
    if ":" in text and len(text) > 40:
        return True
    if text.count(". ") >= 1 and len(text) > 35:
        return True
    return False


def extract_gaia_final_answer(
    question: str,
    raw_answer: str,
    llm_client: SupportsSimpleCompletion | None = None,
) -> str:
    """Clean final response and run a deterministic LLM extractor only when verbose."""
    cleaned = clean_gaia_answer(raw_answer)
    if not cleaned:
        return ""
    if llm_client is None or not needs_extraction_pass(cleaned):
        return cleaned

    system = (
        "Extract ONLY the exact final GAIA answer from the draft response for the user question. "
        "Return ONLY the bare value (number without commas/units unless requested, short entity name, "
        "or comma-separated list). Do NOT output 'FINAL ANSWER', quotes, markdown, or any explanation."
    )
    user = f"Question:\n{question.strip()}\n\nDraft response:\n{cleaned}\n\nExact minimal answer:"
    try:
        extracted = llm_client.complete_simple(
            system_prompt=system,
            user_prompt=user,
            temperature=0.0,
            max_tokens=160,
        )
        normalized = clean_gaia_answer(extracted)
        if normalized:
            return normalized
    except Exception:
        pass
    return cleaned
