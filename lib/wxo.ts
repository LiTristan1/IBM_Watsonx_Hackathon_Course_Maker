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
- If information is ambiguous, make reasonable educational assumptions — document them in the output.
- If nonessential information is missing, select appropriate defaults and proceed.
- If an assumption materially affects the output, document it briefly inside the response.
- If execution is genuinely impossible, return a structured error — not a question.
- Return ONLY the required output, nothing else.

[END SYSTEM CONTRACT]
`;

const KATEX_MATH_RULES = `\
[SYSTEM: MATHEMATICAL FORMATTING RULES]
Output is rendered by Streamlit KaTeX. Follow these rules for ALL mathematical content:

1. Inline math → single dollars: The vector $\\mathbf{v}$ has $n$ components.
2. Display/block equations → double dollars on their own lines:
   $$
   \\mathbf{A}\\mathbf{x} = \\mathbf{b}
   $$
3. Matrices and vectors → ALWAYS inside $$ ... $$:
   $$
   \\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}
   $$
4. NEVER place LaTeX commands outside math delimiters.
   WRONG: \\mathbf{C} = ...    RIGHT: $\\mathbf{C}$ = ...
5. NEVER fragment one equation across multiple $$ blocks.
   WRONG: \\mathbf{C}+\\mathbf{D}= $$\\begin{bmatrix} 1+3 & 4+(-1)\\\\ -2+5 & 0+2 \\end{bmatrix}$$ = $$\\begin{bmatrix} 4 & 3\\\\ 3 & 2 \\end{bmatrix}$$
   RIGHT: $$\\mathbf{C}+\\mathbf{D}= \\begin{bmatrix} 1+3 & 4+(-1)\\\\ -2+5 & 0+2 \\end{bmatrix} = \\begin{bmatrix} 4 & 3\\\\ 3 & 2 \\end{bmatrix}$$
6. NEVER place text between two separate $$ blocks — merge them into one block.
7. NEVER write a LaTeX command before a $$ block: WRONG: \\mathbf{C}= $$...$$ RIGHT: $$\\mathbf{C}= ...$$
8. Multiline derivations — ALL steps inside ONE $$ block:
   $$
   \\mathbf{C}+\\mathbf{D}
   = \\begin{bmatrix} 1+3 & 4+(-1)\\\\ -2+5 & 0+2 \\end{bmatrix}
   = \\begin{bmatrix} 4 & 3\\\\ 3 & 2 \\end{bmatrix}
   $$
9. Unicode math symbols (ℝ, α, β, ∑, ∫) are valid — preserve them as-is.
10. Greek letters inside math: $\\alpha$, $\\beta$, $\\gamma$, $\\theta$.
11. Fractions: $\\frac{a}{b}$   Summation: $\\sum_{i=1}^{n}$   Integral: $\\int_a^b f(x)\\,dx$
12. Subscripts and superscripts: $x_i$, $x^2$, $A_{ij}$, $\\mathbb{R}^n$.
13. Row separators in matrices/aligned environments: use \\\\ ONLY — NEVER use \\\\[4pt] or any \\\\[<dimension>] form. KaTeX does not support optional spacing arguments on row separators.
    WRONG: \\\\[4pt]   WRONG: \\\\[2ex]   RIGHT: \\\\

[END MATH RULES]
`;

// Which agents need KaTeX rules prepended
const MATH_AGENTS = new Set([
  "cafa5898-9f2e-4a86-8a94-3213d1005ce4",  // author
  "49b84c65-0a57-4295-9d96-effb61bd4090",  // quiz
]);

/** Build the full message payload for an agent, prepending execution contract and math rules. */
function buildMessage(agentId: string, userMessage: string): string {
  const mathRules = MATH_AGENTS.has(agentId) ? KATEX_MATH_RULES + "\n\n" : "";
  return AUTONOMOUS_CONTRACT + "\n\n" + mathRules + userMessage;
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
