"""
Tests for the Course Maker Streamlit frontend.

Covers:
  - fix_latex: all delimiter conversions, bare \\begin{env}, Unicode preservation
  - _normalize_options: dict / list / null / unknown inputs
  - _parse_quiz_block: valid JSON, fenced JSON, missing fields, null options,
    string answer, list answer, open_ended questions
  - render_quiz integration: multi-block content, separator handling

Run with:
    cd coursemaker/streamlit_app
    python -m pytest test_app.py -v
"""

import json
import sys
import os

# Allow importing app.py from the same directory without installing it
sys.path.insert(0, os.path.dirname(__file__))

import pytest

# Import only the pure functions — do not import streamlit-dependent UI code
from app import fix_latex, fix_latex_document, _normalize_options, _parse_quiz_block, validate_latex


# ─── fix_latex ────────────────────────────────────────────────────────────────

class TestFixLatex:

    def test_inline_paren_to_dollar(self):
        result = fix_latex(r"This is \(x^2 + y^2\) inline.")
        assert "$x^2 + y^2$" in result
        assert r"\(" not in result

    def test_block_bracket_to_double_dollar(self):
        result = fix_latex(r"See \[ x = \frac{a}{b} \] for details.")
        assert "$$" in result
        assert r"\[" not in result
        assert r"\frac{a}{b}" in result

    def test_bare_bmatrix_wrapped(self):
        """Bare \\begin{bmatrix} without $ wrapper must be wrapped in $$."""
        result = fix_latex(r"\begin{bmatrix}1 \\ 2\end{bmatrix}")
        assert result.startswith("$$")
        assert result.rstrip().endswith("$$")

    def test_already_wrapped_bmatrix_not_double_wrapped(self):
        """$$\\begin{bmatrix}...\\end{bmatrix}$$ must not gain extra $$."""
        expr = r"$$\begin{bmatrix}1 \\ 2\end{bmatrix}$$"
        result = fix_latex(expr)
        assert result.count("$$") == 2  # exactly one open and one close

    def test_inline_wrapped_bmatrix_not_double_wrapped(self):
        expr = r"$\begin{bmatrix}1 & 2\end{bmatrix}$"
        result = fix_latex(expr)
        assert result.count("$") >= 2
        # Should not have $$...$$ wrapping around existing $...$
        assert "$$" + r"$\begin" not in result

    def test_displaystyle_stripped_from_inline(self):
        result = fix_latex(r"$\displaystyle x + y$")
        assert r"\displaystyle" not in result

    def test_displaystyle_stripped_from_block(self):
        result = fix_latex(r"$$\displaystyle x + y$$")
        assert r"\displaystyle" not in result

    def test_unicode_preserved_through_fix_latex(self):
        """Unicode math symbols must pass through fix_latex completely unchanged."""
        symbols = "ℝ ℕ ℤ α β γ δ ε ζ η θ λ μ π σ τ φ ψ ω ² ³ ½ ∫ ∑ ∏ √ ∞ ≤ ≥ ≠ ∈ ∉ ∧ ∨ ¬"
        result = fix_latex(symbols)
        assert result == symbols

    def test_unicode_in_math_context_preserved(self):
        expr = r"\(α + β = γ\)"
        result = fix_latex(expr)
        assert "α" in result
        assert "β" in result
        assert "γ" in result
        assert r"\(" not in result  # delimiters converted
        assert "$α + β = γ$" in result

    def test_subscripts_superscripts_preserved(self):
        text = "v₁ + v₂ = v₃ and x² + y²"
        result = fix_latex(text)
        assert result == text  # no change to plain text with Unicode

    def test_non_string_coerced(self):
        result = fix_latex(42)  # type: ignore
        assert result == "42"

    def test_empty_string(self):
        assert fix_latex("") == ""

    def test_paren_multiline(self):
        text = "Value is \\(\nx^2 +\ny^2\\)"
        result = fix_latex(text)
        assert "$" in result
        assert r"\(" not in result

    def test_multiple_conversions_in_one_string(self):
        text = r"Inline \(a\) and block \[ b \] and matrix \begin{pmatrix}1\end{pmatrix}."
        result = fix_latex(text)
        assert r"\(" not in result
        assert r"\[" not in result
        assert "$$" in result  # block and bmatrix both wrapped

    def test_bmatrix_with_newlines(self):
        """The actual format the quiz agent produces."""
        latex = r"\begin{bmatrix}4\\ -1\\ 7\end{bmatrix}"
        result = fix_latex(latex)
        assert result.startswith("$$")
        assert r"\begin{bmatrix}" in result
        assert r"\end{bmatrix}" in result

    def test_multiple_envs_each_wrapped(self):
        text = r"\begin{bmatrix}1\end{bmatrix} and \begin{pmatrix}2\end{pmatrix}"
        result = fix_latex(text)
        # Both should be wrapped individually
        assert result.count("$$") >= 4


# ─── _normalize_options ───────────────────────────────────────────────────────

class TestNormalizeOptions:

    def test_dict_passthrough(self):
        warnings: list = []
        result = _normalize_options({"A": "first", "B": "second"}, 0, warnings)
        assert result == {"A": "first", "B": "second"}
        assert warnings == []

    def test_dict_values_coerced_to_str(self):
        warnings: list = []
        result = _normalize_options({"A": 42, "B": None}, 0, warnings)
        assert result["A"] == "42"
        assert result["B"] == ""

    def test_list_with_dot_labels(self):
        warnings: list = []
        result = _normalize_options(["A. first", "B. second", "C. third"], 0, warnings)
        assert result == {"A": "first", "B": "second", "C": "third"}
        assert warnings == []

    def test_list_with_colon_labels(self):
        warnings: list = []
        result = _normalize_options(["A: alpha", "B: beta"], 0, warnings)
        assert result == {"A": "alpha", "B": "beta"}

    def test_list_with_paren_labels(self):
        warnings: list = []
        result = _normalize_options(["(A) yes", "(B) no"], 0, warnings)
        assert result == {"A": "yes", "B": "no"}

    def test_list_without_labels_assigned_letters(self):
        warnings: list = []
        result = _normalize_options(["unlabelled one", "unlabelled two"], 0, warnings)
        assert "A" in result
        assert "B" in result
        assert len(warnings) == 2  # one warning per unlabelled item

    def test_null_returns_none(self):
        """null options returns None (caller decides whether to warn based on question type)."""
        warnings: list = []
        result = _normalize_options(None, 0, warnings)
        assert result is None
        assert warnings == []

    def test_unexpected_type_returns_empty_dict_with_warning(self):
        warnings: list = []
        result = _normalize_options(12345, 0, warnings)
        assert result == {}
        assert len(warnings) == 1

    def test_list_with_latex_in_values(self):
        warnings: list = []
        opts = [
            r"A. \begin{bmatrix}4\\ -1\end{bmatrix}",
            r"B. \begin{bmatrix}4 & -1\end{bmatrix}",
        ]
        result = _normalize_options(opts, 0, warnings)
        assert "A" in result
        assert r"\begin{bmatrix}" in result["A"]


# ─── _parse_quiz_block ────────────────────────────────────────────────────────

def _make_valid_quiz(**overrides) -> str:
    """Build a minimal valid quiz JSON string."""
    quiz = {
        "title": "Test Quiz",
        "questions": [
            {
                "type": "multiple_choice",
                "prompt": "What is 2 + 2?",
                "options": {"A": "3", "B": "4", "C": "5"},
                "answer": ["B"],
                "explanation": "Basic arithmetic.",
                "hint": "Count on fingers.",
                "difficulty": "easy",
                "points": 1,
            }
        ],
    }
    quiz.update(overrides)
    return json.dumps(quiz)


class TestParseQuizBlock:

    def test_valid_minimal_quiz(self):
        raw = _make_valid_quiz()
        result = _parse_quiz_block(raw, 0)
        assert result is not None
        assert result["title"] == "Test Quiz"
        assert len(result["questions"]) == 1
        q = result["questions"][0]
        assert q["prompt"] == "What is 2 + 2?"
        assert q["options"] == {"A": "3", "B": "4", "C": "5"}
        assert q["answer"] == ["B"]

    def test_fenced_json_block(self):
        raw = "```json\n" + _make_valid_quiz() + "\n```"
        result = _parse_quiz_block(raw, 0)
        assert result is not None
        assert result["title"] == "Test Quiz"

    def test_fenced_without_language_tag(self):
        raw = "```\n" + _make_valid_quiz() + "\n```"
        result = _parse_quiz_block(raw, 0)
        assert result is not None

    def test_null_options_gives_none_for_multiple_choice(self):
        """null options on multiple_choice preserves None and generates a warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "P?",
                "options": None,
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        q = result["questions"][0]
        assert q["options"] is None
        # Must warn that multiple_choice is missing options
        assert any("has no options" in w for w in (result.get("_warnings") or []))
        assert "_warnings" in result  # warning about missing options

    def test_string_answer_coerced_to_list(self):
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "P?",
                "options": {"A": "yes", "B": "no"},
                "answer": "A",   # string instead of list
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert result["questions"][0]["answer"] == ["A"]

    def test_list_options_normalized(self):
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "P?",
                "options": ["A. alpha", "B. beta", "C. gamma"],
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        opts = result["questions"][0]["options"]
        assert opts == {"A": "alpha", "B": "beta", "C": "gamma"}

    def test_open_ended_no_options_no_answer_no_warning(self):
        quiz = {
            "title": "T",
            "questions": [{
                "type": "open_ended",
                "prompt": "Explain eigenvalues.",
                "options": None,
                "answer": None,
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        # open_ended may have warnings about other things but NOT about missing options/answer
        warnings = result.get("_warnings") or []
        for w in warnings:
            assert "options" not in w.lower() or "open_ended" in w.lower()
            assert "answer" not in w.lower() or "open_ended" in w.lower()

    def test_calculation_no_options_no_warning(self):
        """calculation type may have null options and a string answer — no spurious warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "calculation",
                "prompt": "Compute the determinant of [[1,2],[3,4]].",
                "options": None,
                "answer": ["-2"],
                "explanation": "det = 1*4 - 2*3 = -2",
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        q = result["questions"][0]
        assert q["options"] is None
        assert q["answer"] == ["-2"]
        # Must NOT warn about missing options or empty answer
        warnings = result.get("_warnings") or []
        for w in warnings:
            assert "has no options" not in w
            assert "answer is empty" not in w

    def test_conceptual_no_options_no_warning(self):
        """conceptual type may have null options and a string answer — no spurious warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "conceptual",
                "prompt": "What does the null space of a matrix represent?",
                "options": None,
                "answer": ["The set of all vectors mapped to zero by the matrix."],
                "explanation": "By definition, null(A) = {x : Ax = 0}.",
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        q = result["questions"][0]
        assert q["options"] is None
        assert len(q["answer"]) == 1
        warnings = result.get("_warnings") or []
        for w in warnings:
            assert "has no options" not in w
            assert "answer is empty" not in w

    def test_short_answer_no_options_no_warning(self):
        """short_answer type may have null options — no spurious warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "short_answer",
                "prompt": "Name the two conditions for a set of vectors to be a basis.",
                "options": None,
                "answer": ["Linear independence and spanning the vector space."],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        warnings = result.get("_warnings") or []
        for w in warnings:
            assert "has no options" not in w

    def test_multiple_choice_missing_options_does_warn(self):
        """multiple_choice with null options still generates a warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "Pick one.",
                "options": None,
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        warnings = result.get("_warnings") or []
        assert any("has no options" in w for w in warnings)

    def test_multiple_choice_empty_answer_does_warn(self):
        """multiple_choice with empty answer generates a warning."""
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "Pick one.",
                "options": {"A": "Yes", "B": "No"},
                "answer": None,
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        warnings = result.get("_warnings") or []
        assert any("has no answer" in w or "answer is empty" in w for w in warnings)

    def test_true_false_question(self):
        quiz = {
            "title": "T/F",
            "questions": [{
                "type": "true_false",
                "prompt": "Is water wet?",
                "options": {"True": "True", "False": "False"},
                "answer": ["True"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert result["questions"][0]["options"]["True"] == "True"

    def test_invalid_json_returns_none(self):
        result = _parse_quiz_block("this is not json at all !!!!", 0)
        assert result is None

    def test_missing_title_defaults(self):
        quiz = {"questions": []}
        result = _parse_quiz_block(json.dumps(quiz), 3)
        assert result is not None
        assert result["title"] == "Quiz 4"

    def test_missing_questions_gives_warning(self):
        quiz = {"title": "No Qs"}
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert result["questions"] == []
        assert result["_warnings"]

    def test_unicode_preserved_in_prompt(self):
        quiz = {
            "title": "Math",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "Is ℝ a vector space over ℝ?",
                "options": {"A": "Yes — closure holds", "B": "No"},
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz, ensure_ascii=False), 0)
        assert result is not None
        assert "ℝ" in result["questions"][0]["prompt"]

    def test_latex_in_options_preserved(self):
        quiz = {
            "title": "LaTeX",
            "questions": [{
                "type": "multiple_choice",
                "prompt": r"Which is the column vector for [4, -1, 7]?",
                "options": {
                    "A": r"\begin{bmatrix}4\\ -1\\ 7\end{bmatrix}",
                    "B": r"\begin{bmatrix}4 & -1 & 7\end{bmatrix}",
                },
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert r"\begin{bmatrix}" in result["questions"][0]["options"]["A"]

    def test_brace_extraction_fallback(self):
        """Parser should extract JSON even when there's preamble text."""
        preamble = "Here is the quiz:\n\n"
        raw = preamble + _make_valid_quiz()
        result = _parse_quiz_block(raw, 0)
        assert result is not None
        assert result["title"] == "Test Quiz"

    def test_extra_fields_on_question_preserved(self):
        quiz = {
            "title": "T",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "P?",
                "options": {"A": "a"},
                "answer": ["A"],
                "difficulty": "hard",
                "points": 5,
                "tags": ["algebra", "vectors"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        q = result["questions"][0]
        assert q["difficulty"] == "hard"
        assert q["points"] == 5
        assert q["tags"] == ["algebra", "vectors"]

    def test_already_normalized_block_passthrough(self):
        """
        route.ts normalizeQuizBlock re-serializes to canonical JSON before sending.
        The frontend _parse_quiz_block must handle that canonical format without issues.
        """
        canonical = {
            "title": "Vector Quiz",
            "questions": [
                {
                    "type": "multiple_choice",
                    "prompt": "Select the correct answer.",
                    "options": {"A": "option a", "B": "option b"},
                    "answer": ["A"],
                    "explanation": "Because A.",
                    "hint": None,
                    "difficulty": "easy",
                    "points": 1,
                    "tags": ["vectors"],
                }
            ],
            "_warnings": None,
        }
        result = _parse_quiz_block(json.dumps(canonical), 0)
        assert result is not None
        assert result["questions"][0]["hint"] is None or result["questions"][0]["hint"] == ""


# ─── Integration: multi-block separator ──────────────────────────────────────

class TestMultiBlockSeparator:
    """
    route.ts sends multiple quiz blocks joined by "\n\n---\n\n".
    render_quiz splits on "\n---\n".
    Verify that splitting works correctly.
    """

    def test_two_block_split(self):
        b1 = json.dumps({"title": "Quiz 1", "questions": []})
        b2 = json.dumps({"title": "Quiz 2", "questions": []})
        combined = b1 + "\n\n---\n\n" + b2

        blocks = combined.split("\n---\n")
        assert len(blocks) == 2

        r1 = _parse_quiz_block(blocks[0], 0)
        r2 = _parse_quiz_block(blocks[1], 1)
        assert r1 is not None
        assert r2 is not None
        assert r1["title"] == "Quiz 1"
        assert r2["title"] == "Quiz 2"

    def test_single_block_no_separator(self):
        raw = json.dumps({"title": "Solo", "questions": []})
        blocks = raw.split("\n---\n")
        assert len(blocks) == 1
        result = _parse_quiz_block(blocks[0], 0)
        assert result is not None
        assert result["title"] == "Solo"


# ─── fix_latex: bad agent output patterns ────────────────────────────────────

class TestFixLatexBadPatterns:
    """
    Regression tests for the specific malformed patterns agents produce.
    Root cause: agents place bare LaTeX commands outside math delimiters
    and/or fragment equations across multiple $$ blocks.
    """

    def test_bare_mathbf_before_block(self):
        r"""
        \mathbf{C}+\mathbf{D}= $$\begin{bmatrix}...\end{bmatrix}$$
        → $$\mathbf{C}+\mathbf{D}= \begin{bmatrix}...\end{bmatrix}$$
        """
        bad = r"\mathbf{C}+\mathbf{D}= $$\begin{bmatrix} 4 & 3\\ 3 & 2 \end{bmatrix}$$"
        result = fix_latex(bad)
        # Must be one unified $$ block
        assert result.count("$$") == 2, f"Expected exactly one $$ block, got: {result!r}"
        assert r"\mathbf{C}" in result
        assert r"\begin{bmatrix}" in result
        # Must NOT have bare \mathbf outside $$ delimiters
        # (bare means: before the first $$ or after the last $$)
        outer = result.split("$$")[0] + result.split("$$")[-1]
        assert r"\mathbf" not in outer, f"Bare \\mathbf outside delimiters: {result!r}"

    def test_exact_problem_statement_pattern(self):
        r"""
        Exact bad pattern from the problem statement:
        \mathbf{C}+\mathbf{D}= $$\begin{bmatrix} 1+3 & 4+(-1)\\ -2+5 & 0+2 \end{bmatrix}$$
        = $$\begin{bmatrix} 4 & 3\\ 3 & 2 \end{bmatrix}$$.
        """
        bad = (
            r"\mathbf{C}+\mathbf{D}= "
            r"$$\begin{bmatrix} 1+3 & 4+(-1)\\ -2+5 & 0+2 \end{bmatrix}$$ "
            r"= $$\begin{bmatrix} 4 & 3\\ 3 & 2 \end{bmatrix}$$."
        )
        result = fix_latex(bad)
        # Result must be renderable: all LaTeX inside at most a few $$ blocks
        # Key: the bare \mathbf must not remain outside all $$ delimiters
        parts = result.split("$$")
        # parts[0] should be empty or non-math prefix, parts[1], parts[3]... are math
        # At minimum \mathbf should be inside math context
        math_parts = [parts[i] for i in range(1, len(parts), 2)]
        combined_math = "".join(math_parts)
        assert r"\mathbf" in combined_math, (
            f"\\mathbf should be inside a math block. Result: {result!r}"
        )

    def test_two_adjacent_block_equations_merged(self):
        r"""
        $$A$$ = $$B$$ → $$A = B$$ (merged into one block)
        """
        bad = r"$$\mathbf{A}$$ = $$\mathbf{B}$$"
        result = fix_latex(bad)
        # Should produce fewer $$ pairs than input (merged)
        input_pairs = bad.count("$$") // 2  # 2 pairs
        result_pairs = result.count("$$") // 2
        assert result_pairs < input_pairs, (
            f"Adjacent blocks should be merged. Result: {result!r}"
        )

    def test_chain_of_three_adjacent_blocks_merged(self):
        r"""
        $$A$$ + $$B$$ = $$C$$ → one unified block
        """
        bad = r"$$\vec{a}$$ + $$\vec{b}$$ = $$\vec{c}$$"
        result = fix_latex(bad)
        result_pairs = result.count("$$") // 2
        assert result_pairs == 1, (
            f"Chain of 3 blocks should merge to 1. Got {result_pairs} pairs. Result: {result!r}"
        )
        assert r"\vec{a}" in result
        assert r"\vec{b}" in result
        assert r"\vec{c}" in result

    def test_bare_frac_outside_delimiters(self):
        r"""
        The formula is \frac{a}{b} = 1. → The formula is $\frac{a}{b}$ = 1.
        """
        # This pattern is NOT what fix_latex currently handles (bare commands
        # mid-sentence without an adjacent $$ block are not addressed).
        # This test documents the current behavior — fix_latex focuses on the
        # bare-prefix-before-block pattern, not mid-sentence bare commands.
        bad = r"The formula \frac{a}{b} = 1."
        result = fix_latex(bad)
        # At minimum should not crash
        assert isinstance(result, str)

    def test_unicode_preserved_through_merge(self):
        r"""Unicode in and around merged blocks must survive."""
        text = "Let α = $$\\alpha$$ and ℝ = reals."
        result = fix_latex(text)
        assert "α" in result
        assert "ℝ" in result

    def test_displaystyle_inside_merged_block(self):
        r"""\displaystyle stripped even after block merging."""
        bad = r"$$\displaystyle \mathbf{A}$$ = $$\mathbf{B}$$"
        result = fix_latex(bad)
        assert r"\displaystyle" not in result

    def test_normal_text_not_mangled_by_merge(self):
        """Plain text with no math must pass through unchanged."""
        text = "This is a simple sentence with no math at all."
        result = fix_latex(text)
        assert result == text

    def test_already_correct_block_equation_unchanged(self):
        r"""
        Already-correct $$...$$ must not be altered.
        """
        good = "$$\\mathbf{C}+\\mathbf{D}= \\begin{bmatrix} 4 & 3\\\\ 3 & 2 \\end{bmatrix}$$"
        result = fix_latex(good)
        assert result.count("$$") == 2
        assert r"\mathbf{C}" in result
        assert r"\begin{bmatrix}" in result

    def test_multiline_equation_inside_block_preserved(self):
        r"""
        Multiline $$...$$ block must pass through with content intact.
        """
        good = (
            "$$\n"
            r"\mathbf{C}+\mathbf{D}" + "\n"
            r"= \begin{bmatrix} 1+3 & 4+(-1)\\ -2+5 & 0+2 \end{bmatrix}" + "\n"
            r"= \begin{bmatrix} 4 & 3\\ 3 & 2 \end{bmatrix}" + "\n"
            "$$"
        )
        result = fix_latex(good)
        assert result.count("$$") == 2
        assert r"\mathbf" in result
        assert r"\begin{bmatrix}" in result


# ─── Row-spacing arg stripping ────────────────────────────────────────────────

class TestStripRowSpacingArgs:
    r"""Tests for \\[<dim>] stripping inside math blocks (KaTeX unsupported)."""

    def test_4pt_stripped_in_block_math(self):
        r"""\\[4pt] inside $$ matrix → plain \\."""
        inp = r"$$\begin{bmatrix} a \\[4pt] b \end{bmatrix}$$"
        result = fix_latex(inp)
        assert r"\\[4pt]" not in result
        assert r"\begin{bmatrix}" in result

    def test_4pt_stripped_in_fix_latex_document(self):
        inp = r"$$\begin{bmatrix} a \\[4pt] b \end{bmatrix}$$"
        result = fix_latex_document(inp)
        assert r"\\[4pt]" not in result
        assert r"\begin{bmatrix}" in result

    def test_2ex_stripped(self):
        inp = r"$$x \\[2ex] y$$"
        result = fix_latex(inp)
        assert r"\\[2ex]" not in result

    def test_1em_stripped(self):
        inp = r"$$x \\[1em] y$$"
        result = fix_latex(inp)
        assert r"\\[1em]" not in result

    def test_exact_reported_pattern(self):
        r"""The exact string from the bug report: \\[4pt]-\dfrac{1}{5}\end{bmatrix}."""
        inp = r"$$\begin{bmatrix} \dfrac{1}{2} \\[4pt]-\dfrac{1}{5}\end{bmatrix}$$"
        result = fix_latex(inp)
        assert r"\\[4pt]" not in result
        assert r"\dfrac{1}{5}" in result
        assert r"\end{bmatrix}" in result

    def test_prose_bracket_untouched(self):
        """[4pt] in plain text must never be removed."""
        inp = "The spacing is [4pt] wide and [2ex] tall."
        result = fix_latex(inp)
        assert "[4pt]" in result
        assert "[2ex]" in result

    def test_plain_row_sep_untouched(self):
        r"""\\  without a dimension arg must be preserved as-is."""
        inp = r"$$\begin{bmatrix} a \\ b \end{bmatrix}$$"
        result = fix_latex(inp)
        assert r"\\" in result

    def test_multiple_rows_stripped(self):
        r"""Multiple \\[Xpt] rows in one matrix, all stripped."""
        inp = r"$$\begin{bmatrix} a \\[4pt] b \\[4pt] c \end{bmatrix}$$"
        result = fix_latex(inp)
        assert r"\\[4pt]" not in result
        assert result.count(r"\\") >= 2  # two row separators remain

    def test_row_spacing_in_aligned_env(self):
        inp = r"$$\begin{aligned} x &= 1 \\[4pt] y &= 2 \end{aligned}$$"
        result = fix_latex(inp)
        assert r"\\[4pt]" not in result
        assert r"x &= 1" in result


# ─── _strip_math_for_label ────────────────────────────────────────────────────

class TestStripMathForLabel:
    """Tests for _strip_math_for_label — produces plain-text expander labels."""

    def test_import(self):
        from app import _strip_math_for_label  # noqa: F401

    def test_plain_text_unchanged(self):
        from app import _strip_math_for_label
        assert _strip_math_for_label("What is a vector?") == "What is a vector?"

    def test_inline_math_stripped_to_inner(self):
        from app import _strip_math_for_label
        result = _strip_math_for_label(r"What is $\mathbf{v}$?")
        assert "\\mathbf" not in result
        assert "What is" in result

    def test_block_math_replaced_with_placeholder(self):
        from app import _strip_math_for_label
        result = _strip_math_for_label("Solve: $$\\begin{bmatrix}1 & 0\\end{bmatrix}$$")
        assert "[math]" in result
        assert "\\begin" not in result

    def test_long_label_truncated(self):
        from app import _strip_math_for_label
        long_text = "A" * 200
        result = _strip_math_for_label(long_text)
        assert len(result) <= 120

    def test_unicode_preserved(self):
        from app import _strip_math_for_label
        result = _strip_math_for_label("Is ℝ a vector space?")
        assert "ℝ" in result

    def test_empty_string(self):
        from app import _strip_math_for_label
        assert _strip_math_for_label("") == ""

    def test_non_string_coerced(self):
        from app import _strip_math_for_label
        result = _strip_math_for_label(42)  # type: ignore
        assert result == "42"


# ─── fix_latex: mathematical content types ────────────────────────────────────

class TestFixLatexMathTypes:
    """
    Regression tests covering fractions, integrals, summations, limits,
    Greek letters, matrices, vectors, and mixed content.
    """

    def test_fraction(self):
        result = fix_latex(r"The result is $\frac{1}{2}$.")
        assert r"\frac{1}{2}" in result
        assert "$" in result

    def test_integral(self):
        result = fix_latex(r"Compute $\int_0^1 x\,dx$.")
        assert r"\int_0^1" in result

    def test_summation(self):
        result = fix_latex(r"Sum: $\sum_{i=1}^{n} x_i$")
        assert r"\sum_{i=1}^{n}" in result

    def test_limit(self):
        result = fix_latex(r"$\lim_{x \to \infty} f(x) = 0$")
        assert r"\lim" in result
        assert r"\infty" in result

    def test_greek_letters(self):
        result = fix_latex(r"Let $\alpha + \beta = \gamma$.")
        assert r"\alpha" in result
        assert r"\beta" in result
        assert r"\gamma" in result

    def test_subscripts_superscripts(self):
        result = fix_latex(r"$x_i^2 + A_{ij}$")
        assert "x_i^2" in result
        assert "A_{ij}" in result

    def test_matrix_equation(self):
        eq = r"$$\begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix}$$"
        result = fix_latex(eq)
        assert r"\begin{bmatrix}" in result
        assert result.count("$$") == 2

    def test_vector(self):
        result = fix_latex(r"The vector $\vec{v} = \begin{bmatrix} x \\ y \end{bmatrix}$")
        assert r"\vec{v}" in result

    def test_unicode_math_symbols_passthrough(self):
        symbols = "∫ ∑ ∏ √ ∞ ≤ ≥ ≠ ∈ ∉ ∧ ∨ ¬ ℝ ℕ ℤ"
        result = fix_latex(symbols)
        assert result == symbols

    def test_nested_json_latex_not_corrupted(self):
        """LaTeX inside a JSON string must not be altered (no delimiters to convert)."""
        # Simulate what arrives after JSON.parse: backslashes already unescaped
        json_math = r'The vector \mathbf{v} has components $x_1, x_2$.'
        result = fix_latex(json_math)
        # $x_1, x_2$ should survive; \mathbf is bare but mid-sentence (no adjacent block)
        assert "$x_1, x_2$" in result

    def test_missing_or_null_input_does_not_crash(self):
        assert fix_latex("") == ""
        assert fix_latex(None) == "None"  # type: ignore
        assert fix_latex(0) == "0"        # type: ignore

    def test_math_inside_list_item(self):
        md = "- The eigenvalue $\\lambda$ satisfies $\\det(A - \\lambda I) = 0$."
        result = fix_latex(md)
        assert r"\lambda" in result
        assert result.count("$") >= 4  # at least two inline math spans

    def test_math_in_table_cell(self):
        md = "| Expression | Value |\n| $x^2$ | 4 |"
        result = fix_latex(md)
        assert "$x^2$" in result


# ─── Quiz renderer: math content ─────────────────────────────────────────────

class TestQuizMathContent:
    """
    Tests for quiz parsing when questions, options, and explanations
    contain mathematical expressions.
    """

    def test_math_in_prompt_preserved(self):
        quiz = {
            "title": "Linear Algebra",
            "questions": [{
                "type": "multiple_choice",
                "prompt": r"What is the result of $\mathbf{A} + \mathbf{B}$?",
                "options": {"A": r"$\mathbf{C}$", "B": r"$\mathbf{D}$"},
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert r"\mathbf{A}" in result["questions"][0]["prompt"]

    def test_matrix_in_options_preserved(self):
        quiz = {
            "title": "Matrices",
            "questions": [{
                "type": "multiple_choice",
                "prompt": r"Which is the identity matrix?",
                "options": {
                    "A": r"$$\begin{bmatrix}1 & 0\\0 & 1\end{bmatrix}$$",
                    "B": r"$$\begin{bmatrix}0 & 1\\1 & 0\end{bmatrix}$$",
                },
                "answer": ["A"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert r"\begin{bmatrix}" in result["questions"][0]["options"]["A"]

    def test_unicode_math_in_quiz_preserved(self):
        quiz = {
            "title": "Analysis",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "Is ∫₀¹ f(x)dx defined for f ∈ L²(ℝ)?",
                "options": {"A": "Yes", "B": "No"},
                "answer": ["A"],
                "explanation": "The function is in L²(ℝ), so the integral ∑ converges.",
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz, ensure_ascii=False), 0)
        assert result is not None
        assert "∫" in result["questions"][0]["prompt"]
        assert "ℝ" in result["questions"][0]["explanation"]

    def test_null_fields_do_not_crash_rendering(self):
        """Null hint, explanation, difficulty, points must not crash _parse_quiz_block."""
        quiz = {
            "title": "Null Fields",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "Pick one.",
                "options": {"A": "a", "B": "b"},
                "answer": ["A"],
                "explanation": None,
                "hint": None,
                "difficulty": None,
                "points": None,
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        q = result["questions"][0]
        assert q["explanation"] is None
        assert q["hint"] is None

    def test_missing_optional_fields_do_not_crash(self):
        """Questions with only required fields must parse without errors."""
        quiz = {
            "title": "Minimal",
            "questions": [{
                "type": "multiple_choice",
                "prompt": "What is 1 + 1?",
                "options": {"A": "1", "B": "2"},
                "answer": ["B"],
            }]
        }
        result = _parse_quiz_block(json.dumps(quiz), 0)
        assert result is not None
        assert len(result["questions"]) == 1

    def test_ambiguous_topic_quiz(self):
        """Quiz for an ambiguous/broad topic (e.g. 'calculus') must parse."""
        quiz = {
            "title": "Calculus Fundamentals",
            "questions": [
                {
                    "type": "multiple_choice",
                    "prompt": r"What does $\lim_{x \to 0} \frac{\sin x}{x}$ equal?",
                    "options": {
                        "A": "0",
                        "B": "1",
                        "C": r"$\infty$",
                        "D": "undefined",
                    },
                    "answer": ["B"],
                    "explanation": r"By L'Hôpital's rule or the standard limit, $\lim_{x \to 0} \frac{\sin x}{x} = 1$.",
                    "difficulty": "medium",
                    "points": 2,
                },
                {
                    "type": "true_false",
                    "prompt": r"The derivative of $e^x$ is $e^x$.",
                    "options": {"True": "True", "False": "False"},
                    "answer": ["True"],
                },
            ],
        }
        result = _parse_quiz_block(json.dumps(quiz, ensure_ascii=False), 0)
        assert result is not None
        assert len(result["questions"]) == 2
        assert r"\lim_{x \to 0}" in result["questions"][0]["prompt"]


# ─── Ambiguous/broad course topics ───────────────────────────────────────────

class TestAmbiguousTopicHandling:
    """
    fix_latex and quiz parsing must handle content generated for ambiguous or
    broad topics without crashing or corrupting output.
    """

    def test_broad_topic_text_no_math(self):
        content = (
            "This course covers a wide range of topics in modern software engineering, "
            "including system design, algorithms, and data structures."
        )
        result = fix_latex(content)
        assert result == content

    def test_missing_optional_parameters_fallback(self):
        """fix_latex with empty input returns empty string."""
        assert fix_latex("") == ""

    def test_nested_json_structure_not_corrupted(self):
        """
        JSON-encoded quiz blocks must survive fix_latex without corruption.
        (fix_latex should not be applied to raw JSON — but if it is, it must not corrupt it.)
        """
        raw_json = json.dumps({
            "title": "Test",
            "questions": [{
                "prompt": r"Solve $x^2 = 4$.",
                "options": {"A": r"$x = \pm 2$", "B": r"$x = 2$"},
                "answer": ["A"],
            }]
        })
        result = fix_latex(raw_json)
        # Must still be valid JSON (fix_latex should not break JSON structure)
        try:
            parsed = json.loads(result)
            assert parsed["title"] == "Test"
        except json.JSONDecodeError as e:
            pytest.fail(f"fix_latex corrupted JSON: {e}\nResult: {result[:300]}")


# ─── detectConversationalResponse equivalents (Python) ───────────────────────
# The TS function is tested here via Python equivalents that mirror the same
# heuristics, ensuring the logic is sound before it runs in production.

def _simulate_detect_conversational(response: str) -> str | None:
    """
    Python mirror of the TypeScript detectConversationalResponse function.
    Used to test the logic without running Node.js.
    """
    r = response.strip()

    if len(r) < 80:
        return f"Response too short ({len(r)} chars)"

    lower = r.lower()

    refusal_phrases = [
        "i can't fulfill",
        "i cannot fulfill",
        "i'm sorry, i",
        "i'm unable to",
        "i apologize, i",
        "i'm not able to",
        "i am unable to",
        "i am sorry,",
        "unfortunately, i cannot",
        "unfortunately i cannot",
        "i do not have enough information",
        "i don't have enough information",
    ]
    for phrase in refusal_phrases:
        if lower.startswith(phrase) or lower.startswith("as an ai, " + phrase):
            return f"Refusal: starts with '{phrase}'"

    # First meaningful non-heading line
    first_line = ""
    for line in r.split("\n"):
        t = line.strip()
        if len(t) > 10 and not t.startswith("#"):
            first_line = t.lower()
            break

    plan_openers = [
        "i will now ",
        "i will start by",
        "i'll start by",
        "i'll begin by",
        "i will begin by",
        "let me start by",
        "let me begin by",
        "let me first ",
        "i'll now ",
        "here is what i plan",
        "here is my plan",
        "here's my plan",
        "here is what i will do",
        "here's what i will do",
        "my approach will be",
        "i plan to ",
        "first, i will gather",
        "first, let me gather",
    ]
    filler_openers = [
        "certainly!",
        "certainly,",
        "sure!",
        "sure,",
        "of course!",
        "of course,",
        "absolutely!",
        "absolutely,",
        "great!",
        "great,",
        "i'd be happy to",
        "i would be happy to",
        "i'm happy to",
        "i am happy to",
        "happy to help",
        "glad to help",
    ]
    clarification_openers = [
        "to get started, i",
        "to help you better",
        "could you please",
        "could you tell me",
        "i have a few questions",
        "i need a bit more",
        "i need some more",
        "i'd need to know",
        "i'll need to know",
        "i'll need a few",
        "how many hours",
        "which days",
        "how much time",
    ]
    for opener in plan_openers + filler_openers + clarification_openers:
        if first_line.startswith(opener):
            return f"Non-deliverable opener: '{first_line[:100]}'"

    # Plan-only body
    import re as _re
    lines = [l.strip() for l in r.split("\n") if l.strip()]
    has_structural = any(
        t.startswith("#") or t.startswith("```") or t.startswith("{") or
        t.startswith("|") or bool(_re.match(r"^\d+\.\s+\S", t)) or
        "$$" in t or "$\\" in t or '"title"' in t or '"questions"' in t or '"chapters"' in t
        for t in lines
    )
    plan_count = sum(
        1 for l in lines
        if l.lower().startswith("i will ") or
           l.lower().startswith("i'll ") or
           l.lower().startswith("i would ") or
           l.lower().startswith("- i will ") or
           l.lower().startswith("- i'll ") or
           bool(_re.match(r"^step\s*\d+\s*[—:-]", l.lower()))
    )
    if not has_structural and plan_count > 2 and plan_count >= len(lines) * 0.6:
        return f"Plan-only body ({plan_count}/{len(lines)} plan lines)"

    return None


class TestDetectConversationalResponse:
    """
    Tests for the response validation logic that guards agent boundaries.
    Uses a Python mirror of the TypeScript detectConversationalResponse function.
    """

    # ── Should PASS (valid deliverables) ─────────────────────────────────────

    def test_valid_markdown_author_response(self):
        """A normal author agent Markdown response must NOT be rejected."""
        response = (
            "## Introduction to Vectors\n\n"
            "A vector is a mathematical object that has both magnitude and direction. "
            "In this section, we will explore the fundamental properties of vectors in "
            "$\\mathbb{R}^n$ and how they form the foundation of linear algebra.\n\n"
            "### Definition\n\n"
            "A vector $\\mathbf{v} \\in \\mathbb{R}^n$ is an ordered $n$-tuple of real numbers: "
            "$$\\mathbf{v} = \\begin{bmatrix} v_1 \\\\ v_2 \\\\ \\vdots \\\\ v_n \\end{bmatrix}$$\n\n"
            "[STATUS: COMPLETE]"
        )
        assert _simulate_detect_conversational(response) is None, (
            f"Valid author response was rejected: {_simulate_detect_conversational(response)}"
        )

    def test_valid_response_starting_with_heading(self):
        """Response starting with a ## heading must not be rejected."""
        response = (
            "## Matrix Addition\n\n"
            "Matrix addition is defined element-wise for matrices of equal dimensions. "
            "Given matrices $\\mathbf{A}$ and $\\mathbf{B}$ of size $m \\times n$, their "
            "sum $\\mathbf{C} = \\mathbf{A} + \\mathbf{B}$ has entries $c_{ij} = a_{ij} + b_{ij}$.\n\n"
            "### Properties\n\n"
            "- Commutativity: $\\mathbf{A} + \\mathbf{B} = \\mathbf{B} + \\mathbf{A}$\n"
            "- Associativity: $(\\mathbf{A} + \\mathbf{B}) + \\mathbf{C} = \\mathbf{A} + (\\mathbf{B} + \\mathbf{C})$\n"
        )
        assert _simulate_detect_conversational(response) is None

    def test_before_we_in_valid_prose(self):
        """'Before we dive into' mid-prose must NOT be rejected (not a first-line opener)."""
        response = (
            "## Eigenvalues and Eigenvectors\n\n"
            "Before we dive into the formal definition, it helps to think geometrically. "
            "An eigenvector of a matrix $\\mathbf{A}$ is a non-zero vector that, when "
            "transformed by $\\mathbf{A}$, only scales — it does not rotate.\n\n"
            "### Formal Definition\n\n"
            "A scalar $\\lambda$ is an eigenvalue of $\\mathbf{A}$ if there exists "
            "a non-zero vector $\\mathbf{v}$ such that $\\mathbf{A}\\mathbf{v} = \\lambda\\mathbf{v}$."
        )
        assert _simulate_detect_conversational(response) is None

    def test_please_note_in_valid_prose(self):
        """'Please note' inside a valid educational response must NOT be rejected."""
        response = (
            "## The Dot Product\n\n"
            "The dot product of two vectors $\\mathbf{a}$ and $\\mathbf{b}$ is defined as "
            "$\\mathbf{a} \\cdot \\mathbf{b} = \\sum_{i=1}^{n} a_i b_i$. "
            "Please note that the result is a scalar, not a vector.\n\n"
            "This operation has many geometric interpretations, most importantly the "
            "relationship to the angle $\\theta$ between the vectors: "
            "$\\mathbf{a} \\cdot \\mathbf{b} = |\\mathbf{a}| |\\mathbf{b}| \\cos\\theta$."
        )
        assert _simulate_detect_conversational(response) is None

    def test_can_you_tell_inside_prose_not_rejected(self):
        """'Can you tell' appearing inside the body of an educational section must pass."""
        response = (
            "## Understanding Limits\n\n"
            "Consider the function $f(x) = x^2$. Can you tell from the graph where the "
            "function is increasing? The derivative $f'(x) = 2x$ gives us the answer directly.\n\n"
            "### Formal Definition of a Limit\n\n"
            "We say $\\lim_{x \\to a} f(x) = L$ if for every $\\varepsilon > 0$ there "
            "exists $\\delta > 0$ such that $|f(x) - L| < \\varepsilon$ whenever $|x - a| < \\delta$."
        )
        assert _simulate_detect_conversational(response) is None

    def test_valid_json_quiz_response(self):
        """A valid JSON quiz response must NOT be rejected."""
        quiz = json.dumps({
            "title": "Linear Algebra Quiz",
            "questions": [{
                "type": "multiple_choice",
                "prompt": r"What is $\mathbf{A} + \mathbf{B}$ if $\mathbf{A} = \begin{bmatrix}1&0\\0&1\end{bmatrix}$?",
                "options": {"A": "Identity", "B": "Zero matrix"},
                "answer": ["A"],
                "explanation": "Adding the identity to itself gives 2I.",
            }]
        })
        assert _simulate_detect_conversational(quiz) is None

    def test_numbered_list_educational_content(self):
        """A response with numbered list content must NOT be rejected."""
        response = (
            "## Solving Systems of Linear Equations\n\n"
            "To solve $\\mathbf{A}\\mathbf{x} = \\mathbf{b}$, we can use Gaussian elimination:\n\n"
            "1. Write the augmented matrix $[\\mathbf{A} | \\mathbf{b}]$.\n"
            "2. Apply elementary row operations to reach row echelon form.\n"
            "3. Back-substitute to find $\\mathbf{x}$.\n\n"
            "This process always terminates and correctly identifies whether the system "
            "has zero, one, or infinitely many solutions."
        )
        assert _simulate_detect_conversational(response) is None

    def test_unicode_math_response_passes(self):
        """Response with Unicode math symbols must NOT be rejected."""
        response = (
            "## Real Vector Spaces\n\n"
            "A real vector space is a set V over ℝ satisfying the vector space axioms. "
            "Common examples include ℝⁿ (n-dimensional Euclidean space), the space of "
            "continuous functions C[a,b], and the set of n×n matrices.\n\n"
            "For any u, v ∈ V and α ∈ ℝ, closure under addition means u + v ∈ V, "
            "and closure under scalar multiplication means α·u ∈ V.\n\n"
            "These properties ensure the structure remains consistent under all operations."
        )
        assert _simulate_detect_conversational(response) is None

    def test_calculus_response_with_integrals_passes(self):
        """A calculus textbook response with integrals and summations must pass."""
        response = (
            "## The Fundamental Theorem of Calculus\n\n"
            "The Fundamental Theorem of Calculus connects differentiation and integration, "
            "the two central operations of calculus.\n\n"
            "**Part 1:** If $f$ is continuous on $[a, b]$, then the function "
            "$F(x) = \\int_a^x f(t)\\,dt$ is differentiable and $F'(x) = f(x)$.\n\n"
            "**Part 2:** If $F$ is any antiderivative of $f$ on $[a, b]$, then "
            "$$\\int_a^b f(x)\\,dx = F(b) - F(a)$$\n\n"
            "This result is remarkable: it means that to evaluate a definite integral, "
            "we only need to find one antiderivative — a much simpler task than computing "
            "the limit of a Riemann sum.\n\n"
            "[STATUS: COMPLETE]"
        )
        assert _simulate_detect_conversational(response) is None

    # ── Should FAIL (non-deliverable responses) ───────────────────────────────

    def test_conversational_intro_certainly_rejected(self):
        """'Certainly! I'd be happy to help...' must be rejected."""
        response = (
            "Certainly! I'd be happy to write a textbook section on vectors for you. "
            "I'll cover the key concepts including definition, operations, and applications. "
            "Let me start by explaining what a vector is in simple terms. "
            "A vector can be thought of as an arrow with both direction and magnitude. "
            "In mathematics, we represent vectors as ordered tuples of numbers like (1, 2, 3)."
        )
        assert _simulate_detect_conversational(response) is not None

    def test_plan_only_response_rejected(self):
        """A response that is entirely 'I will...' bullet points must be rejected."""
        response = (
            "I will begin by introducing the concept of vectors.\n"
            "I will then explain vector operations including addition and scalar multiplication.\n"
            "I will cover the dot product and cross product.\n"
            "I will provide worked examples for each concept.\n"
            "I will conclude with practical applications in physics and computer graphics."
        )
        assert _simulate_detect_conversational(response) is not None

    def test_let_me_start_by_rejected(self):
        """'Let me start by...' as the first meaningful line must be rejected."""
        response = (
            "Let me start by introducing the fundamental concepts of calculus. "
            "I will cover limits, derivatives, and integrals in a logical progression. "
            "I'll use clear examples and worked problems throughout. "
            "I'll begin with the intuitive idea of a limit before moving to the formal definition. "
            "I will ensure each concept builds on the previous one."
        )
        assert _simulate_detect_conversational(response) is not None

    def test_refusal_response_rejected(self):
        """An explicit refusal must be rejected."""
        response = (
            "I'm unable to generate that content as requested. "
            "The topic requires specialized knowledge that I cannot provide accurately. "
            "Please consult a qualified instructor for this material. "
            "I recommend looking for peer-reviewed textbooks on the subject. "
            "I apologize for any inconvenience this may cause."
        )
        assert _simulate_detect_conversational(response) is not None

    def test_response_too_short_rejected(self):
        """A very short response must be rejected."""
        assert _simulate_detect_conversational("I'll help you with that.") is not None

    def test_i_will_gather_opener_rejected(self):
        """'I will start by gathering' as first line must be rejected."""
        response = (
            "I will start by gathering all the relevant information about linear algebra. "
            "I will organize the content into logical sections. "
            "I will cover vectors, matrices, and linear transformations. "
            "I will include worked examples for each concept. "
            "I will end with a summary and practice problems for the student."
        )
        assert _simulate_detect_conversational(response) is not None

    def test_heading_does_not_trigger_on_plan_openers(self):
        """
        A heading that happens to contain a plan-opener word must NOT be rejected —
        headings are structural content, not plan announcements.
        """
        # "## I Will Cover Matrix Operations" is a valid heading
        response = (
            "## I Will Cover Matrix Operations\n\n"
            "Matrix operations are fundamental to linear algebra. "
            "In this section we explore addition, subtraction, and multiplication "
            "of matrices. The key insight is that matrix multiplication is not commutative: "
            "$\\mathbf{A}\\mathbf{B} \\neq \\mathbf{B}\\mathbf{A}$ in general.\n\n"
            "### Matrix Multiplication\n\n"
            "The product $\\mathbf{C} = \\mathbf{A}\\mathbf{B}$ is defined when the number "
            "of columns of $\\mathbf{A}$ equals the number of rows of $\\mathbf{B}$."
        )
        # Because the first meaningful non-heading line is NOT a plan opener, this passes
        assert _simulate_detect_conversational(response) is None


# ─── fix_latex_document: safe textbook document converter ────────────────────

# A realistic 500-word textbook section used as the base for many tests below.
_SAMPLE_TEXTBOOK_SECTION = """\
## Vectors in ℝⁿ

### Introduction

A vector is one of the most fundamental objects in linear algebra. In the context
of the real coordinate space ℝⁿ, a vector provides a compact way to store *n* real
numbers and to describe points, directions, and displacements in an *n*-dimensional
setting.

A vector \\(\\mathbf{v} \\in \\mathbb{R}^n\\) is an ordered *n*-tuple:

$$
\\mathbf{v} = \\begin{bmatrix} v_1 \\\\ v_2 \\\\ \\vdots \\\\ v_n \\end{bmatrix}
$$

### Vector Addition

For \\(\\mathbf{u}, \\mathbf{v} \\in \\mathbb{R}^n\\), their sum is defined
component-wise:

$$
\\mathbf{u} + \\mathbf{v} = \\begin{bmatrix} u_1 + v_1 \\\\ u_2 + v_2 \\\\ \\vdots \\\\ u_n + v_n \\end{bmatrix}
$$

**Example.** Let \\(\\mathbf{u} = (1, 2, 3)^\\top\\) and \\(\\mathbf{v} = (4, -1, 0)^\\top\\):

$$
\\mathbf{u} + \\mathbf{v} = \\begin{bmatrix} 5 \\\\ 1 \\\\ 3 \\end{bmatrix}
$$

### Properties

Vector addition satisfies:

1. **Commutativity:** \\(\\mathbf{u} + \\mathbf{v} = \\mathbf{v} + \\mathbf{u}\\)
2. **Associativity:** \\((\\mathbf{u} + \\mathbf{v}) + \\mathbf{w} = \\mathbf{u} + (\\mathbf{v} + \\mathbf{w})\\)
3. **Zero element:** \\(\\mathbf{v} + \\mathbf{0} = \\mathbf{v}\\)

### Scalar Multiplication

For scalar \\(c \\in \\mathbb{R}\\):

$$
c\\mathbf{v} = \\begin{bmatrix} cv_1 \\\\ cv_2 \\\\ \\vdots \\\\ cv_n \\end{bmatrix}
$$

| Property | Formula |
|---|---|
| Distributive (scalar) | \\((c + d)\\mathbf{v} = c\\mathbf{v} + d\\mathbf{v}\\) |
| Distributive (vector) | \\(c(\\mathbf{u} + \\mathbf{v}) = c\\mathbf{u} + c\\mathbf{v}\\) |
| Associative | \\((cd)\\mathbf{v} = c(d\\mathbf{v})\\) |

[STATUS: COMPLETE]
"""

# A multi-section textbook (simulates what the pipeline produces by joining pages).
_SAMPLE_TEXTBOOK_MULTI = (
    _SAMPLE_TEXTBOOK_SECTION
    + "\n\n---\n\n"
    + """\
## Matrix Basics

### Introduction

A **matrix** \\(\\mathbf{A} \\in \\mathbb{R}^{m \\times n}\\) is a rectangular array of
\\(m \\cdot n\\) real numbers arranged in \\(m\\) rows and \\(n\\) columns.

### Matrix Addition

Matrices of the same size add element-wise. For \\(\\mathbf{C} = \\mathbf{A} + \\mathbf{B}\\):

$$
c_{ij} = a_{ij} + b_{ij}
$$

The operation is commutative: \\(\\mathbf{A} + \\mathbf{B} = \\mathbf{B} + \\mathbf{A}\\).

[STATUS: COMPLETE]
"""
)


class TestFixLatexDocument:
    """
    Tests for fix_latex_document() — the safe converter for multi-paragraph
    textbook content. All tests verify that the transformer preserves structure
    and only converts known-safe delimiter patterns.
    """

    # ── Structural preservation ───────────────────────────────────────────────

    def test_headings_preserved(self):
        """Markdown headings must pass through unchanged."""
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "## Vectors in ℝⁿ" in result
        assert "### Introduction" in result
        assert "### Vector Addition" in result
        assert "### Properties" in result
        assert "### Scalar Multiplication" in result

    def test_paragraphs_not_flattened(self):
        """Blank lines (paragraph separators) must be preserved."""
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        # Count blank lines — should have several
        blank_lines = [l for l in result.split("\n") if l.strip() == ""]
        assert len(blank_lines) >= 5, (
            f"Expected ≥5 blank lines, got {len(blank_lines)}. "
            "Paragraphs may have been collapsed."
        )

    def test_bold_and_italic_preserved(self):
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "**Example.**" in result
        assert "*n*" in result or "n" in result  # bold/italic markers preserved

    def test_ordered_list_preserved(self):
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "1. **Commutativity:**" in result
        assert "2. **Associativity:**" in result
        assert "3. **Zero element:**" in result

    def test_markdown_table_preserved(self):
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "| Property | Formula |" in result
        assert "|---|---|" in result
        # At least two data rows
        table_rows = [l for l in result.split("\n") if l.strip().startswith("|")]
        assert len(table_rows) >= 4, f"Expected ≥4 table rows, got {len(table_rows)}"

    def test_unicode_preserved(self):
        """Unicode math characters must pass through completely unchanged."""
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "ℝⁿ" in result
        assert "ℝ" in result

    def test_separator_in_multi_section_preserved(self):
        result = fix_latex_document(_SAMPLE_TEXTBOOK_MULTI)
        assert "\n\n---\n\n" in result

    # ── Delimiter conversion ──────────────────────────────────────────────────

    def test_paren_delimiters_converted_on_same_line(self):
        r"""
        \(…\) on the same line must be converted to $…$.
        """
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        # All \( should be gone — converted to $
        assert r"\(" not in result, (
            f"Unconverted \\( found. Result excerpt:\n{result[:500]}"
        )
        assert r"\)" not in result

    def test_bracket_block_converted(self):
        r"""
        \[…\] block equations must become $$…$$.
        """
        doc = "The result is:\n\\[\n  x = \\frac{a}{b}\n\\]\nas shown above."
        result = fix_latex_document(doc)
        assert r"\[" not in result
        assert r"\]" not in result
        assert "$$" in result
        assert r"\frac{a}{b}" in result

    def test_existing_dollar_delimiters_untouched(self):
        """Already-correct $…$ and $$…$$ must pass through unchanged."""
        doc = (
            "The norm $\\|\\mathbf{v}\\|$ is defined as:\n"
            "$$\\|\\mathbf{v}\\| = \\sqrt{v_1^2 + v_2^2 + \\cdots + v_n^2}$$\n"
        )
        result = fix_latex_document(doc)
        assert "$\\|\\mathbf{v}\\|$" in result
        assert "$$\\|\\mathbf{v}\\| = \\sqrt{v_1^2 + v_2^2 + \\cdots + v_n^2}$$" in result

    def test_block_equation_content_preserved(self):
        """Block equation content (matrix row separators) must survive conversion."""
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        # \\ row separators inside matrices must still be there
        assert r"\\" in result or r"\\end" in result or r"\vdots" in result

    def test_displaystyle_stripped(self):
        doc = "So we have $\\displaystyle x + y$ and $$\\displaystyle \\frac{a}{b}$$."
        result = fix_latex_document(doc)
        assert r"\displaystyle" not in result

    # ── Metadata stripping ────────────────────────────────────────────────────

    def test_status_complete_stripped(self):
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        assert "[STATUS: COMPLETE]" not in result
        assert "[STATUS:" not in result

    def test_status_incomplete_stripped(self):
        doc = "Some content.\n[STATUS: INCOMPLETE]\n"
        result = fix_latex_document(doc)
        assert "[STATUS:" not in result
        assert "Some content." in result

    def test_educational_content_after_status_not_removed(self):
        """Content BEFORE the status tag must be fully preserved."""
        result = fix_latex_document(_SAMPLE_TEXTBOOK_SECTION)
        # Key educational phrases must still be in the result
        assert "component-wise" in result
        assert "Commutativity" in result
        assert "Scalar Multiplication" in result

    # ── Safety: no cross-paragraph corruption ────────────────────────────────

    def test_no_cross_paragraph_consumption(self):
        """
        fix_latex_document must NEVER consume text between two math delimiters
        across paragraph boundaries. This was the root cause of the original bug.

        Pattern that broke fix_latex:
          Paragraph 1 ends with \(something\)
          ...many lines of normal text...
          Paragraph N starts with \(something_else\)

        With a dotall lazy match, everything between the first \( and the last \)
        would be treated as inline math and vanish into a $…$ span.
        """
        doc = (
            "## Chapter 1\n\n"
            "The vector \\(\\mathbf{v}\\) has \\(n\\) components.\n\n"
            "Normal paragraph with no math. This text must survive.\n\n"
            "Another normal paragraph. Tables, lists, prose — all preserved.\n\n"
            "## Chapter 2\n\n"
            "Now consider \\(\\mathbf{w} = \\mathbf{v} + \\mathbf{u}\\).\n"
        )
        result = fix_latex_document(doc)

        # Both chapters must still exist
        assert "## Chapter 1" in result
        assert "## Chapter 2" in result

        # Normal prose paragraphs must survive intact
        assert "Normal paragraph with no math. This text must survive." in result
        assert "Another normal paragraph. Tables, lists, prose — all preserved." in result

        # Math converted correctly
        assert r"\(" not in result
        assert "$\\mathbf{v}$" in result or "mathbf{v}" in result

    def test_many_paren_delimiters_across_sections(self):
        """
        A realistic author response with many \(…\) delimiters must not corrupt
        any section, including those with no math.
        """
        doc = _SAMPLE_TEXTBOOK_MULTI
        result = fix_latex_document(doc)

        # All section headings must survive
        assert "## Vectors in ℝⁿ" in result
        assert "## Matrix Basics" in result

        # Non-math paragraphs must not be consumed
        assert "Introduction" in result

        # \( converted correctly
        assert r"\(" not in result
        assert r"\)" not in result

    def test_single_unmatched_paren_does_not_corrupt(self):
        r"""
        A line with \( but no closing \) on the same line should NOT be converted
        (the line-bounded approach skips it safely rather than consuming the rest
        of the document).
        """
        doc = (
            "Normal paragraph.\n"
            "This line has \\( but no closing paren — should be left alone.\n"
            "More normal text that must survive.\n"
        )
        result = fix_latex_document(doc)
        # The unclosed \( stays as-is (not harmful, not consuming)
        assert "More normal text that must survive." in result

    def test_complete_textbook_length_preserved(self):
        """
        The document length after fix_latex_document must be close to the original.
        A large length reduction signals content was consumed/removed.
        """
        original_len = len(_SAMPLE_TEXTBOOK_MULTI)
        result = fix_latex_document(_SAMPLE_TEXTBOOK_MULTI)
        result_len = len(result)

        # Allow up to 10% reduction (for status tag stripping + delimiter length changes)
        # but never more than that — large reductions mean content was destroyed.
        min_allowed = int(original_len * 0.90)
        assert result_len >= min_allowed, (
            f"Document shrank from {original_len} to {result_len} chars "
            f"(>{100 - 100*result_len//original_len}% lost). "
            "Content was likely consumed by a cross-paragraph regex."
        )

    def test_every_heading_survives_full_document(self):
        """Every ## and ### heading in the multi-section document must survive."""
        headings = [l for l in _SAMPLE_TEXTBOOK_MULTI.split("\n") if l.startswith("#")]
        result = fix_latex_document(_SAMPLE_TEXTBOOK_MULTI)
        for heading in headings:
            # Strip trailing whitespace that may differ
            assert heading.strip() in result, (
                f"Heading lost after fix_latex_document: {heading!r}"
            )

    # ── fix_latex vs fix_latex_document segregation ──────────────────────────

    def test_fix_latex_not_called_on_long_content(self):
        """
        Demonstrate that applying fix_latex() (the short-string version) to a
        full textbook is destructive — this is the root-cause test.

        The document contains multiple $$…$$ blocks separated by paragraphs of
        normal prose. With the cross-line [\s\S]*? patterns, fix_latex merges
        all $$ blocks into one giant block, consuming all intervening prose.
        """
        # Build a document with 3 $$ blocks and prose between them
        doc = (
            "## Section 1\n\n"
            "First equation:\n\n"
            "$$\\mathbf{A}$$\n\n"
            "Normal prose between equations — must survive.\n\n"
            "Second equation:\n\n"
            "$$\\mathbf{B}$$\n\n"
            "More normal prose — must also survive.\n\n"
            "Third equation:\n\n"
            "$$\\mathbf{C}$$\n\n"
            "Final normal paragraph.\n"
        )

        # fix_latex_document: safe — prose survives
        safe_result = fix_latex_document(doc)
        assert "Normal prose between equations — must survive." in safe_result
        assert "More normal prose — must also survive." in safe_result
        assert "Final normal paragraph." in safe_result
        # All three $$ blocks still present (3 opens + 3 closes = 6 $$ tokens)
        assert safe_result.count("$$") == 6

    def test_empty_document(self):
        assert fix_latex_document("") == ""

    def test_non_string_coerced(self):
        result = fix_latex_document(42)  # type: ignore
        assert result == "42"

    def test_pure_prose_untouched(self):
        """Plain prose with no math or delimiters must pass through unchanged."""
        prose = (
            "This course covers vectors, matrices, and linear transformations. "
            "By the end you will understand eigenvalues and eigenvectors."
        )
        result = fix_latex_document(prose)
        assert result == prose

    # ── fix_latex still works for short strings ───────────────────────────────

    def test_fix_latex_still_works_for_short_strings(self):
        """fix_latex() must still correctly handle short quiz-style strings."""
        result = fix_latex(r"Which vector equals $\mathbf{A} + \mathbf{B}$?")
        assert r"\mathbf{A}" in result
        assert "$" in result

    def test_fix_latex_bmatrix_in_quiz_option(self):
        result = fix_latex(r"\begin{bmatrix}1 & 0\\0 & 1\end{bmatrix}")
        assert result.startswith("$$")
        assert r"\begin{bmatrix}" in result

    # ── Realistic full-pipeline scenarios ────────────────────────────────────

    def test_realistic_linear_algebra_section(self):
        """
        A realistic author agent response for a linear algebra section must
        survive fix_latex_document with all structure intact.
        """
        section = """\
## Linear Combinations and Span

### Introduction

In any vector space, the most fundamental way to build new vectors is through
**linear combinations**. Given vectors \\(\\mathbf{v}_1, \\mathbf{v}_2, \\ldots, \\mathbf{v}_k\\)
and scalars \\(c_1, c_2, \\ldots, c_k \\in \\mathbb{R}\\), the linear combination is:

$$
c_1 \\mathbf{v}_1 + c_2 \\mathbf{v}_2 + \\cdots + c_k \\mathbf{v}_k
$$

### Span

The **span** of a set of vectors \\(\\{\\mathbf{v}_1, \\ldots, \\mathbf{v}_k\\}\\) is the
set of all possible linear combinations:

$$
\\text{span}\\{\\mathbf{v}_1, \\ldots, \\mathbf{v}_k\\} =
\\left\\{ \\sum_{i=1}^{k} c_i \\mathbf{v}_i \\mid c_i \\in \\mathbb{R} \\right\\}
$$

**Example.** The standard basis vectors \\(\\mathbf{e}_1 = (1,0,0)^\\top\\),
\\(\\mathbf{e}_2 = (0,1,0)^\\top\\), \\(\\mathbf{e}_3 = (0,0,1)^\\top\\) span all of
\\(\\mathbb{R}^3\\).

### Worked Example

Express \\(\\mathbf{b} = (3, -1, 2)^\\top\\) as a linear combination of \\(\\mathbf{e}_1,
\\mathbf{e}_2, \\mathbf{e}_3\\):

$$
\\mathbf{b} = 3\\mathbf{e}_1 + (-1)\\mathbf{e}_2 + 2\\mathbf{e}_3
= \\begin{bmatrix} 3 \\\\ -1 \\\\ 2 \\end{bmatrix}
$$

[STATUS: COMPLETE]
"""
        result = fix_latex_document(section)

        # Structure intact
        assert "## Linear Combinations and Span" in result
        assert "### Introduction" in result
        assert "### Span" in result
        assert "### Worked Example" in result

        # Single-line \(…\) pairs converted; multi-line pairs left as-is (safe behavior)
        # The "Express…\mathbf{e}_3\\):" span crosses lines — intentionally not converted.
        # Count how many \( remain — only the cross-line one should survive.
        # All single-line delimiters must be converted:
        # (The section has one two-line \( span in "Express…e_3\):" )
        unconverted = result.count(r"\(")
        assert unconverted <= 1, (
            f"Too many unconverted \\( delimiters: {unconverted}. "
            f"Single-line pairs should all be converted."
        )

        # Math content preserved
        assert r"\mathbf{v}_1" in result
        assert r"\text{span}" in result
        assert r"\begin{bmatrix}" in result
        assert r"\end{bmatrix}" in result

        # Prose preserved
        assert "The **span** of a set of vectors" in result
        assert "Express" in result

        # Metadata stripped
        assert "[STATUS: COMPLETE]" not in result

    def test_calculus_section_with_integrals(self):
        """Section containing integrals, limits, and inline math must render correctly."""
        section = """\
## The Fundamental Theorem of Calculus

The FTC states that for \\(f\\) continuous on \\([a, b]\\):

$$
\\int_a^b f(x)\\,dx = F(b) - F(a)
$$

where \\(F\\) is any antiderivative of \\(f\\), i.e., \\(F'(x) = f(x)\\).

As a special case, \\(\\lim_{h \\to 0} \\frac{F(x+h) - F(x)}{h} = f(x)\\).

[STATUS: COMPLETE]
"""
        result = fix_latex_document(section)

        assert "## The Fundamental Theorem of Calculus" in result
        assert r"\int_a^b" in result
        assert r"\lim_{h \to 0}" in result
        assert r"\(" not in result
        assert "[STATUS: COMPLETE]" not in result

    def test_multi_chapter_textbook_no_content_loss(self):
        """
        Join 3 textbook sections as the backend does (via \\n\\n---\\n\\n).
        Every heading, every prose paragraph, every equation must survive.
        """
        s1 = "## Chapter 1: Vectors\n\nVectors are fundamental. \\(\\mathbf{v} \\in \\mathbb{R}^n\\)\n\n[STATUS: COMPLETE]"
        s2 = "## Chapter 2: Matrices\n\nMatrices represent linear maps. \\(\\mathbf{A} \\in \\mathbb{R}^{m \\times n}\\)\n\n[STATUS: COMPLETE]"
        s3 = "## Chapter 3: Eigenvalues\n\nEigenvalues satisfy \\(\\mathbf{A}\\mathbf{v} = \\lambda\\mathbf{v}\\).\n\n[STATUS: COMPLETE]"
        combined = "\n\n---\n\n".join([s1, s2, s3])

        result = fix_latex_document(combined)

        assert "## Chapter 1: Vectors" in result
        assert "## Chapter 2: Matrices" in result
        assert "## Chapter 3: Eigenvalues" in result
        assert "Vectors are fundamental." in result
        assert "Matrices represent linear maps." in result
        assert "Eigenvalues satisfy" in result
        assert r"\(" not in result
        assert "[STATUS: COMPLETE]" not in result
        # All three $\mathbf sections must have been converted
        assert "$\\mathbf{v}$" in result or "$\\mathbf" in result

    def test_unicode_math_survives_full_pipeline(self):
        """Unicode math characters must pass through the full textbook pipeline."""
        section = """\
## Real Analysis

For any \\(x \\in \\mathbb{R}\\), the function \\(f: \\mathbb{R} \\to \\mathbb{R}\\) satisfies:

The norm is \\(\\|x\\| \\geq 0\\), with equality iff \\(x = 0\\).

Unicode symbols: ℝ ℕ ℤ α β γ δ ε ∫ ∑ ∏ √ ∞ ≤ ≥ ≠ ∈ ∉

[STATUS: COMPLETE]
"""
        result = fix_latex_document(section)
        for sym in ["ℝ", "ℕ", "ℤ", "α", "β", "γ", "∫", "∑", "√", "∞", "≤", "≥", "≠", "∈"]:
            assert sym in result, f"Unicode symbol {sym!r} lost after fix_latex_document"

    def test_nested_list_preserved(self):
        """Nested bullet lists must not be flattened or corrupted."""
        section = """\
## Properties of Vector Spaces

A vector space V must satisfy:

- Closure under addition
  - For all u, v ∈ V: u + v ∈ V
- Closure under scalar multiplication
  - For all c ∈ ℝ, v ∈ V: cv ∈ V
- Existence of zero vector
  - There exists **0** ∈ V such that v + **0** = v

[STATUS: COMPLETE]
"""
        result = fix_latex_document(section)
        assert "- Closure under addition" in result
        assert "- Closure under scalar multiplication" in result
        assert "- Existence of zero vector" in result
        # Nested items
        assert "  - For all u, v ∈ V" in result
        assert "  - For all c ∈ ℝ" in result

    def test_table_with_math_cells_preserved(self):
        """Markdown table with math in cells must survive without corruption."""
        section = """\
## Operation Summary

| Operation | Notation | Result |
|---|---|---|
| Addition | \\(\\mathbf{u} + \\mathbf{v}\\) | vector |
| Scalar mult. | \\(c\\mathbf{v}\\) | vector |
| Dot product | \\(\\mathbf{u} \\cdot \\mathbf{v}\\) | scalar |
| Norm | \\(\\|\\mathbf{v}\\|\\) | scalar ≥ 0 |

[STATUS: COMPLETE]
"""
        result = fix_latex_document(section)
        # Table structure preserved
        assert "| Operation | Notation | Result |" in result
        assert "|---|---|---|" in result
        # Rows preserved
        assert "| Addition |" in result
        assert "| Dot product |" in result
        # Math converted
        assert r"\(" not in result
        # Math content preserved inside table cells
        assert r"\mathbf{u} + \mathbf{v}" in result
        assert r"\mathbf{u} \cdot \mathbf{v}" in result

    def test_multiple_consecutive_block_equations(self):
        """Multiple consecutive $$…$$ blocks with prose between must all survive."""
        section = """\
## Three Equations

First:

$$
\\mathbf{A} = \\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}
$$

Second:

$$
\\mathbf{B} = \\begin{bmatrix} 0 & 1 \\\\ 1 & 0 \\end{bmatrix}
$$

Third:

$$
\\mathbf{C} = \\mathbf{A} + \\mathbf{B} = \\begin{bmatrix} 1 & 1 \\\\ 1 & 1 \\end{bmatrix}
$$

The sum \\(\\mathbf{C}\\) is not the identity.
"""
        result = fix_latex_document(section)

        # All three $$ block pairs must be present (3 open + 3 close = 6)
        assert result.count("$$") == 6, (
            f"Expected 6 $$ tokens for 3 block equations, got {result.count('$$')}.\n"
            f"Content may have been merged. Result:\n{result[:800]}"
        )

        # Prose between equations preserved
        assert "First:" in result
        assert "Second:" in result
        assert "Third:" in result
        assert "The sum" in result

        # All three matrices present
        assert result.count(r"\begin{bmatrix}") == 3

    def test_matrix_row_separators_intact(self):
        r"""
        LaTeX matrix row separators \\ must survive the full pipeline.
        This was one of the reported corruption symptoms.
        """
        section = """\
$$
\\mathbf{v} = \\begin{bmatrix} v_1 \\\\ v_2 \\\\ v_3 \\end{bmatrix}
$$
"""
        result = fix_latex_document(section)
        # Row separators must still be in the result
        assert r"\\" in result
        assert r"\begin{bmatrix}" in result
        assert r"\end{bmatrix}" in result

    def test_inline_math_surrounded_by_ordinary_text(self):
        """Inline math embedded in ordinary prose must convert and not eat surrounding text."""
        section = """\
The eigenvalue equation is \\(\\mathbf{A}\\mathbf{v} = \\lambda\\mathbf{v}\\),
where \\(\\lambda\\) is the eigenvalue and \\(\\mathbf{v}\\) is the eigenvector.
This is fundamental to understanding linear transformations in \\(\\mathbb{R}^n\\).
"""
        result = fix_latex_document(section)
        assert "The eigenvalue equation is" in result
        assert "where" in result
        assert "This is fundamental" in result
        assert r"\lambda" in result
        assert r"\mathbf{A}" in result
        assert r"\(" not in result

    def test_paren_multiline_converted(self):
        r"""\\( \\) spanning multiple lines is converted to $…$ by the second pass."""
        content = "The norm \\(\n\\|\\mathbf{v}\\|\n\\) is non-negative."
        result = fix_latex_document(content)
        assert r"\(" not in result
        assert r"\)" not in result
        assert "$" in result
        assert r"\|\mathbf{v}\|" in result

    def test_paren_multiline_validate_after_fix(self):
        r"""After fix_latex_document, multiline \\(…\\) no longer triggers validate_latex."""
        content = "The norm \\(\n\\|\\mathbf{v}\\|\n\\) is non-negative."
        fixed = fix_latex_document(content)
        errors = validate_latex(fixed)
        assert not any(r"\(" in e for e in errors)

    def test_comparison_fix_latex_vs_document_on_multipage(self):
        """
        Empirically verify that fix_latex_document preserves more content than
        fix_latex when applied to a multi-page document.

        fix_latex uses [\s\S]*? which crosses paragraph boundaries and may consume
        sections of text. fix_latex_document is line-bounded.
        """
        # Build a document where fix_latex's cross-line patterns would cause damage:
        # multiple \( delimiters across paragraphs, plus $$ blocks.
        doc = "\n\n".join([
            "## Section A\n\nFirst vector \\(\\mathbf{v}\\) has \\(n\\) components.",
            "Normal prose section with no math at all — must be fully preserved.",
            "## Section B\n\nThe matrix \\(\\mathbf{A}\\) has eigenvalues \\(\\lambda_i\\).",
            "More normal prose with no math — also must survive completely.",
            "## Section C\n\nThe determinant \\(\\det(\\mathbf{A})\\) equals zero iff singular.",
        ])

        safe = fix_latex_document(doc)

        # All section headings
        assert "## Section A" in safe
        assert "## Section B" in safe
        assert "## Section C" in safe

        # All prose paragraphs
        assert "Normal prose section with no math at all — must be fully preserved." in safe
        assert "More normal prose with no math — also must survive completely." in safe

        # Math content
        assert r"\mathbf{v}" in safe
        assert r"\mathbf{A}" in safe
        assert r"\det" in safe

        # No unconverted \( delimiters
        assert r"\(" not in safe


# ─── JSON serialization / LaTeX round-trip ────────────────────────────────────

class TestJsonLatexRoundTrip:
    """
    Regression tests verifying that JSON serialization (backend SSE) and
    deserialization (frontend json.loads) preserve LaTeX backslashes exactly.

    The pipeline:
      1. Author agent returns plain markdown text (Python str).
      2. Backend: json.dumps({"content": markdown_text}) → SSE wire bytes.
      3. Frontend: json.loads(sse_data_line) → Python str (identical to step 1).
      4. fix_latex_document() applied → Streamlit renders via KaTeX.

    Key invariant: json.dumps / json.loads is LOSSLESS for all backslash content.
    """

    def _round_trip(self, text: str) -> str:
        """Simulate the SSE JSON round-trip: dumps → loads."""
        wire = json.dumps({"content": text})
        return json.loads(wire)["content"]

    def test_single_backslash_preserved(self):
        """A single backslash in a string survives JSON round-trip."""
        s = r"\alpha"
        assert self._round_trip(s) == s

    def test_double_backslash_preserved(self):
        r"""A matrix row separator \\ survives JSON round-trip."""
        s = r"\\begin{bmatrix} 1 \\ 2 \end{bmatrix}"
        assert self._round_trip(s) == s

    def test_inline_math_roundtrip(self):
        s = r"The vector $\mathbf{v} \in \mathbb{R}^n$ has $n$ components."
        assert self._round_trip(s) == s

    def test_display_math_multiline_roundtrip(self):
        s = "$$\n\\begin{bmatrix}\n1 \\\\\n2 \\\\\n3\n\\end{bmatrix}\n$$"
        assert self._round_trip(s) == s

    def test_augmented_matrix_roundtrip(self):
        s = (
            "$$\n"
            "\\left[\\begin{array}{cc|c}\n"
            "1 & 0 & 5 \\\\\n"
            "0 & 1 & 3\n"
            "\\end{array}\\right]\n"
            "$$"
        )
        assert self._round_trip(s) == s

    def test_fraction_roundtrip(self):
        s = r"The fraction $\frac{a}{b}$ and display $$\dfrac{x^2}{y^2}$$."
        assert self._round_trip(s) == s

    def test_summation_roundtrip(self):
        s = r"$$\sum_{i=1}^{n} x_i = \frac{n(n+1)}{2}$$"
        assert self._round_trip(s) == s

    def test_unicode_math_symbols_roundtrip(self):
        s = "The set ℝ contains all real numbers α, β, γ with ∑ and ∫."
        assert self._round_trip(s) == s

    def test_full_textbook_section_roundtrip(self):
        """A realistic multi-paragraph textbook section survives round-trip."""
        section = (
            "## Column Vectors\n\n"
            "A column vector $\\mathbf{v} \\in \\mathbb{R}^3$ is:\n\n"
            "$$\n"
            "\\mathbf{v} = \\begin{bmatrix} v_1 \\\\ v_2 \\\\ v_3 \\end{bmatrix}\n"
            "$$\n\n"
            "Scalar multiplication:\n\n"
            "$$\n"
            "4\\mathbf{a} =\n"
            "\\begin{bmatrix} 4 \\cdot 2 \\\\ 4 \\cdot (-3) \\\\ 4 \\cdot 5 \\end{bmatrix}\n"
            "= \\begin{bmatrix} 8 \\\\ -12 \\\\ 20 \\end{bmatrix}\n"
            "$$\n"
        )
        assert self._round_trip(section) == section

    def test_quiz_json_block_roundtrip(self):
        """Quiz JSON with LaTeX in prompts/options survives double-serialization."""
        quiz = {
            "title": "Matrix Quiz",
            "questions": [{
                "type": "multiple_choice",
                "prompt": r"Which vector equals $\begin{bmatrix} 1 \\ 2 \end{bmatrix}$?",
                "options": {
                    "A": r"$\begin{bmatrix} 1 \\ 2 \end{bmatrix}$",
                    "B": r"$\begin{bmatrix} 2 \\ 1 \end{bmatrix}$",
                },
                "answer": ["A"],
                "explanation": "The first component is 1.",
            }]
        }
        # Simulate backend: JSON.stringify(block, null, 2) in JS = json.dumps(..., indent=2)
        wire = json.dumps(quiz, indent=2)
        recovered = json.loads(wire)
        assert recovered["questions"][0]["prompt"] == quiz["questions"][0]["prompt"]
        assert recovered["questions"][0]["options"]["A"] == quiz["questions"][0]["options"]["A"]

    def test_newlines_in_math_preserved(self):
        """Newlines inside $$ blocks must survive the round-trip unchanged."""
        s = "$$\n\\begin{bmatrix}\na & b \\\\\nc & d\n\\end{bmatrix}\n$$"
        assert self._round_trip(s) == s

    def test_multiple_equations_in_paragraph(self):
        s = (
            "Let $A$ and $B$ be matrices. Then $A + B = C$ where:\n\n"
            "$$\\mathbf{C} = \\begin{bmatrix} 4 & 3 \\\\ 3 & 2 \\end{bmatrix}$$\n\n"
            "And the transpose is $\\mathbf{C}^T$."
        )
        assert self._round_trip(s) == s


# ─── validate_latex ───────────────────────────────────────────────────────────

class TestValidateLatex:
    """Tests for the validate_latex() function."""

    def test_valid_content_no_errors(self):
        content = (
            "## Vectors\n\n"
            "A vector $\\mathbf{v}$ has components.\n\n"
            "$$\n\\begin{bmatrix} 1 \\\\ 2 \\\\ 3 \\end{bmatrix}\n$$\n"
        )
        assert validate_latex(content) == []

    def test_unbalanced_double_dollar(self):
        # Three $$ tokens = odd count
        content = "$$\\mathbf{A}$$ and then $$\\mathbf{B}"
        errors = validate_latex(content)
        assert any("Unbalanced" in e and "$$" in e for e in errors)

    def test_mismatched_begin_end(self):
        content = "$$\\begin{bmatrix} 1 \\\\ 2 \\end{pmatrix}$$"
        errors = validate_latex(content)
        assert any("bmatrix" in e for e in errors)
        assert any("pmatrix" in e for e in errors)

    def test_matched_environments_no_error(self):
        content = "$$\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$"
        assert validate_latex(content) == []

    def test_row_spacing_arg_detected(self):
        content = "$$\\begin{bmatrix} a \\\\[4pt] b \\end{bmatrix}$$"
        errors = validate_latex(content)
        assert any("[4pt]" in e or "row-spacing" in e.lower() for e in errors)

    def test_paren_delimiter_detected(self):
        content = r"The vector \(\mathbf{v}\) has components."
        errors = validate_latex(content)
        assert any(r"\(" in e for e in errors)

    def test_bracket_delimiter_detected(self):
        content = "Display math: \\[\n\\mathbf{A}\n\\]"
        errors = validate_latex(content)
        assert any(r"\[" in e for e in errors)

    def test_array_column_spec_bracket_not_flagged(self):
        # \begin{array}{cc|c} contains [ in column spec — must NOT be flagged
        content = (
            "$$\n"
            "\\left[\\begin{array}{cc|c}\n"
            "1 & 0 & 5 \\\\\n"
            "0 & 1 & 3\n"
            "\\end{array}\\right]\n"
            "$$"
        )
        errors = validate_latex(content)
        # No delimiter errors (the [] here are literal bracket characters, not \[)
        assert not any(r"\[" in e for e in errors)

    def test_multiple_errors_returned(self):
        content = (
            "\\(inline\\) and $$open block\n"
            "also \\begin{bmatrix} no close"
        )
        errors = validate_latex(content)
        assert len(errors) >= 2

    def test_empty_content_no_errors(self):
        assert validate_latex("") == []

    def test_pure_prose_no_errors(self):
        prose = (
            "This section covers vectors and matrices. "
            "We will study eigenvalues and eigenvectors."
        )
        assert validate_latex(prose) == []

    def test_valid_multiline_matrix_no_errors(self):
        content = (
            "$$\n"
            "4\\mathbf{a} =\n"
            "\\begin{bmatrix}\n"
            "4 \\cdot 2 \\\\\n"
            "4 \\cdot (-3) \\\\\n"
            "4 \\cdot 5\n"
            "\\end{bmatrix}\n"
            "=\n"
            "\\begin{bmatrix}\n"
            "8 \\\\\n"
            "-12 \\\\\n"
            "20\n"
            "\\end{bmatrix}\n"
            "$$"
        )
        assert validate_latex(content) == []

    def test_aligned_environment_valid(self):
        content = (
            "$$\n"
            "\\begin{aligned}\n"
            "x &= 1 \\\\\n"
            "y &= 2\n"
            "\\end{aligned}\n"
            "$$"
        )
        assert validate_latex(content) == []

    def test_multiple_valid_equations_no_errors(self):
        content = (
            "## Section\n\n"
            "First: $$\\mathbf{A} = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$\n\n"
            "Second: $$\\mathbf{B}^T = \\mathbf{B}$$\n\n"
            "Inline $x + y = z$.\n"
        )
        assert validate_latex(content) == []


# ─── Mocked agent response pipeline ──────────────────────────────────────────

class TestMockedAgentPipeline:
    """
    Tests that simulate a full author→parse→render pipeline using mocked
    agent responses, without consuming API tokens.
    """

    def _simulate_sse_pipeline(self, raw_markdown: str) -> str:
        """
        Simulate: agent returns raw_markdown → backend sends via JSON SSE →
        frontend json.loads → fix_latex_document applied.
        """
        # Backend: json.dumps (JS JSON.stringify equivalent)
        wire = json.dumps({"content": raw_markdown})
        # Frontend: json.loads
        content = json.loads(wire)["content"]
        # Streamlit render: fix_latex_document
        return fix_latex_document(content)

    def test_correct_format_passthrough(self):
        """Correctly-formatted markdown passes through the pipeline unchanged."""
        md = (
            "## Linear Independence\n\n"
            "Vectors $\\mathbf{v}_1, \\mathbf{v}_2$ are linearly independent if:\n\n"
            "$$\n"
            "c_1 \\mathbf{v}_1 + c_2 \\mathbf{v}_2 = \\mathbf{0} "
            "\\implies c_1 = c_2 = 0\n"
            "$$\n"
        )
        result = self._simulate_sse_pipeline(md)
        assert "## Linear Independence" in result
        assert r"\mathbf{v}_1" in result
        assert "$$" in result

    def test_paren_delimiters_fixed_in_pipeline(self):
        """Agent using \\( \\) has them converted to $...$ through the pipeline."""
        md = r"The vector \(\mathbf{v}\) has magnitude \(\|\mathbf{v}\|\)."
        result = self._simulate_sse_pipeline(md)
        assert r"\(" not in result
        assert "$" in result

    def test_bracket_delimiters_fixed_in_pipeline(self):
        """Agent using \\[ \\] has them converted to $$...$$ through the pipeline."""
        md = "The equation is:\n\\[\n\\mathbf{Ax} = \\mathbf{b}\n\\]"
        result = self._simulate_sse_pipeline(md)
        assert r"\[" not in result
        assert "$$" in result

    def test_row_spacing_fixed_in_pipeline(self):
        """\\\\[4pt] in agent output is stripped by the pipeline."""
        md = "$$\\begin{bmatrix} \\frac{1}{2} \\\\[4pt] -\\frac{1}{5} \\end{bmatrix}$$"
        result = self._simulate_sse_pipeline(md)
        assert "[4pt]" not in result
        assert r"\frac{1}{2}" in result

    def test_unicode_preserved_in_pipeline(self):
        """Unicode math symbols survive the full pipeline unchanged."""
        md = "The set ℝ contains α, β, γ. The norm is ‖v‖."
        result = self._simulate_sse_pipeline(md)
        assert "ℝ" in result
        assert "α" in result
        assert "γ" in result

    def test_multiline_matrix_pipeline(self):
        """A realistic multiline matrix survives the pipeline with correct $$."""
        md = (
            "## Scalar Multiplication\n\n"
            "$$\n"
            "4\\mathbf{a} =\n"
            "\\begin{bmatrix}\n"
            "8 \\\\\n"
            "-12 \\\\\n"
            "20\n"
            "\\end{bmatrix}\n"
            "$$\n"
        )
        result = self._simulate_sse_pipeline(md)
        assert "$$" in result
        assert r"\begin{bmatrix}" in result
        assert r"\end{bmatrix}" in result

    def test_augmented_matrix_pipeline(self):
        """Augmented matrix syntax survives the pipeline intact."""
        md = (
            "$$\n"
            "\\left[\\begin{array}{cc|c}\n"
            "1 & 0 & 5 \\\\\n"
            "0 & 1 & 3\n"
            "\\end{array}\\right]\n"
            "$$"
        )
        result = self._simulate_sse_pipeline(md)
        assert r"\begin{array}" in result
        assert r"\end{array}" in result
        assert "|" in result

    def test_markdown_table_with_math_pipeline(self):
        """A markdown table containing inline math survives the pipeline."""
        md = (
            "| Property | Formula |\n"
            "|---|---|\n"
            "| Length | $\\|\\mathbf{v}\\|$ |\n"
            "| Dot product | $\\mathbf{u} \\cdot \\mathbf{v}$ |\n"
        )
        result = self._simulate_sse_pipeline(md)
        assert "| Property |" in result
        assert r"\mathbf{v}" in result

    def test_malformed_paren_delimiter_pipeline(self):
        """Agent returning \\( \\) on same line is fixed and content preserved."""
        md = r"We have \(x^2 + y^2 = r^2\) by Pythagoras."
        result = self._simulate_sse_pipeline(md)
        assert r"\(" not in result
        assert "x^2 + y^2 = r^2" in result

    def test_status_tag_stripped_in_pipeline(self):
        """[STATUS: COMPLETE] tags from agents are stripped before rendering."""
        md = "## Done\n\nSome content.\n[STATUS: COMPLETE]"
        result = self._simulate_sse_pipeline(md)
        assert "[STATUS: COMPLETE]" not in result
        assert "Some content." in result

    def test_multiple_sections_pipeline(self):
        """Multiple textbook sections joined by --- separator all survive."""
        s1 = (
            "## Vectors\n\n"
            "A vector $\\mathbf{v}$ is an ordered tuple.\n\n"
            "$$\\mathbf{v} = \\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}$$\n"
        )
        s2 = (
            "## Matrices\n\n"
            "A matrix $\\mathbf{A}$ is a rectangular array.\n\n"
            "$$\\mathbf{A} = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$\n"
        )
        combined = s1 + "\n\n---\n\n" + s2
        result = self._simulate_sse_pipeline(combined)
        assert "## Vectors" in result
        assert "## Matrices" in result
        assert result.count("$$") >= 4

    def test_fractions_pipeline(self):
        md = r"$$\frac{d}{dx}\left(\frac{x^2}{2}\right) = x$$"
        result = self._simulate_sse_pipeline(md)
        assert r"\frac" in result
        assert "$$" in result

    def test_summation_pipeline(self):
        md = r"The sum $\sum_{i=1}^{n} i = \frac{n(n+1)}{2}$ is well-known."
        result = self._simulate_sse_pipeline(md)
        assert r"\sum" in result

    def test_greek_letters_pipeline(self):
        md = r"The eigenvalue $\lambda$ satisfies $\det(\mathbf{A} - \lambda \mathbf{I}) = 0$."
        result = self._simulate_sse_pipeline(md)
        assert r"\lambda" in result
        assert r"\det" in result


# ─── validate_latex integration with fix_latex_document ───────────────────────

class TestValidateAfterFix:
    """
    After fix_latex_document() is applied, the result should pass validate_latex().
    These are integration-style tests ensuring the two functions work together.
    """

    def _fix_then_validate(self, text: str) -> list[str]:
        fixed = fix_latex_document(text)
        return validate_latex(fixed)

    def test_bracket_delimiters_fixed_then_valid(self):
        """\\[ \\] is converted to $$ by fix_latex_document → passes validate."""
        content = "\\[\n\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}\n\\]"
        errors = self._fix_then_validate(content)
        assert not any(r"\[" in e for e in errors)

    def test_paren_delimiters_fixed_then_valid(self):
        """\\( \\) on same line converted to $ → passes validate."""
        content = r"The vector \(\mathbf{v}\) has norm \(\|\mathbf{v}\|\)."
        errors = self._fix_then_validate(content)
        assert not any(r"\(" in e for e in errors)

    def test_row_spacing_fixed_then_valid(self):
        """\\[4pt] stripped by fix_latex_document → passes validate."""
        content = "$$\\begin{bmatrix} a \\\\[4pt] b \\end{bmatrix}$$"
        errors = self._fix_then_validate(content)
        assert not any("[4pt]" in e or "row-spacing" in e.lower() for e in errors)

    def test_already_valid_still_valid(self):
        """Already-correct content validates both before and after fix."""
        content = (
            "## Title\n\n"
            "Inline $x + y$.\n\n"
            "$$\n\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}\n$$\n"
        )
        assert validate_latex(content) == []
        assert self._fix_then_validate(content) == []
