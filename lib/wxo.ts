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
// Base: https://api.{region}.watson-orchestrate.cloud.ibm.com/instances/{instanceId}
// POST /v1/orchestrate/runs  → { agent_id, message: { role, content }, thread_id? }
// GET  /v1/orchestrate/runs/{run_id} → poll until status === "completed"

function getRunsBase(): string {
  const url = process.env.WATSONX_ORCHESTRATE_URL?.replace(/\/$/, "");
  if (!url) throw new Error("WATSONX_ORCHESTRATE_URL is not set");
  // Convert management URL to runs API base:
  // https://api.jp-tok.watson-orchestrate.cloud.ibm.com/instances/{id}  (already correct)
  return url.replace("api.", "api."); // already the right base
}

interface RunResponse {
  id: string;
  thread_id: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "cancelled";
  result?: {
    data?: {
      message?: {
        content?: Array<{ text: string; response_type: string }>;
      };
    };
  };
  last_error?: { message: string } | null;
}

export async function chatWithAgent(
  agentId: string,
  message: string,
  threadId?: string
): Promise<{ response: string; threadId: string }> {
  const base = getRunsBase();
  const token = await getIAMToken();

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  // Step 1 — Create a run
  const runRes = await fetch(`${base}/v1/orchestrate/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agent_id: agentId,
      message: { role: "user", content: message },
      ...(threadId ? { thread_id: threadId } : {}),
    }),
  });

  if (!runRes.ok) {
    const text = await runRes.text();
    throw new Error(`Failed to create run for agent ${agentId}: ${runRes.status} ${text}`);
  }

  const runData = await runRes.json();
  const runId: string = runData.run_id ?? runData.id;
  const returnedThreadId: string = runData.thread_id ?? threadId ?? "";

  // Step 2 — Poll until completed (max 90s, every 2s)
  const POLL_INTERVAL_MS = 2000;
  const TIMEOUT_MS = 90_000;
  const deadline = Date.now() + TIMEOUT_MS;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

    const pollRes = await fetch(`${base}/v1/orchestrate/runs/${runId}`, {
      headers,
    });

    if (!pollRes.ok) {
      const text = await pollRes.text();
      throw new Error(`Failed to poll run ${runId}: ${pollRes.status} ${text}`);
    }

    const poll = (await pollRes.json()) as RunResponse;

    if (poll.status === "completed") {
      const text =
        poll.result?.data?.message?.content?.find((c) => c.response_type === "text")?.text ??
        poll.result?.data?.message?.content?.[0]?.text ??
        "";
      return { response: text, threadId: poll.thread_id ?? returnedThreadId };
    }

    if (poll.status === "failed" || poll.status === "cancelled") {
      throw new Error(
        `Run ${runId} ${poll.status}: ${poll.last_error?.message ?? "unknown error"}`
      );
    }
    // status is "queued" or "in_progress" — keep polling
  }

  throw new Error(`Run ${runId} timed out after ${TIMEOUT_MS / 1000}s`);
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
