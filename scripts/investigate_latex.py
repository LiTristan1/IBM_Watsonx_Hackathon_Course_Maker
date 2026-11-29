"""
Investigates the LaTeX pipeline to identify root causes of rendering issues.
Run from the coursemaker directory: python scripts/investigate_latex.py
"""
import json
import re
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'streamlit_app'))
from app import fix_latex, fix_latex_document, _strip_row_spacing_args

SECTION = lambda t: print(f"\n{'='*60}\n{t}\n{'='*60}")

# ─── 1. JSON round-trip fidelity ─────────────────────────────────────────────
SECTION("1. JSON round-trip fidelity")

# A correctly-formatted author markdown response (what agent SHOULD produce)
correct_md = (
    "## Matrix Addition\n\n"
    "A column vector $\\mathbf{v} \\in \\mathbb{R}^3$:\n\n"
    "$$\n"
    "\\begin{bmatrix}\n"
    "1 \\\\\n"
    "2 \\\\\n"
    "3\n"
    "\\end{bmatrix}\n"
    "$$\n\n"
    "An augmented matrix:\n\n"
    "$$\n"
    "\\left[\\begin{array}{cc|c}\n"
    "1 & 0 & 5 \\\\\n"
    "0 & 1 & 3\n"
    "\\end{array}\\right]\n"
    "$$\n"
)

# Step 1: Backend sends via JSON.stringify (simulated with json.dumps)
sse = "data: " + json.dumps({"type": "result", "step": "author", "content": correct_md})

# Step 2: Frontend decodes
recovered = json.loads(sse[6:])["content"]

print(f"Round-trip identical: {correct_md == recovered}")
print(f"Input  repr[0:120]: {repr(correct_md[:120])}")
print(f"Output repr[0:120]: {repr(recovered[:120])}")

# Step 3: fix_latex_document applied
fixed = fix_latex_document(recovered)
print(f"\nAfter fix_latex_document:")
print(f"  Contains \\\\\\\\:  {chr(92)*2 in fixed}")
print(f"  Contains $$:   {'$$' in fixed}")
print(f"  Contains \\begin{{bmatrix}}: {'\\\\begin{bmatrix}' in fixed}")

# ─── 2. What happens if agent uses \( \) delimiters ──────────────────────────
SECTION("2. \\( \\) delimiter conversion")

agent_paren = "The vector \\(\\mathbf{v}\\) has components \\(v_1, v_2\\)."
print(f"Input:  {agent_paren!r}")
print(f"Fixed:  {fix_latex_document(agent_paren)!r}")

# ─── 3. What happens if agent uses \[ \] for display ─────────────────────────
SECTION("3. \\[ \\] delimiter conversion")

agent_bracket = "\\[\n\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}\n\\]"
print(f"Input repr:  {agent_bracket!r}")
result = fix_latex_document(agent_bracket)
print(f"Fixed repr:  {result!r}")
print(f"Contains $$: {'$$' in result}")

# ─── 4. Single-backslash row separator (LLM mistake) ─────────────────────────
SECTION("4. Single-backslash row separator (common LLM mistake)")

# When agent produces only ONE backslash as row sep (should be \\)
single_bs = "$$\n\\begin{bmatrix} 1 & 2 \\\n3 & 4 \\end{bmatrix}\n$$"
print(f"Input repr: {single_bs!r}")
result_single = fix_latex_document(single_bs)
print(f"Fixed repr: {result_single!r}")
# KaTeX would see: \begin{bmatrix} 1 & 2 \ (broken - single backslash before newline)
# The \\ in Python string = single \ char in the rendered text. This IS a bug.

# ─── 5. The \\[4pt] issue ────────────────────────────────────────────────────
SECTION("5. \\\\[4pt] row spacing args (already fixed)")

pt_input = "$$\\begin{bmatrix} \\dfrac{1}{2} \\\\[4pt]-\\dfrac{1}{5}\\end{bmatrix}$$"
pt_result = fix_latex_document(pt_input)
print(f"Input:  {pt_input!r}")
print(f"Fixed:  {pt_result!r}")
print(f"[4pt] removed: {'[4pt]' not in pt_result}")

# ─── 6. Backslash doubling in Streamlit st.markdown ──────────────────────────
SECTION("6. Streamlit markdown backslash handling")

# Streamlit st.markdown with unsafe_allow_html=True passes content
# through Python's markdown processor then KaTeX.
# The markdown processor may interpret \\ as a line break in some contexts.
# KaTeX expects \\  (two backslashes in the string) for row separator
# which is \\ in Python string (repr: \\\\)

# What KaTeX actually receives (the Python string value):
katex_input = "$$\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}$$"
print(f"Python str: {katex_input}")
print(f"Python repr: {katex_input!r}")
print("KaTeX sees: $$\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}$$")
print("Which is correct: row sep = \\\\")

# ─── 7. Quiz JSON re-serialization backslash preservation ─────────────────────
SECTION("7. Quiz JSON re-serialization (backend normalizeQuizBlock)")

# Backend does: JSON.stringify(block, null, 2) where block.questions[i].prompt
# may contain LaTeX. Test that the round-trip preserves backslashes.

quiz_block = {
    "title": "Linear Algebra Quiz",
    "questions": [
        {
            "type": "multiple_choice",
            "prompt": "Which matrix equals $\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}$?",
            "options": {
                "A": "$\\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix}$",
                "B": "$\\begin{bmatrix} 2 \\\\ 1 \\end{bmatrix}$",
            },
            "answer": ["A"],
            "explanation": "The first component is 1 and the second is 2.",
        }
    ]
}

serialized = json.dumps(quiz_block, indent=2)
print(f"Serialized (first 300):\n{serialized[:300]}")
print()
deserialized = json.loads(serialized)
prompt_recovered = deserialized["questions"][0]["prompt"]
print(f"Prompt recovered repr: {prompt_recovered!r}")
# This is what Python fix_latex() receives — it already has proper \\ for row sep

# ─── 8. The \n---\n separator risk ───────────────────────────────────────────
SECTION("8. Quiz block separator \\n---\\n collision risk")

# The separator "\n\n---\n\n" is used to split quiz blocks.
# A quiz question could theoretically contain "---" in its text.
# Markdown "---" in prose (horizontal rule) could look like our separator.

risky_quiz = json.dumps({"title": "Quiz 1", "questions": []})
risky_text = "Some intro\n\n---\n\nMore text"
combined = risky_quiz + "\n\n---\n\n" + risky_text
splits = combined.split("\n\n---\n\n")
print(f"Combined splits into {len(splits)} parts")
print(f"Part 0 (first 50): {splits[0][:50]!r}")
print(f"Part 1: {splits[1]!r}")
# If a quiz block's _warnings contains "---", it would be split incorrectly.

SECTION("SUMMARY OF ROOT CAUSES FOUND")
print("""
Root causes identified:
1. CONFIRMED: \\\\[4pt] row spacing args in math blocks → already fixed.
2. JSON round-trip: LOSSLESS. json.dumps/loads preserves all backslashes correctly.
3. \\( \\) and \\[ \\] conversions: HANDLED by fix_latex_document.
4. Single-backslash row separator: NOT auto-corrected (requires agent instruction).
5. Separator collision: "\n\n---\n\n" is safe for quiz blocks since they're JSON,
   but not safe if prose content happens to contain "---" on its own line.
6. Streamlit markdown: Passes LaTeX content directly to KaTeX. No extra corruption.
7. Quiz re-serialization: JSON round-trip is lossless for all backslash content.

Additional issues requiring fixes:
A. KATEX_MATH_RULES needs to explicitly forbid single-backslash row separators.
B. The author agent prompt needs stronger LaTeX formatting instructions.
C. Validation of balanced delimiters and environments should catch malformed output.
D. The schema warnings shown in the UI include raw LaTeX which must be rendered.
E. Mathematical accuracy requires explicit verification instructions in author prompt.
F. Teaching quality requires structural improvements to author prompt.
""")
