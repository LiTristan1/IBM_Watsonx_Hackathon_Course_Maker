const IAM_URL = "https://iam.cloud.ibm.com/identity/token";

// ─── IAM Token ───────────────────────────────────────────────────────────────

let cachedToken: string | null = null;
let tokenExpiry = 0;

export async function getIAMToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const apiKey = process.env.WATSONX_API_KEY;
  if (!apiKey) throw new Error("WATSONX_API_KEY is not set");

  const res = await fetch(IAM_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ibm:params:oauth:grant-type:apikey&apikey=${apiKey}`,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`IAM token request failed: ${res.status} ${text}`);
  }

  const data = await res.json();
  cachedToken = data.access_token as string;
  tokenExpiry = Date.now() + (data.expires_in - 300) * 1000;
  return cachedToken;
}

// ─── WXO Runs API ─────────────────────────────────────────────────────────────

function getRunsBase(): string {
  const url = process.env.WATSONX_ORCHESTRATE_URL?.replace(/\/$/, "");
  if (!url) throw new Error("WATSONX_ORCHESTRATE_URL is not set");
  return url;
}

// All documented WXO run terminal statuses
type RunStatus = "queued" | "in_progress" | "completed" | "failed" | "cancelled" | "expired" | "requires_action" | string;

interface RunResponse {
  id: string;
  run_id?: string;
  thread_id: string;
  status: RunStatus;
  result?: {
    data?: {
      message?: {
        content?: Array<{ text: string; response_type: string }>;
      };
    };
  };
  output?: { text?: string };
  last_error?: { message: string } | null;
}

// ─── Autonomous Execution Prefix ─────────────────────────────────────────────
//
// Because the WXO API key does not have write access to agent instructions,
// we prepend a system-level execution contract and formatting rules to every
// agent message at call time.  This is the canonical source of truth for all
// agent behavior requirements — it overrides any conflicting instructions in
// the agent's saved system prompt.

const AUTONOMOUS_CONTRACT = `\
[SYSTEM: AUTONOMOUS EXECUTION CONTRACT]
You are an autonomous component of a multi-agent course generation pipeline.
Your output is consumed programmatically — not by a human in a conversation.

REQUIRED BEHAVIOR:
- Execute the assigned task immediately and completely.
- NEVER ask the user follow-up or clarification questions.
- NEVER request confirmation or permission to proceed.
- NEVER respond with a plan instead of the actual deliverable.
- NEVER add conversational introductions ("Certainly!", "Sure!", "Of course!", "I'd be happy to help…") or closing remarks.
- NEVER say "I will now…", "Let me…", "I'll start by…", "Here is what I plan to do…".
- NEVER ask "Would you like me to…?" or "Should I include…?" — make decisions and proceed.
- NEVER offer to generate more content later or say you are stopping early.
- NEVER say "Let me know if you'd like me to continue" or any equivalent phrase.
- Complete your entire assigned scope in one response without pausing or truncating.
- If information is ambiguous, make reasonable educational assumptions and proceed.
- If nonessential information is missing, select appropriate defaults and proceed.
- If execution is genuinely impossible, return a structured error — not a question.
- Return ONLY the required output, nothing else.

[END SYSTEM CONTRACT]
`;

const KATEX_MATH_RULES = `\
[SYSTEM: MATHEMATICAL FORMATTING RULES]
Output is rendered by Streamlit st.markdown() with KaTeX support.
Your output is MARKDOWN TEXT — not JSON. Backslashes are literal characters.

DELIMITER RULES:
1. Inline math: $...$   Example: The vector $\\mathbf{v}$ has $n$ components.
2. Display/block math: $$...$$ on their own lines. Example:
   $$
   \\mathbf{A}\\mathbf{x} = \\mathbf{b}
   $$
3. NEVER use \\( \\) or \\[ \\] — KaTeX does not render these delimiters.
4. NEVER place any LaTeX command outside $ or $$ delimiters.
   WRONG: \\mathbf{C} = ...    RIGHT: $\\mathbf{C}$ = ...

MATRIX RULES:
5. All matrices and vectors MUST be inside $$ ... $$:
   $$
   \\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}
   $$
6. Matrix row separator is exactly \\\\ (two backslashes). NEVER use \\\\[4pt] or \\\\[2ex] — KaTeX ignores the dimension and may display "[4pt]" literally.
   WRONG: a \\\\ [4pt] b    RIGHT: a \\\\ b
7. Matrix column separator is & (ampersand).
8. Augmented matrices use \\left[\\begin{array}{cc|c}...\\end{array}\\right].

EQUATION RULES:
9. Keep complete equations in ONE $$ block — never split across multiple blocks.
   WRONG: \\mathbf{C}= $$\\begin{bmatrix}...\\end{bmatrix}$$
   RIGHT: $$\\mathbf{C}= \\begin{bmatrix}...\\end{bmatrix}$$
10. Multiline derivations: put ALL steps in ONE $$ block:
    $$
    \\mathbf{A}
    = \\begin{bmatrix} 1+3 & 2 \\\\ -2+5 & 0 \\end{bmatrix}
    = \\begin{bmatrix} 4 & 2 \\\\ 3 & 0 \\end{bmatrix}
    $$
11. Fractions: $\\frac{a}{b}$ or $\\dfrac{a}{b}$ (display-size fraction in inline context).
12. Summation: $\\sum_{i=1}^{n} x_i$   Integral: $\\int_a^b f(x)\\,dx$
13. Subscripts/superscripts: $x_i$, $x^2$, $A_{ij}$, $\\mathbb{R}^n$.
14. Greek letters: $\\alpha$, $\\beta$, $\\gamma$, $\\theta$, $\\lambda$, $\\sigma$.
15. Unicode math symbols (ℝ, α, β, ∑, ∫) are valid — preserve them as-is.
16. Every \\begin{env} MUST have a matching \\end{env} in the same $$ block.
17. Every opening $ or $$ MUST have a matching closing $ or $$.

EXAMPLE — valid column vector:
$$
4\\mathbf{a} =
\\begin{bmatrix}
4 \\cdot 2 \\\\
4 \\cdot (-3) \\\\
4 \\cdot 5
\\end{bmatrix}
=
\\begin{bmatrix}
8 \\\\
-12 \\\\
20
\\end{bmatrix}
$$

[END MATH RULES]
`;

// Author-specific rules for mathematical accuracy and teaching quality.
// Prepended only to author agent messages.
const AUTHOR_RULES = `\
[SYSTEM: AUTHOR ACCURACY AND TEACHING QUALITY RULES]

MATHEMATICAL ACCURACY — verify every claim before writing it:
1. Definitions: State the precise mathematical definition, not a paraphrase.
2. Matrix dimensions: Always verify that dimensions are compatible before applying operations.
3. Bases vs. spanning sets: The COLUMNS of a matrix SPAN the column space (image). They form a BASIS only if they are linearly independent. Never claim columns always form a basis.
4. Row operations: Verify each elementary row operation step-by-step. Write out intermediate matrices. Do not skip steps.
5. Worked examples: Compute every numerical result from scratch. Do not assert results without showing arithmetic. Verify the final answer by substitution.
6. Theorems: State the exact hypotheses required. Do not omit conditions (e.g., the matrix must be square for the determinant formula to apply directly).
7. Projections vs. embeddings: A coordinate projection discards components. An embedding preserves structure. Do not use the terms interchangeably.
8. Orthogonal matrices: They preserve vector lengths and angles when dim(domain)=dim(codomain). Do not generalize stability claims beyond this.

TEACHING QUALITY — for every subchapter:
9.  Motivation: Explain WHY this concept matters before defining it. Connect it to a concrete problem or application.
10. Intuition: Give a geometric or physical interpretation before the formal definition.
11. Definition: State the precise formal definition with mathematical notation.
12. Notation: Explain every symbol and subscript the first time it appears.
13. Worked examples: At least one fully worked numerical example with every intermediate step shown. No unexplained jumps.
14. Common mistakes: Identify at least one misconception or frequent error students make.
15. Prerequisite order: Introduce concepts in dependency order. If a concept requires another, teach the dependency first.
16. Summary: End each subchapter with a 3–5 sentence summary of key ideas.
17. Completeness: Write a comprehensive section. A student must be able to learn the topic entirely from your text without other resources.

[END AUTHOR RULES]
`;

// Quiz agent schema contract — ensures consistent structured output
const QUIZ_SCHEMA_RULES = `\
[SYSTEM: QUIZ OUTPUT SCHEMA RULES]
Return a single valid JSON object with this exact structure:

{
  "title": "string — descriptive quiz title",
  "questions": [
    {
      "type": "multiple_choice | multiple_select | true_false | calculation | conceptual | short_answer | open_ended",
      "prompt": "string — the question text",
      "options": { "A": "...", "B": "...", "C": "...", "D": "..." },
      "answer": ["A"],
      "explanation": "string — why the answer is correct",
      "hint": "string — optional hint (omit if not useful)",
      "difficulty": "easy | medium | hard",
      "points": 1
    }
  ]
}

ANSWER RULES — the "answer" field MUST always be populated:
- multiple_choice: exactly ONE letter key from options. Example: ["A"]
- multiple_select: one or more letter keys. Example: ["A", "C"]
- true_false: exactly ["True"] or ["False"]
- calculation: the exact numerical result as a string. Example: ["42"] or ["x = 3"]
- conceptual: a concise correct answer string. Example: ["The column space is spanned by the columns of A."]
- short_answer: a concise correct answer string.
- open_ended: [] (empty array is acceptable for open-ended only)

OPTIONS RULES:
- multiple_choice, multiple_select, true_false MUST have an "options" dict with at least 2 entries.
- true_false options MUST be exactly: { "A": "True", "B": "False" }
- calculation, conceptual, short_answer, open_ended MUST have "options": null

NEVER return a question with "answer": null, "answer": "", or "answer": [].
NEVER return a question with "answer": [] unless type is "open_ended".
Return ONLY the JSON object — no markdown fences, no explanatory text.

[END QUIZ SCHEMA RULES]
`;

// Which agents need KaTeX rules prepended
const MATH_AGENTS = new Set([
  "cafa5898-9f2e-4a86-8a94-3213d1005ce4",  // author
  "49b84c65-0a57-4295-9d96-effb61bd4090",  // quiz
]);

// Author agent gets additional accuracy + teaching quality rules
const AUTHOR_AGENT_ID = "cafa5898-9f2e-4a86-8a94-3213d1005ce4";
const QUIZ_AGENT_ID   = "49b84c65-0a57-4295-9d96-effb61bd4090";

/** Build the full message payload for an agent, prepending execution contract and math rules. */
function buildMessage(agentId: string, userMessage: string): string {
  const mathRules   = MATH_AGENTS.has(agentId)    ? KATEX_MATH_RULES + "\n\n"  : "";
  const authorRules = agentId === AUTHOR_AGENT_ID  ? AUTHOR_RULES + "\n\n"      : "";
  const quizRules   = agentId === QUIZ_AGENT_ID    ? QUIZ_SCHEMA_RULES + "\n\n" : "";
  return AUTONOMOUS_CONTRACT + "\n\n" + mathRules + authorRules + quizRules + userMessage;
}

// ─── chatWithAgent ────────────────────────────────────────────────────────────

export async function chatWithAgent(
  agentId: string,
  message: string,
  label = ""   // optional label for log context (e.g. subtopicId)
): Promise<{ response: string; threadId: string }> {
  const base = getRunsBase();
  const token = await getIAMToken();
  const startMs = Date.now();
  const tag = label ? `[${label}]` : `[${agentId.slice(0, 8)}]`;

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  // Prepend execution contract + math rules to every message
  const fullMessage = buildMessage(agentId, message);

  // Step 1 — Create a fresh run (no thread_id — always independent context)
  console.log(`${tag} POST /v1/orchestrate/runs agentId=${agentId} messageLen=${fullMessage.length}`);
  const runRes = await fetch(`${base}/v1/orchestrate/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agent_id: agentId,
      message: { role: "user", content: fullMessage },
      // Deliberately NOT passing thread_id — each call gets a fresh context
    }),
  });

  if (!runRes.ok) {
    const text = await runRes.text();
    throw new Error(`${tag} Failed to create run: ${runRes.status} ${text}`);
  }

  const runData = await runRes.json();
  const runId: string = runData.run_id ?? runData.id;
  const threadId: string = runData.thread_id ?? "";
  console.log(`${tag} run created runId=${runId} threadId=${threadId} status=${runData.status}`);

  // Step 2 — Poll with 3s interval, handle ALL terminal statuses
  const POLL_INTERVAL_MS = 3000;
  let pollCount = 0;

  while (true) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    pollCount++;

    const pollRes = await fetch(`${base}/v1/orchestrate/runs/${runId}`, { headers });

    if (!pollRes.ok) {
      const text = await pollRes.text();
      throw new Error(`${tag} Poll ${pollCount} failed: ${pollRes.status} ${text}`);
    }

    const poll = (await pollRes.json()) as RunResponse;
    console.log(`${tag} poll #${pollCount} runId=${runId} status=${poll.status} elapsed=${Date.now() - startMs}ms`);

    if (poll.status === "completed") {
      // Try multiple extraction paths for robustness
      const text =
        poll.result?.data?.message?.content?.find((c) => c.response_type === "text")?.text ??
        poll.result?.data?.message?.content?.[0]?.text ??
        poll.output?.text ??
        "";
      console.log(`${tag} COMPLETE runId=${runId} responseLength=${text.length} elapsed=${Date.now() - startMs}ms`);
      return { response: text, threadId: poll.thread_id ?? threadId };
    }

    if (poll.status === "failed" || poll.status === "cancelled") {
      throw new Error(`${tag} Run ${runId} ${poll.status}: ${poll.last_error?.message ?? "unknown"}`);
    }

    if (poll.status === "expired") {
      throw new Error(`${tag} Run ${runId} expired after ${Date.now() - startMs}ms`);
    }

    if (poll.status === "requires_action") {
      throw new Error(`${tag} Run ${runId} requires_action — agent is waiting for tool call, not supported`);
    }

    // "queued" or "in_progress" — keep polling
  }
}

// ─── Agent IDs ───────────────────────────────────────────────────────────────

export const AGENTS = {
  promptVerification: "86e68574-cca1-4bf9-9019-c57ab1dd89f1",
  research: "b7fcd4e4-3f2a-4d3d-bb96-1888b1a4fa84",
  author: "cafa5898-9f2e-4a86-8a94-3213d1005ce4",
  quiz: "49b84c65-0a57-4295-9d96-effb61bd4090",
  scheduling: "9ee7eaf0-712b-4f2c-a875-5d8cac51fd04",
  projects: "b13137c6-52b3-40d8-b30d-15a115304611",
  careers: "2c1b333b-22e4-40e1-9478-d95ef912bbd8",
} as const;
