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

  // Step 1 — Create a fresh run (no thread_id — always independent context)
  console.log(`${tag} POST /v1/orchestrate/runs agentId=${agentId}`);
  const runRes = await fetch(`${base}/v1/orchestrate/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agent_id: agentId,
      message: { role: "user", content: message },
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

    // Handle additional terminal statuses that would otherwise loop forever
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
