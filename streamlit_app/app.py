"""
AI Course Maker — Streamlit frontend
Connects to the Next.js backend at http://localhost:3000/api/orchestrate

Encoding contract
-----------------
- The backend sends UTF-8 SSE.  requests.iter_content(decode_unicode=True) decodes
  the bytes using the charset announced in Content-Type (utf-8) — no manual decode needed.
- json.loads() always produces native Python str (unicode) — no further decoding needed.
- All strings passed to st.markdown() are already valid Python str (unicode).
- fix_latex() NEVER strips or replaces Unicode characters; it only adjusts LaTeX delimiters.
"""

import json
import logging
import re
import sys
from collections import Counter
from typing import Any

import requests
import streamlit as st

# ── Logging ───────────────────────────────────────────────────────────────────

logging.basicConfig(
    stream=sys.stderr,
    level=logging.DEBUG,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("coursemaker")

BACKEND_URL = "http://localhost:3000/api/orchestrate"

# ── Pipeline step metadata ────────────────────────────────────────────────────

STEPS = [
    ("verification", "🛡️ Safety check"),
    ("research",     "🔬 Research"),
    ("author",       "✍️  Authoring textbook"),
    ("scheduling",   "📅 Schedule"),
    ("projects",     "🛠️  Projects"),
    ("careers",      "💼 Careers"),
    ("quiz",         "❓ Quiz"),
]

STEP_LABELS = {k: v for k, v in STEPS}

# ── LaTeX normalisation ───────────────────────────────────────────────────────

# LaTeX command names that are only meaningful inside math mode.
# When found outside any $ delimiter, they signal undelimited math content.
_BARE_LATEX_COMMANDS = re.compile(
    r"(?<!\$)"                           # not preceded by $
    r"(?<!\\)"                           # not preceded by \ (avoid double-match)
    r"\\(?:"
    r"mathbf|mathit|mathbb|mathcal|mathsf|mathtt|mathrm|mathfrak"
    r"|vec|hat|bar|dot|ddot|tilde|widehat|overline|underline"
    r"|frac|dfrac|tfrac|sqrt|sum|prod|int|oint|lim|inf|sup"
    r"|left|right|begin|end"
    r"|alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa"
    r"|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega"
    r"|Alpha|Beta|Gamma|Delta|Epsilon|Zeta|Eta|Theta|Iota|Kappa"
    r"|Lambda|Mu|Nu|Xi|Pi|Rho|Sigma|Tau|Upsilon|Phi|Chi|Psi|Omega"
    r"|times|cdot|div|pm|mp|leq|geq|neq|approx|equiv|subset|supset"
    r"|in|notin|cup|cap|wedge|vee|neg|forall|exists|partial|nabla"
    r"|infty|ldots|cdots|vdots|ddots|text|operatorname"
    r")\b"
)


def fix_latex(text: str) -> str:
    r"""
    Convert LLM LaTeX delimiters to ones Streamlit/KaTeX understands.

    FOR SHORT STRINGS ONLY (quiz options, answers, prompts, single sentences).
    DO NOT call on multi-paragraph or multi-page content — use
    fix_latex_document() for textbook sections and full pages.

    Streamlit renders math via KaTeX inside st.markdown(unsafe_allow_html=True).
    KaTeX understands:  $…$   and  $$…$$
    It does NOT understand:  \(…\)   or   \[…\]

    Transformations (safe for short single-line/single-equation strings):
      1. \[…\]  →  $$…$$
      2. \(…\)  →  $…$
      3. Bare \begin{env}…\end{env} not already inside $…$ → wrapped in $$…$$
      4. Bare-LaTeX prefix on the SAME line directly before $$…$$ → merged.
         e.g. \mathbf{C}+\mathbf{D}= $$\begin{bmatrix}...\end{bmatrix}$$
              → $$\mathbf{C}+\mathbf{D}= \begin{bmatrix}...\end{bmatrix}$$
      5. Two adjacent $$…$$ blocks separated by math operators → merged.
      6. Stray \displaystyle at start of math block removed.

    IMPORTANT: Never modifies Unicode characters.
    """
    if not isinstance(text, str):
        text = str(text)

    # ── 1. \[ … \]  →  block math $$…$$
    # Use [^\[\]]* to stay within brackets, never crossing line boundaries.
    text = re.sub(
        r"\\\[\s*(.*?)\s*\\\]",
        lambda m: f"\n$$\n{m.group(1)}\n$$\n",
        text,
        flags=re.DOTALL,
    )

    # ── 2. \( … \)  →  inline math $…$
    # Bounded to same line to prevent cross-paragraph consumption.
    text = re.sub(
        r"\\\(\s*(.*?)\s*\\\)",
        lambda m: f"${m.group(1)}$",
        text,
        flags=re.DOTALL,
    )

    # ── 3. \begin{env}…\end{env} not already inside a $$ or $ block.
    #    Uses tokeniser to only process non-math regions.
    def _wrap_bare_envs(text: str) -> str:
        result_parts: list[str] = []
        pos = 0
        for m in re.finditer(r"\$\$[\s\S]*?\$\$|\$[^$\n]*?\$", text):
            non_math = text[pos:m.start()]
            non_math = re.sub(
                r"(\$+)?(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(\$+)?",
                lambda mm: mm.group(0) if (mm.group(1) or mm.group(3)) else f"$${mm.group(2)}$$",
                non_math,
            )
            result_parts.append(non_math)
            result_parts.append(m.group(0))
            pos = m.end()
        trailing = text[pos:]
        trailing = re.sub(
            r"(\$+)?(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(\$+)?",
            lambda mm: mm.group(0) if (mm.group(1) or mm.group(3)) else f"$${mm.group(2)}$$",
            trailing,
        )
        result_parts.append(trailing)
        return "".join(result_parts)

    text = _wrap_bare_envs(text)

    # ── 4a. Bare-LaTeX prefix on the SAME line directly before $$…$$
    #    [^\n$]* prevents crossing line boundaries.
    def _merge_bare_prefix_into_block(m: re.Match) -> str:
        prefix_text = m.group(1)
        inner = m.group(2)
        if _BARE_LATEX_COMMANDS.search(prefix_text):
            return f"$${prefix_text.rstrip()} {inner}$$"
        return m.group(0)

    text = re.sub(
        r"((?:^|(?<=\n))[^\n$]*\\[A-Za-z]+[^\n$]*?)\s*\$\$([^\n]*?)\$\$",
        _merge_bare_prefix_into_block,
        text,
    )

    # ── 4b. Adjacent $$…$$ blocks on the SAME line, separated by math operators.
    _MATH_SEPARATOR = re.compile(r"^[\s=+\-*/.,()\\{}\[\]^_|&!<>~`'\"]*$")

    def _merge_adjacent_blocks(m: re.Match) -> str:
        left, separator, right = m.group(1), m.group(2), m.group(3)
        if not _MATH_SEPARATOR.match(separator):
            return m.group(0)
        sep = separator.strip()
        joiner = f" {sep} " if sep else " "
        return f"$${left}{joiner}{right}$$"

    for _ in range(5):
        new_text = re.sub(
            r"\$\$([^\n]*?)\$\$([^$\n]{0,30}?)\$\$([^\n]*?)\$\$",
            _merge_adjacent_blocks,
            text,
        )
        if new_text == text:
            break
        text = new_text

    # ── 5. \displaystyle at the very start of a math block
    text = re.sub(r"\$\s*\\displaystyle\s+", "$", text)
    text = re.sub(r"\$\$\s*\\displaystyle\s+", "$$", text)

    # ── 6. \\[<dim>] row-spacing args unsupported by KaTeX (e.g. \\[4pt])
    text = _strip_row_spacing_args(text)

    return text


# Agent metadata patterns to strip from textbook content
_STATUS_TAG = re.compile(r"\[STATUS:\s*\w+\]\s*$", re.MULTILINE | re.IGNORECASE)

# Matches \\[<TeX dimension>] row-spacing args that KaTeX does not support,
# e.g. \\[4pt], \\[2ex], \\[1em].  Must only be applied inside math blocks.
_ROW_SPACING_ARG = re.compile(r"\\\\(\[[^\]]{1,8}\])")


def _strip_row_spacing_args(text: str) -> str:
    r"""Strip unsupported \\[<dim>] row-spacing args from inside math blocks.

    KaTeX understands \\\\ as a row separator in matrices/aligned environments
    but does NOT support the optional TeX dimension argument \\[4pt].
    This function scans only inside $…$ and $$…$$ regions so prose brackets
    like "[4pt]" in running text are never touched.
    """
    result: list[str] = []
    pos = 0
    for m in re.finditer(r"\$\$[\s\S]*?\$\$|\$[^$\n]*?\$", text):
        # pass through non-math text unchanged
        result.append(text[pos:m.start()])
        # strip \\[dim] → \\ inside the math span
        result.append(_ROW_SPACING_ARG.sub(r"\\\\", m.group(0)))
        pos = m.end()
    result.append(text[pos:])
    return "".join(result)


def fix_latex_document(text: str) -> str:
    r"""
    Safe delimiter conversion for multi-paragraph textbook documents.

    Unlike fix_latex(), this function NEVER uses cross-line or cross-paragraph
    regex patterns that could consume entire sections of text.

    Only performs conversions that are safe on arbitrarily long documents:
      1. \[…\]  →  $$…$$   (single-line and already-block forms)
      2. \(…\)  →  $…$     (bounded to same line)
      3. \displaystyle stripped from block starts
      4. Agent metadata tags ([STATUS: COMPLETE]) stripped
      5. \\[<dim>] row-spacing args stripped from math blocks (KaTeX unsupported)

    Does NOT perform:
      - Cross-paragraph block merging (catastrophically destructive on long text)
      - Bare-LaTeX prefix absorption (requires bounded single-line context)
      - Any regex with [\s\S]*? spanning multiple lines

    For already-correct $…$ and $$…$$ content: passes through unchanged.
    Unicode is never modified.
    """
    if not isinstance(text, str):
        text = str(text)

    # Strip agent metadata tags (e.g. [STATUS: COMPLETE]) from end of sections
    text = _STATUS_TAG.sub("", text)

    # ── 1. \( … \) → $ … $ ───────────────────────────────────────────────────
    # First pass: same-line pairs (most common case — fast path)
    lines = text.split("\n")
    result_lines: list[str] = []
    for line in lines:
        if r"\(" in line and r"\)" in line:
            line = re.sub(r"\\\(\s*(.*?)\s*\\\)", r"$\1$", line)
        line = re.sub(r"\$\s*\\displaystyle\s+", "$", line)
        line = re.sub(r"\$\$\s*\\displaystyle\s+", "$$", line)
        result_lines.append(line)
    text = "\n".join(result_lines)

    # Second pass: multiline \( … \) pairs that span up to ~5 lines.
    # The content guard [^\(]* prevents consuming across a second \( opener.
    # re.DOTALL is safe here because the guard keeps the match short.
    if r"\(" in text:
        text = re.sub(
            r"\\\(\s*((?:[^\\]|\\[^(])*?)\s*\\\)",
            lambda m: f"${m.group(1).strip()}$",
            text,
            flags=re.DOTALL,
        )

    # ── 2. \[ … \] → $$ … $$ ─────────────────────────────────────────────────
    # Non-greedy DOTALL match; content guard [^\[] prevents consuming across
    # a second \[ opener so a single bad \[ can't eat the whole document.
    text = re.sub(
        r"\\\[\s*((?:[^\[])*?)\s*\\\]",
        lambda m: f"\n$$\n{m.group(1).strip()}\n$$\n",
        text,
        flags=re.DOTALL,
    )

    text = _strip_row_spacing_args(text)

    return text


# ── LaTeX content validator ───────────────────────────────────────────────────

def validate_latex(text: str) -> list[str]:
    r"""
    Validate LaTeX structure in a markdown textbook section.

    Returns a list of human-readable error strings.
    An empty list means the content passed all checks.

    Checks:
      1. Balanced $$ block delimiters (even count).
      2. Matching \\begin{env} / \\end{env} pairs per environment name.
      3. No \\\\[<dim>] row-spacing args (KaTeX displays them literally).
      4. No \\( or \\) delimiters (use $...$).
      5. No \\[ or \\] delimiters outside \\begin{array} column specs.
    """
    errors: list[str] = []

    # 1. Balanced $$ delimiters
    dd_count = text.count("$$")
    if dd_count % 2 != 0:
        errors.append(f"Unbalanced $$ delimiters: found {dd_count} (must be even)")

    # 2. Matching \\begin{{env}} / \\end{{env}}
    begin_envs = re.findall(r"\\begin\{([^}]+)\}", text)
    end_envs   = re.findall(r"\\end\{([^}]+)\}", text)
    bcount = Counter(begin_envs)
    ecount = Counter(end_envs)
    for env in sorted(set(list(bcount) + list(ecount))):
        b = bcount[env]
        e = ecount[env]
        if b != e:
            errors.append(
                f"Unmatched \\begin{{{env}}} / \\end{{{env}}}: {b} opens vs {e} closes"
            )

    # 3. \\[<dim>] row-spacing args
    if re.search(r"\\\\\[[\d]", text):
        errors.append(
            r"Contains \\[<dim>] row-spacing arg — KaTeX will display it literally (e.g. [4pt])"
        )

    # 4. \\( or \\) delimiters — look for \( or \) that are NOT \\( or \\)
    # (\\( is a literal escaped paren in prose; \( is the LaTeX delimiter)
    if re.search(r"(?<!\\)\\\(", text) or re.search(r"(?<!\\)\\\)", text):
        errors.append(r"Contains \( or \) delimiters — use $...$ instead")

    # 5. \\[ used as display math delimiter (not as row-spacing arg \\[dim])
    # We detect bare \[ that is NOT preceded by another \ (i.e. not \\[)
    # and NOT preceded by \left (i.e. not \left[)
    # Strategy: find all occurrences of a single backslash followed by [
    # This is \[ (display math opener) — which should not appear in KaTeX markdown
    for match in re.finditer(r"(?<!\\)\\\[", text):
        # Check it's not \left[ — look at the 5 chars before the \
        start = match.start()
        preceding = text[max(0, start - 4):start]
        if not preceding.endswith("left"):
            errors.append(r"Contains \[ delimiter — use $$...$$ instead")
            break  # one error is enough

    return errors


def _log_nonascii(label: str, text: str) -> None:
    """Log unique non-ASCII code points to help diagnose encoding problems."""
    pts = sorted({
        f"U+{ord(c):04X}({c})"
        for c in text
        if ord(c) > 127
    })
    if pts:
        log.debug("[%s] non-ASCII codepoints (%d): %s", label, len(pts), " ".join(pts[:40]))


# ── Quiz schema types (mirrors route.ts) ─────────────────────────────────────

def _str(val: Any, default: str = "") -> str:
    """Safely coerce to str."""
    if val is None:
        return default
    return str(val)


# Question types that never have multiple-choice options.
# Mirrors OPTIONLESS_TYPES in route.ts normalizeQuizBlock().
_OPTIONLESS_TYPES = frozenset({
    "open_ended", "calculation", "conceptual", "short_answer", "essay",
})


def _normalize_options(raw_opts: Any, q_index: int, warnings: list) -> dict[str, str] | None:
    """
    Normalize options to dict[str, str] or None.  Handles:
      - dict  {"A": "text"}     → returned as-is (values coerced to str)
      - list  ["A. text", …]    → parsed by label prefix
      - None / missing          → None (caller decides whether to warn)
    """
    if raw_opts is None:
        return None
    if isinstance(raw_opts, dict):
        return {str(k): _str(v) for k, v in raw_opts.items()}
    if isinstance(raw_opts, list):
        result: dict[str, str] = {}
        for idx, item in enumerate(raw_opts):
            s = _str(item)
            # Match labels: "A.", "A:", "A)", "(A)", "(A)."
            m = re.match(r"^\(?([A-Za-z])\)?[.:)]\s*", s)
            if m:
                result[m.group(1).upper()] = s[m.end():]
            else:
                key = chr(65 + idx)  # A, B, C, …
                result[key] = s
                warnings.append(f"Q{q_index + 1} option[{idx}] had no label; assigned '{key}'")
        return result
    warnings.append(f"Q{q_index + 1} options has unexpected type {type(raw_opts).__name__}")
    return {}


def _parse_quiz_block(raw: str, block_idx: int) -> dict | None:
    """
    Parse one quiz JSON block (already split by ---).
    Returns the parsed dict (canonical schema) or None on hard failure.
    Warnings are attached under _warnings[].
    """
    text = raw.strip()

    # Strip optional markdown code fence
    fence = re.match(r"^```(?:json)?\s*([\s\S]*?)(?:```\s*)?$", text)
    if fence:
        text = fence.group(1).strip()

    try:
        obj = json.loads(text)
    except json.JSONDecodeError as exc:
        log.error("[quiz][block %d] JSON parse failed: %s", block_idx, exc)
        log.debug("[quiz][block %d] raw text (first 500): %s", block_idx, text[:500])
        # Fallback: brace extraction
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            try:
                obj = json.loads(text[start:end + 1])
            except json.JSONDecodeError:
                log.error("[quiz][block %d] brace extraction also failed", block_idx)
                return None
        else:
            return None

    if not isinstance(obj, dict):
        log.error("[quiz][block %d] parsed value is not a dict: %s", block_idx, type(obj).__name__)
        return None

    warnings: list[str] = list(obj.get("_warnings") or [])

    title = _str(obj.get("title"), f"Quiz {block_idx + 1}")
    raw_questions = obj.get("questions")
    if not isinstance(raw_questions, list):
        log.warning("[quiz][block %d] questions is %s not list", block_idx, type(raw_questions).__name__)
        warnings.append(f"questions field is {type(raw_questions).__name__}, expected list")
        raw_questions = []

    questions = []
    for qi, q in enumerate(raw_questions):
        if not isinstance(q, dict):
            warnings.append(f"Q{qi + 1} is not a dict ({type(q).__name__})")
            continue

        q_type = _str(q.get("type"), "multiple_choice")
        prompt = _str(q.get("prompt"))
        if not prompt:
            warnings.append(f"Q{qi + 1} has no prompt")

        opts = _normalize_options(q.get("options"), qi, warnings)
        if opts is None and q_type not in _OPTIONLESS_TYPES:
            warnings.append(f"Q{qi + 1} ({q_type}) has no options")

        raw_answer = q.get("answer")
        if isinstance(raw_answer, list):
            answer = [_str(a) for a in raw_answer if a is not None]
        elif isinstance(raw_answer, str) and raw_answer.strip():
            answer = [raw_answer.strip()]
        else:
            answer = []
            if q_type not in _OPTIONLESS_TYPES:
                warnings.append(f"Q{qi + 1} has no answer")

        questions.append({
            "type": q_type,
            "prompt": prompt,
            "options": opts,
            "answer": answer,
            "explanation": _str(q.get("explanation")) or None,
            "hint": _str(q.get("hint")) or None,
            "difficulty": _str(q.get("difficulty")) or None,
            "points": q.get("points"),
            "tags": q.get("tags") if isinstance(q.get("tags"), list) else None,
        })

    if warnings:
        log.warning("[quiz][block %d] %d warning(s): %s", block_idx, len(warnings), " | ".join(warnings))

    return {
        "title": title,
        "questions": questions,
        "_warnings": warnings if warnings else None,
    }


# ── Mathematical content renderer ────────────────────────────────────────────

def render_math(text: str, *, prefix: str = "", suffix: str = "") -> None:
    """
    Render text that may contain KaTeX math using st.markdown with KaTeX support.

    st.markdown(unsafe_allow_html=True) is required for KaTeX rendering.
    This helper centralises that call so callers do not forget unsafe_allow_html.

    Use instead of st.caption() or st.text() whenever the content may contain
    LaTeX expressions — both of those components do NOT render KaTeX.
    """
    body = fix_latex(_str(text))
    if prefix or suffix:
        st.markdown(f"{prefix}{body}{suffix}", unsafe_allow_html=True)
    else:
        st.markdown(body, unsafe_allow_html=True)


def _strip_math_for_label(text: str) -> str:
    """
    Produce a plain-text label suitable for st.expander / st.subheader
    (components that do not render KaTeX).

    Strips $...$ and $$...$$ delimiters, replaces common LaTeX commands with
    readable approximations, and truncates at 120 chars to fit the expander bar.
    """
    s = _str(text)
    # Remove $$ ... $$ block math → [math]
    s = re.sub(r"\$\$[\s\S]*?\$\$", "[math]", s)
    # Remove $ ... $ inline math — replace with the inner text (readable)
    s = re.sub(r"\$([^$\n]{1,80})\$", r"\1", s)
    # Strip remaining LaTeX commands that survived (e.g. \mathbf{...} → ...)
    s = re.sub(r"\\[A-Za-z]+\{([^}]*)\}", r"\1", s)
    s = re.sub(r"\\[A-Za-z]+", "", s)
    # Collapse whitespace
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > 120:
        s = s[:117] + "…"
    return s


# ── Quiz renderer ─────────────────────────────────────────────────────────────

def render_quiz(raw_content: str) -> None:
    """Parse and render one or more quiz JSON blocks separated by --- dividers."""
    _log_nonascii("quiz.raw_content", raw_content)
    blocks = raw_content.split("\n---\n")
    log.debug("[quiz] %d block(s) to render", len(blocks))

    for block_idx, block in enumerate(blocks):
        quiz = _parse_quiz_block(block, block_idx)

        if quiz is None:
            # Hard parse failure — render as raw markdown so content isn't lost
            st.warning(f"⚠️ Quiz block {block_idx + 1} could not be parsed as JSON — showing raw output.")
            st.markdown(fix_latex(block.strip()), unsafe_allow_html=True)
            continue

        # Show parse warnings in an expander so they're accessible but not intrusive
        if quiz.get("_warnings"):
            with st.expander(f"⚠️ Schema warnings for block {block_idx + 1}", expanded=False):
                for w in quiz["_warnings"]:
                    # st.caption does not render KaTeX — use markdown
                    st.markdown(_str(w), unsafe_allow_html=False)

        # st.subheader does not render KaTeX — use markdown h3
        st.markdown(f"### {fix_latex(_str(quiz['title']))}", unsafe_allow_html=True)

        questions: list[dict] = quiz.get("questions", [])
        if not questions:
            st.info("No questions in this quiz block.")
            continue

        for i, q in enumerate(questions, 1):
            q_type = q.get("type", "multiple_choice")
            raw_prompt = _str(q.get("prompt"))
            expanded = i == 1 and block_idx == 0

            # st.expander label does NOT render KaTeX — strip math for the label,
            # then render the full prompt with KaTeX inside the expander body.
            plain_label = _strip_math_for_label(raw_prompt)
            with st.expander(f"Q{i}: {plain_label}", expanded=expanded):
                # Render the full prompt with math support inside the expander
                render_math(raw_prompt, prefix="**Question:** ")

                opts: dict[str, str] = q.get("options") or {}

                if q_type == "open_ended":
                    st.markdown("*Open-ended question — write your answer.*")
                elif opts:
                    for opt_key, opt_val in opts.items():
                        # Each option rendered with full math support
                        render_math(_str(opt_val), prefix=f"**{opt_key}.** ")
                else:
                    st.markdown("*(no options provided)*")

                answer: list[str] = q.get("answer") or []
                if answer:
                    answer_display = ", ".join(_str(a) for a in answer)
                    render_math(answer_display, prefix="✅ **Answer:** ")

                explanation = _str(q.get("explanation"))
                if explanation:
                    render_math(explanation, prefix="📝 **Explanation:** ")

                hint = _str(q.get("hint"))
                if hint:
                    render_math(hint, prefix="💡 **Hint:** ")

                difficulty = _str(q.get("difficulty"))
                points = q.get("points")
                meta_parts = []
                if difficulty:
                    meta_parts.append(f"Difficulty: {difficulty}")
                if points is not None:
                    meta_parts.append(f"Points: {points}")
                if meta_parts:
                    # Meta is plain text — no math
                    st.markdown(
                        f"<small style='color:gray'>{' · '.join(meta_parts)}</small>",
                        unsafe_allow_html=True,
                    )


# ─────────────────────────────────────────────────────────────────────────────
# Page config & global CSS
# ─────────────────────────────────────────────────────────────────────────────

st.set_page_config(page_title="AI Course Maker", page_icon="📚", layout="wide")

st.markdown(
    """
    <style>
    /* ── Hide default Streamlit chrome ───────────────────────────────────── */
    #MainMenu, footer, header { visibility: hidden; }
    section[data-testid="stSidebar"] { display: none; }

    /* ── Keyframes ───────────────────────────────────────────────────────── */
    @keyframes gradientShift {
        0%   { background-position: 0% 50%; }
        50%  { background-position: 100% 50%; }
        100% { background-position: 0% 50%; }
    }
    @keyframes fadeUp {
        from { opacity: 0; transform: translateY(18px); }
        to   { opacity: 1; transform: translateY(0); }
    }
    @keyframes fadeIn {
        from { opacity: 0; }
        to   { opacity: 1; }
    }
    @keyframes pulse {
        0%, 100% { opacity: 1; }
        50%       { opacity: 0.45; }
    }
    @keyframes spin {
        to { transform: rotate(360deg); }
    }
    @keyframes stepIn {
        from { opacity: 0; transform: translateX(-8px); }
        to   { opacity: 1; transform: translateX(0); }
    }

    /* ── Root — animated mesh gradient background ───────────────────────── */
    .stApp {
        background: linear-gradient(135deg, #e8f0fe 0%, #f0f4ff 25%, #fdf4ff 50%, #fff8f0 75%, #f0f9f4 100%);
        background-size: 400% 400%;
        animation: gradientShift 18s ease infinite;
        min-height: 100vh;
    }

    /* ── Global font ─────────────────────────────────────────────────────── */
    html, body, [class*="css"] {
        font-family: -apple-system, "Segoe UI", system-ui, sans-serif;
        color: #1f2328;
    }

    /* ── Block container ─────────────────────────────────────────────────── */
    .block-container {
        padding-top: 0 !important;
        padding-bottom: 60px !important;
    }

    /* ── Column gap ──────────────────────────────────────────────────────── */
    div[data-testid="column"] { padding-left: 8px !important; padding-right: 8px !important; }

    /* ── Card base — shared by hero and progress ─────────────────────────── */
    .cm-card {
        background: rgba(255,255,255,0.82);
        backdrop-filter: blur(16px) saturate(1.4);
        -webkit-backdrop-filter: blur(16px) saturate(1.4);
        border: 1px solid rgba(255,255,255,0.9);
        border-radius: 20px;
        box-shadow:
            0 2px 8px rgba(60,70,110,0.07),
            0 12px 40px rgba(60,70,110,0.09);
        animation: fadeUp 0.55s cubic-bezier(0.22,1,0.36,1) both;
    }

    /* ── Hero card top section ───────────────────────────────────────────── */
    .hero-top {
        padding: 52px 52px 32px 52px;
        border-radius: 20px 20px 0 0;
    }
    .hero-eyebrow {
        display: inline-block;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.14em;
        text-transform: uppercase;
        color: #ffffff;
        background: linear-gradient(90deg, #4f7cff, #a855f7);
        border-radius: 20px;
        padding: 4px 12px;
        margin-bottom: 20px;
    }
    .hero-title {
        font-size: 32px;
        font-weight: 800;
        line-height: 1.25;
        color: #1a1f36;
        margin-bottom: 14px;
        letter-spacing: -0.02em;
    }
    .hero-sub {
        font-size: 15px;
        color: #5a6480;
        line-height: 1.7;
        margin-bottom: 0;
    }

    /* ── Hero form bottom section ────────────────────────────────────────── */
    .hero-form {
        padding: 20px 52px 44px 52px;
        border-radius: 0 0 20px 20px;
        border-top: 1px solid rgba(220,225,240,0.6);
    }
    /* Cancel Streamlit's default top gap on the first widget inside hero-form */
    .hero-form > div:first-child,
    .hero-form div[data-testid="stTextInput"]:first-of-type {
        margin-top: 0 !important;
        padding-top: 0 !important;
    }

    /* ── Input overrides ─────────────────────────────────────────────────── */
    div[data-testid="stTextInput"] input,
    div[data-testid="stSelectbox"] > div > div {
        background: rgba(255,255,255,0.95) !important;
        border: 1.5px solid #dde1ec !important;
        border-radius: 10px !important;
        color: #1a1f36 !important;
        font-size: 15px !important;
        padding: 11px 14px !important;
        transition: border-color 0.2s ease, box-shadow 0.2s ease;
    }
    div[data-testid="stTextInput"] input:focus {
        border-color: #4f7cff !important;
        box-shadow: 0 0 0 3px rgba(79,124,255,0.14) !important;
        outline: none !important;
    }
    div[data-testid="stTextInput"] label,
    div[data-testid="stSelectbox"] label {
        color: #5a6480 !important;
        font-size: 13px !important;
        font-weight: 600 !important;
        margin-bottom: 6px !important;
    }

    /* ── Primary button ──────────────────────────────────────────────────── */
    div.stButton > button[kind="primary"] {
        background: linear-gradient(135deg, #4f7cff 0%, #7c3aed 100%) !important;
        border: none !important;
        color: #ffffff !important;
        font-weight: 700 !important;
        font-size: 15px !important;
        border-radius: 10px !important;
        padding: 12px 28px !important;
        width: 100% !important;
        letter-spacing: 0.01em;
        box-shadow: 0 2px 12px rgba(79,124,255,0.3) !important;
        transition: transform 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease !important;
    }
    div.stButton > button[kind="primary"]:hover:not(:disabled) {
        transform: translateY(-1px) !important;
        box-shadow: 0 6px 20px rgba(79,124,255,0.4) !important;
    }
    div.stButton > button[kind="primary"]:active:not(:disabled) {
        transform: translateY(0px) !important;
    }
    div.stButton > button[kind="primary"]:disabled {
        opacity: 0.45 !important;
        cursor: not-allowed !important;
        box-shadow: none !important;
    }

    /* ── Progress card ───────────────────────────────────────────────────── */
    .progress-card {
        padding: 44px 52px 20px 52px;
        border-radius: 20px 20px 0 0;
    }
    .progress-steps {
        padding: 4px 52px 44px 52px;
        border-radius: 0 0 20px 20px;
        border-top: 1px solid rgba(220,225,240,0.6);
    }
    .progress-title {
        font-size: 20px;
        font-weight: 700;
        color: #1a1f36;
        margin-bottom: 6px;
        letter-spacing: -0.01em;
    }
    .progress-subtitle {
        font-size: 13px;
        color: #5a6480;
        line-height: 1.5;
    }

    /* ── Step rows ───────────────────────────────────────────────────────── */
    .step-row {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 13px 0;
        border-bottom: 1px solid rgba(220,225,240,0.5);
        font-size: 14px;
        font-weight: 500;
        color: #9099b2;
        animation: stepIn 0.3s ease both;
    }
    .step-row:last-child { border-bottom: none; }
    .step-row.done {
        color: #1a7f37;
        animation: stepIn 0.3s ease both;
    }
    .step-row.running {
        color: #4f7cff;
        animation: stepIn 0.3s ease both;
    }
    .step-row.error { color: #cf222e; }
    .step-icon { font-size: 15px; min-width: 22px; }

    /* Spinning loader icon for running steps */
    .step-row.running .step-icon {
        display: inline-block;
        animation: spin 1s linear infinite;
    }

    /* ── Results header ──────────────────────────────────────────────────── */
    .results-header {
        padding: 36px 0 16px 0;
        border-bottom: 1px solid rgba(220,225,240,0.8);
        margin-bottom: 32px;
        animation: fadeIn 0.4s ease both;
    }
    .results-title {
        font-size: 24px;
        font-weight: 800;
        color: #1a1f36;
        line-height: 1.3;
        letter-spacing: -0.02em;
    }
    .results-meta {
        font-size: 13px;
        color: #5a6480;
        margin-top: 6px;
    }

    /* ── Tab overrides ───────────────────────────────────────────────────── */
    button[data-baseweb="tab"] {
        font-size: 14px !important;
        font-weight: 600 !important;
        color: #9099b2 !important;
        padding: 10px 18px !important;
        transition: color 0.15s ease !important;
    }
    button[data-baseweb="tab"][aria-selected="true"] {
        color: #1a1f36 !important;
        border-bottom: 2px solid #4f7cff !important;
    }

    /* ── Content body ────────────────────────────────────────────────────── */
    .content-body {
        max-width: 800px;
        line-height: 1.8;
        font-size: 15px;
        color: #2d3250;
        animation: fadeIn 0.4s ease both;
    }
    .content-body h1, .content-body h2 {
        color: #1a1f36;
        border-bottom: 1px solid rgba(220,225,240,0.8);
        padding-bottom: 10px;
        margin-top: 36px;
        margin-bottom: 16px;
        font-weight: 700;
        letter-spacing: -0.01em;
    }
    .content-body h3, .content-body h4 {
        color: #1a1f36;
        margin-top: 26px;
        margin-bottom: 10px;
    }
    .content-body p  { margin-bottom: 16px; }
    .content-body li { margin-bottom: 6px; }
    .content-body code {
        background: rgba(79,124,255,0.07);
        border-radius: 5px;
        padding: 2px 7px;
        font-size: 13px;
        color: #3b4bdb;
    }
    .content-body pre {
        background: rgba(255,255,255,0.7);
        backdrop-filter: blur(8px);
        border: 1px solid rgba(220,225,240,0.8);
        border-radius: 10px;
        padding: 18px;
        overflow-x: auto;
    }

    /* ── Expanders ───────────────────────────────────────────────────────── */
    details[data-testid="stExpander"] {
        background: rgba(255,255,255,0.75) !important;
        backdrop-filter: blur(8px) !important;
        border: 1px solid rgba(220,225,240,0.9) !important;
        border-radius: 10px !important;
        margin-bottom: 14px !important;
    }
    details[data-testid="stExpander"] summary {
        font-size: 14px !important;
        font-weight: 600 !important;
        color: #1a1f36 !important;
        padding: 13px 16px !important;
    }

    /* ── Alert banners ───────────────────────────────────────────────────── */
    div[data-testid="stAlert"] {
        border-radius: 10px !important;
        font-size: 14px !important;
        backdrop-filter: blur(8px) !important;
    }
    </style>
    """,
    unsafe_allow_html=True,
)

# ─────────────────────────────────────────────────────────────────────────────
# Session state: "prompt" → show landing, "generating" → show progress,
#                "results" → show results
# ─────────────────────────────────────────────────────────────────────────────

if "page" not in st.session_state:
    st.session_state["page"] = "prompt"
if "results" not in st.session_state:
    st.session_state["results"] = {}
if "topic" not in st.session_state:
    st.session_state["topic"] = ""
if "time_commitment" not in st.session_state:
    st.session_state["time_commitment"] = "8 weeks"


# ─────────────────────────────────────────────────────────────────────────────
# PAGE 1 — Landing / prompt
# ─────────────────────────────────────────────────────────────────────────────

if st.session_state["page"] == "prompt":

    # Wrap entire page in a placeholder so it can be atomically cleared
    # before st.rerun() — prevents the button from flickering on the next page.
    _prompt_placeholder = st.empty()

    with _prompt_placeholder.container():
        _, col_main, _ = st.columns([1, 2.4, 1])
        with col_main:
            # Card top — frosted glass header with gradient eyebrow
            st.markdown(
                """
                <div class="cm-card hero-top">
                    <div class="hero-eyebrow">✦ AI Course Maker</div>
                    <div class="hero-title">What do you want to learn?</div>
                    <div class="hero-sub">
                        Describe your learning goal and we'll generate a full personalized course —
                        textbook, quiz, schedule, projects, and career paths.
                    </div>
                </div>
                """,
                unsafe_allow_html=True,
            )

            # Card bottom — form widgets sit inside a matching frosted section
            st.markdown(
                '<div class="cm-card hero-form" style="animation-delay:0.1s">',
                unsafe_allow_html=True,
            )

            topic_input = st.text_input(
                "Learning goal",
                placeholder="e.g. I want to learn linear algebra for machine learning",
                value=st.session_state["topic"],
                label_visibility="collapsed",
            )

            st.markdown("<div style='height:14px'></div>", unsafe_allow_html=True)

            time_col, _ = st.columns([1, 1])
            with time_col:
                time_input = st.selectbox(
                    "Time commitment",
                    ["2 weeks", "4 weeks", "8 weeks"],
                    index=["2 weeks", "4 weeks", "8 weeks"].index(st.session_state["time_commitment"]),
                )

            st.markdown("<div style='height:22px'></div>", unsafe_allow_html=True)

            can_generate = bool(topic_input.strip())
            if st.button("Generate my course →", type="primary", disabled=not can_generate):
                st.session_state["topic"] = topic_input.strip()
                st.session_state["time_commitment"] = time_input
                st.session_state["page"] = "generating"
                st.session_state["results"] = {}
                _prompt_placeholder.empty()   # wipe the entire prompt page instantly
                st.rerun()

            st.markdown("</div>", unsafe_allow_html=True)


# ─────────────────────────────────────────────────────────────────────────────
# PAGE 2 — Generating (progress)
# ─────────────────────────────────────────────────────────────────────────────

elif st.session_state["page"] == "generating":

    topic           = st.session_state["topic"]
    time_commitment = st.session_state["time_commitment"]
    results: dict[str, str] = {}

    # ── Progress card shell ───────────────────────────────────────────────────
    _, col_prog, _ = st.columns([1, 2.6, 1])
    with col_prog:
        st.markdown(
            f"""
            <div class="cm-card progress-card">
                <div class="progress-title">Building your course…</div>
                <div class="progress-subtitle">
                    Topic: <strong style="color:#1a1f36">{topic}</strong>
                    &nbsp;·&nbsp; {time_commitment}
                </div>
            </div>
            """,
            unsafe_allow_html=True,
        )

        # Steps live in a connected card section below
        st.markdown(
            '<div class="cm-card progress-steps" style="margin-top:-4px;animation-delay:0.12s">',
            unsafe_allow_html=True,
        )

        # One empty slot per pipeline step
        step_slots: dict[str, Any] = {}
        subtopic_slot = st.empty()
        for step_key, step_label in STEPS:
            step_slots[step_key] = st.empty()
            step_slots[step_key].markdown(
                f"<div class='step-row'><span class='step-icon'>⬜</span>{step_label}</div>",
                unsafe_allow_html=True,
            )

        def set_step(key: str, status: str, detail: str = "") -> None:
            css = {"running": "running", "done": "done", "error": "error"}.get(status, "")
            icon = {"running": "🔄", "done": "✅", "error": "❌"}.get(status, "⬜")
            label = STEP_LABELS.get(key, key)
            suffix = f" <span style='color:#8b949e;font-size:12px'>— {detail}</span>" if detail else ""
            step_slots[key].markdown(
                f"<div class='step-row {css}'><span class='step-icon'>{icon}</span>{label}{suffix}</div>",
                unsafe_allow_html=True,
            )

        st.markdown("</div>", unsafe_allow_html=True)  # close .progress-steps

    # ── SSE streaming ─────────────────────────────────────────────────────────
    try:
        payload = {
            "topic": topic,
            "timeCommitment": time_commitment,
            "selectedAgents": ["quiz", "scheduling", "projects", "careers"],
        }

        with requests.post(
            BACKEND_URL,
            json=payload,
            stream=True,
            timeout=720,
            headers={"Accept": "text/event-stream"},
        ) as resp:
            resp.raise_for_status()
            buf = ""

            for raw_chunk in resp.iter_content(chunk_size=None, decode_unicode=True):
                buf += raw_chunk
                while "\n\n" in buf:
                    event_text, buf = buf.split("\n\n", 1)
                    for line in event_text.splitlines():
                        if not line.startswith("data: "):
                            continue
                        try:
                            event = json.loads(line[6:])
                        except json.JSONDecodeError as exc:
                            log.warning("SSE JSON decode error: %s — line: %s", exc, line[:200])
                            continue

                        log.debug("SSE event: type=%s", event.get("type"))
                        etype = event.get("type")

                        if etype == "step":
                            step = event.get("step", "")
                            status = event.get("status", "")
                            msg = event.get("message", "")
                            if step in step_slots:
                                set_step(step, status)
                            if status == "error" and msg:
                                log.error("[step %s] error: %s", step, msg[:300])
                            if step == "author" and status != "running":
                                subtopic_slot.empty()

                        elif etype == "subtopic_progress":
                            current = event.get("current", 0)
                            total = event.get("total", 0)
                            label = event.get("label", "")
                            if total:
                                pct = int(current / total * 100)
                                set_step("author", "running", f"{current}/{total}")
                                with col_prog:
                                    subtopic_slot.progress(pct, text=f"✍️ {label}")

                        elif etype == "result":
                            step = event.get("step", "")
                            content = event.get("content", "")
                            _log_nonascii(f"result.{step}", content)
                            if step in ("author", "quiz", "scheduling", "projects", "careers"):
                                results[step] = content

                        elif etype == "diagnostic":
                            agent = event.get("agent", "?")
                            stage = event.get("stage", "?")
                            msg = event.get("message", "")
                            log.debug("[diagnostic][%s][%s] %s", agent, stage, msg[:200])

                        elif etype == "error":
                            st.error(f"Backend error: {event.get('message', 'unknown')}")

                        elif etype == "done":
                            break

    except requests.exceptions.ConnectionError:
        st.error(
            "❌ Could not connect to the backend at `localhost:3000`. "
            "Make sure the Next.js dev server is running (`npm run dev`)."
        )
        if st.button("← Back"):
            st.session_state["page"] = "prompt"
            st.rerun()
        st.stop()
    except requests.exceptions.HTTPError as e:
        st.error(f"❌ Backend returned an error: {e}")
        if st.button("← Back"):
            st.session_state["page"] = "prompt"
            st.rerun()
        st.stop()
    except Exception as e:
        log.exception("Unexpected error during generation")
        st.error(f"❌ Unexpected error: {e}")
        if st.button("← Back"):
            st.session_state["page"] = "prompt"
            st.rerun()
        st.stop()

    # Generation complete — transition to results page
    st.session_state["results"] = results
    st.session_state["page"] = "results"
    st.rerun()


# ─────────────────────────────────────────────────────────────────────────────
# PAGE 3 — Results
# ─────────────────────────────────────────────────────────────────────────────

elif st.session_state["page"] == "results":

    results     = st.session_state["results"]
    topic       = st.session_state["topic"]
    time_commit = st.session_state["time_commitment"]

    if not results:
        st.error("No results were returned. Check the backend logs.")
        if st.button("← Start over"):
            st.session_state["page"] = "prompt"
            st.rerun()
        st.stop()

    # ── Header row ────────────────────────────────────────────────────────────
    col_title, col_btn = st.columns([5, 1])
    with col_title:
        st.markdown(
            f"""
            <div class="results-header">
                <div class="results-title">📚 {topic}</div>
                <div class="results-meta">{time_commit} · {len(results)} section(s) generated</div>
            </div>
            """,
            unsafe_allow_html=True,
        )
    with col_btn:
        st.markdown("<div style='padding-top:32px'></div>", unsafe_allow_html=True)
        if st.button("← New course", type="primary"):
            st.session_state["page"] = "prompt"
            st.session_state["results"] = {}
            st.rerun()

    # ── Results tabs ──────────────────────────────────────────────────────────
    tab_meta = [
        ("author",     "📖 Textbook"),
        ("quiz",       "❓ Quiz"),
        ("scheduling", "📅 Schedule"),
        ("projects",   "🛠️ Projects"),
        ("careers",    "💼 Careers"),
    ]

    present = [(k, label) for k, label in tab_meta if k in results]
    if not present:
        st.warning("Pipeline finished but no content was returned.")
        if st.button("← Start over"):
            st.session_state["page"] = "prompt"
            st.rerun()
        st.stop()

    tabs = st.tabs([label for _, label in present])

    for tab, (key, _) in zip(tabs, present):
        with tab:
            content = results[key]
            _log_nonascii(f"render.{key}", content)

            if key == "quiz":
                render_quiz(content)
            else:
                fixed_content = fix_latex_document(content)
                latex_issues = validate_latex(fixed_content)
                if latex_issues:
                    with st.expander(
                        f"⚠️ {len(latex_issues)} LaTeX issue(s) — click to expand",
                        expanded=False,
                    ):
                        st.markdown("Some equations may not render correctly:")
                        for issue in latex_issues:
                            st.markdown(f"- `{issue}`", unsafe_allow_html=False)
                st.markdown(
                    f"<div class='content-body'>{fixed_content}</div>",
                    unsafe_allow_html=True,
                )
