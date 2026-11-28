import { NextRequest } from "next/server";
import { chatWithAgent, AGENTS } from "@/lib/wxo";

export const maxDuration = 800;

// ─── Types ────────────────────────────────────────────────────────────────────

export type PipelineEvent =
  | { type: "step"; step: StepKey; status: "running" | "done" | "error"; message?: string }
  | { type: "subtopic_progress"; current: number; total: number; label: string }
  | { type: "result"; step: StepKey; content: string }
  | { type: "error"; message: string }
  | { type: "done" };

export type StepKey =
  | "verification"
  | "research"
  | "author"
  | "quiz"
  | "scheduling"
  | "projects"
  | "careers";

// ─── Research JSON types ──────────────────────────────────────────────────────

interface Subtopic {
  subtopicId: string;
  title: string;
  chapterTitle?: string;
  objective?: string;
  learningObjective?: string;      // alias used by research agent
  difficulty?: string;
  estimatedMinutes?: number;
  prerequisites?: string[];
  keyPoints?: string[];
  examples?: unknown[];
  exampleSpecification?: string;   // alias used by research agent
  misconceptions?: string[];
  applications?: string[];
  authorInstructions?: string | string[];  // agent may return string or array
  sources?: unknown[];
}

interface Chapter {
  chapterId?: string;
  title?: string;
  chapterTitle?: string;  // research agent uses this key
  objective?: string;
  subtopics: Subtopic[];
}

interface ResearchJSON {
  courseTitle?: string;
  chapters?: Chapter[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const encoder = new TextEncoder();

function send(controller: ReadableStreamDefaultController, event: PipelineEvent) {
  controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
}

function ping(controller: ReadableStreamDefaultController) {
  // SSE comment — keeps the connection alive and forces browser buffer flush
  controller.enqueue(encoder.encode(`: ping\n\n`));
}

/**
 * Try to extract a JSON object from the research agent response.
 * Handles: direct JSON, markdown fences, truncated JSON, Unicode dashes.
 */
function extractResearchJSON(raw: string): ResearchJSON | null {
  // Normalize Unicode dashes/hyphens that break JSON.parse
  const normalized = raw
    .replace(/\u2011/g, "-")   // non-breaking hyphen
    .replace(/\u2012/g, "-")   // figure dash
    .replace(/\u2013/g, "-")   // en dash
    .replace(/\u2014/g, "-")   // em dash
    .replace(/[\u2018\u2019]/g, "'")  // curly single quotes
    .replace(/[\u201C\u201D]/g, '"')  // curly double quotes — break JSON structure
    .replace(/\u00A0/g, " ")   // non-breaking space
    .replace(/\u00B2/g, "2")   // superscript ² → 2
    .replace(/\u00B3/g, "3")   // superscript ³ → 3
    .replace(/\u00B9/g, "1")   // superscript ¹ → 1
    .replace(/[\u2070-\u2079]/g, (c) => String(c.codePointAt(0)! - 0x2070)) // superscript 0-9
    .replace(/[\u2080-\u2089]/g, (c) => String(c.codePointAt(0)! - 0x2080)) // subscript 0-9
    .replace(/\u211D/g, "R")   // ℝ real numbers symbol
    .replace(/\u2115/g, "N")   // ℕ
    .replace(/\u2124/g, "Z")   // ℤ
    .replace(/[\u0080-\u009F]/g, "")  // C1 control characters — always invalid in JSON
    // Strip Markdown bold/italic markers that the research agent leaks into JSON keys/values
    .replace(/\*\*(")/g, "$1") // **"key" → "key"  (bold before opening quote)
    .replace(/("\*\*)/g, '"')  // "key"** → "key"  (bold after closing quote)
    .replace(/\*\*/g, "")      // any remaining ** bold markers
    .replace(/(?<!")\*(?!")/g, ""); // remaining lone * italic markers (not inside strings)

  // Try direct parse first
  try { return JSON.parse(normalized) as ResearchJSON; } catch (e) {
    const msg = String(e);
    console.log(`[RESEARCH PARSE ERROR] ${msg.slice(0, 150)}`);
    // Extract context around the error position
    const posMatch = msg.match(/position (\d+)/);
    if (posMatch) {
      const pos = parseInt(posMatch[1]);
      const ctx = normalized.slice(Math.max(0, pos - 30), pos + 30);
      const charCodes = [...ctx].map(c => c.charCodeAt(0) > 127 ? `[U+${c.charCodeAt(0).toString(16).toUpperCase()}]` : c).join("");
      console.log(`[RESEARCH PARSE CTX pos=${pos}] ${charCodes}`);
    }
    /* fall through */
  }

  // Try extracting from ```json ... ``` block (with or without closing fence)
  const fenceOpen = normalized.search(/```(?:json)?/);
  if (fenceOpen !== -1) {
    const afterFence = normalized.slice(fenceOpen).replace(/^```(?:json)?\s*/, "");
    const fenceClose = afterFence.indexOf("```");
    const fenceContent = fenceClose !== -1 ? afterFence.slice(0, fenceClose) : afterFence;
    try { return JSON.parse(fenceContent.trim()) as ResearchJSON; } catch { /* fall through */ }
  }

  // Try extracting the outermost { ... } block
  const braceStart = normalized.indexOf("{");
  const braceEnd = normalized.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try { return JSON.parse(normalized.slice(braceStart, braceEnd + 1)) as ResearchJSON; } catch { /* fall through */ }
  }

  // Last resort: truncated JSON — scan backwards for a valid closing brace
  if (braceStart !== -1) {
    let depth = 0;
    let lastValidEnd = -1;
    for (let j = braceStart; j < normalized.length; j++) {
      if (normalized[j] === "{") depth++;
      else if (normalized[j] === "}") { depth--; if (depth === 0) lastValidEnd = j; }
    }
    if (lastValidEnd > braceStart) {
      try { return JSON.parse(normalized.slice(braceStart, lastValidEnd + 1)) as ResearchJSON; } catch { /* fall through */ }
    }
  }

  return null;
}

/** Collect all subtopics across all chapters, tagged with their chapter title. */
function flattenSubtopics(research: ResearchJSON): Array<Subtopic & { chapterTitle: string }> {
  const all: Array<Subtopic & { chapterTitle: string }> = [];
  for (const ch of research.chapters ?? []) {
    // Research agent may use "title" or "chapterTitle" for the chapter heading
    const chTitle = ch.title ?? (ch as unknown as Record<string, string>).chapterTitle ?? "";
    for (const st of ch.subtopics ?? []) {
      // subtopicId may be missing — generate one from index
      const stWithId = { ...st, subtopicId: st.subtopicId ?? String(all.length + 1) };
      // Normalize alternate field names the research agent uses
      if (!stWithId.objective && stWithId.learningObjective) {
        stWithId.objective = stWithId.learningObjective;
      }
      if (!stWithId.examples && stWithId.exampleSpecification) {
        stWithId.examples = [stWithId.exampleSpecification];
      }
      if (typeof stWithId.authorInstructions === "string") {
        stWithId.authorInstructions = [stWithId.authorInstructions];
      }
      all.push({ ...stWithId, chapterTitle: chTitle });
    }
  }
  return all;
}

// ─── Route ────────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const { topic, timeCommitment = "8 weeks", selectedAgents = ["quiz", "scheduling", "projects", "careers"] } =
    await req.json();

  if (!topic || typeof topic !== "string") {
    return new Response(JSON.stringify({ error: "topic is required" }), { status: 400 });
  }

  const stream = new ReadableStream({
    async start(controller) {
      // Absolute 10-minute safety timeout — force-closes stream if pipeline hangs
      const safetyTimeout = setTimeout(() => {
        try {
          ping(controller);
          send(controller, { type: "error", message: "Pipeline exceeded 10-minute safety timeout" });
          send(controller, { type: "done" });
          controller.close();
        } catch { /* already closed */ }
      }, 10 * 60 * 1000);

      try {

        // ── Step 1: Verification ─────────────────────────────────────────────
        send(controller, { type: "step", step: "verification", status: "running" });

        // Convert timeCommitment string to weeks number for the verification agent
        const durationWeeks =
          timeCommitment === "2 weeks" ? 2 :
          timeCommitment === "4 weeks" ? 4 :
          timeCommitment === "8 weeks" ? 8 : 4;

        const verificationPayload = JSON.stringify({
          prompt: topic,
          durationWeeks,
          durationOriginal: timeCommitment,
          difficulty: "Beginner",
        });

        const { response: verificationResponse } = await chatWithAgent(
          AGENTS.promptVerification,
          verificationPayload
        );
        send(controller, { type: "result", step: "verification", content: verificationResponse });

        const isRejected =
          verificationResponse.includes('"status": "REJECTED"') ||
          verificationResponse.includes('"status":"REJECTED"') ||
          verificationResponse.includes('"status": "NEEDS_CLARIFICATION"') ||
          verificationResponse.includes('"status":"NEEDS_CLARIFICATION"') ||
          verificationResponse.toLowerCase().includes("i can't fulfill") ||
          verificationResponse.toLowerCase().includes("i cannot fulfill") ||
          verificationResponse.toLowerCase().includes("i'm sorry") ||
          verificationResponse.toLowerCase().includes("i'm unable to");
        if (isRejected) {
          send(controller, { type: "step", step: "verification", status: "error", message: verificationResponse });
          send(controller, { type: "done" });
          controller.close();
          return;
        }
        send(controller, { type: "step", step: "verification", status: "done" });

        // ── Step 2: Research ─────────────────────────────────────────────────
        // Extract sanitized prompt from verification JSON if available
        let researchTopic = topic;
        try {
          const vJson = JSON.parse(verificationResponse.match(/\{[\s\S]*\}/)?.[0] ?? "{}");
          if (vJson.sanitizedPrompt) researchTopic = vJson.sanitizedPrompt;
        } catch { /* use original topic */ }

        send(controller, { type: "step", step: "research", status: "running" });
        const { response: researchRaw } = await chatWithAgent(
          AGENTS.research,
          `Generate a structured course curriculum in JSON for the following topic. Time commitment: ${timeCommitment}.\n\nTopic: ${researchTopic}`
        );
        send(controller, { type: "result", step: "research", content: researchRaw });
        send(controller, { type: "step", step: "research", status: "done" });

        // ── Step 3: Author (per subtopic) ────────────────────────────────────
        send(controller, { type: "step", step: "author", status: "running" });

        const researchJSON = extractResearchJSON(researchRaw);
        const MAX_SUBTOPICS = 5;
        const allSubtopics = researchJSON ? flattenSubtopics(researchJSON).slice(0, MAX_SUBTOPICS) : [];
        const courseTitle = researchJSON?.courseTitle ?? topic;

        // Log what the research agent returned so we can diagnose parse failures
        console.log(`[RESEARCH] parsed=${!!researchJSON} subtopics=${allSubtopics.length} courseTitle="${courseTitle}"`);
        console.log(`[RESEARCH RAW FIRST300] ${researchRaw.slice(0, 300)}`);
        console.log(`[RESEARCH RAW LAST100] ${researchRaw.slice(-100)}`);
        // Log char codes of first suspicious non-ASCII chars to identify encoding issues
        const allNonAscii = [...new Set([...researchRaw].filter(c => c.charCodeAt(0) > 127).map(c => `U+${c.charCodeAt(0).toString(16).toUpperCase()}`))];
        if (allNonAscii.length) console.log(`[RESEARCH NON-ASCII unique] ${allNonAscii.join(", ")}`);
        if (researchJSON) {
          console.log(`[RESEARCH JSON KEYS] ${Object.keys(researchJSON).join(", ")}`);
          const ch = (researchJSON as Record<string, unknown>);
          const chaptersKey = Object.keys(ch).find(k => Array.isArray(ch[k]));
          if (chaptersKey) console.log(`[RESEARCH] array key="${chaptersKey}" length=${(ch[chaptersKey] as unknown[]).length}`);
        }

        const textbookPages: string[] = [];
        const quizPages: string[] = [];
        const quizPromises: string[] = [];
        const runQuiz = (selectedAgents as string[]).includes("quiz");

        if (allSubtopics.length === 0) {
          // Research parse failed — surface raw output to help debug
          send(controller, {
            type: "step", step: "author", status: "error",
            message: `Research parse failed (${allSubtopics.length} subtopics). Keys: ${researchJSON ? Object.keys(researchJSON).join(",") : "null"}. Preview: ${researchRaw.slice(0, 300)}`,
          });
        } else {
          const total = allSubtopics.length;
          send(controller, { type: "subtopic_progress", current: 0, total, label: "Starting…" });

          for (let i = 0; i < total; i++) {
            const subtopic = allSubtopics[i];
            const logId = subtopic.subtopicId ?? String(i + 1);
            const label = subtopic.subtopicId
              ? `${subtopic.subtopicId}: ${subtopic.title}`
              : subtopic.title;

            // Progress fires when invocation STARTS (shows which subtopic is in-flight)
            send(controller, { type: "subtopic_progress", current: i + 1, total, label });

            const authorPrompt =
              `Write a textbook section for the following subchapter. Course: "${courseTitle}". ` +
              `Chapter: "${subtopic.chapterTitle}". Subchapter: "${subtopic.title}". ` +
              `Objective: ${subtopic.objective ?? ""}. ` +
              `Key points to cover: ${(subtopic.keyPoints ?? []).join("; ")}. ` +
              `Prerequisites: ${(subtopic.prerequisites ?? []).join(", ") || "none"}. ` +
              `Examples to include: ${(subtopic.examples ?? []).map((e: unknown) => typeof e === "string" ? e : JSON.stringify(e)).join("; ") || "none"}. ` +
              `Misconceptions to address: ${(subtopic.misconceptions ?? []).join("; ") || "none"}. ` +
              `Applications: ${(subtopic.applications ?? []).join("; ") || "none"}.`;

            ping(controller); // flush browser buffer before long-running call
            console.log(`[AUTHOR START] subtopic=${logId} i=${i}/${total - 1}`);
            const callStart = Date.now();

            let authorContent: string;
            let authorSucceeded = false;
            try {
              const { response } = await chatWithAgent(AGENTS.author, authorPrompt, `author-${logId}`);
              const elapsed = Date.now() - callStart;
              console.log(`[AUTHOR RESPONSE] subtopic=${logId} length=${response.length} elapsed=${elapsed}ms preview="${response.slice(0, 120).replace(/\n/g, " ")}"`);

              const isRefusal =
                response.toLowerCase().includes("i can't fulfill") ||
                response.toLowerCase().includes("i cannot fulfill") ||
                response.toLowerCase().includes("i'm sorry") ||
                response.toLowerCase().includes("i'm unable to") ||
                response.trim().length < 80;

              if (isRefusal) {
                console.log(`[AUTHOR REFUSAL] subtopic=${logId} preview="${response.slice(0, 100)}"`);
                authorContent = `## ${subtopic.title}\n\n*(Content generation was skipped)*\n\n[STATUS: INCOMPLETE]`;
              } else {
                authorContent = response;
                authorSucceeded = true;
              }
            } catch (err) {
              console.error(`[AUTHOR ERROR] subtopic=${logId} error=${String(err)}`);
              authorContent = `## ${subtopic.title}\n\n*(Content generation failed)*\n\n[STATUS: INCOMPLETE]`;
            }

            console.log(`[AUTHOR COMPLETE] subtopic=${logId} succeeded=${authorSucceeded}`);

            textbookPages.push(authorContent);

            // Emit each page immediately as it completes
            send(controller, { type: "result", step: "author", content: textbookPages.join("\n\n") });

            // Only queue quiz for real content
            if (runQuiz && authorSucceeded) {
              quizPromises.push(authorContent);
            }

            // Progress updates to ✓ only AFTER response is received
            send(controller, { type: "subtopic_progress", current: i + 1, total, label: `${label} ✓` });
          }
        }

        // Final textbook emit (only if we have content)
        const fullTextbook = textbookPages.join("\n\n");
        console.log(`[AUTHOR LOOP DONE] textbookPages=${textbookPages.length} fullTextbook.length=${fullTextbook.length}`);
        if (fullTextbook.trim()) {
          send(controller, { type: "result", step: "author", content: fullTextbook });
        }
        send(controller, { type: "step", step: "author", status: textbookPages.length > 0 ? "done" : "error" });

        // ── Step 4: Remaining downstream agents (parallel, excluding quiz) ───
        const textbookSummary =
          researchJSON
            ? `Course: ${courseTitle}\nChapters: ${(researchJSON.chapters ?? []).map((c) => c.title).join(", ")}\n\nContent excerpt:\n${fullTextbook.slice(0, 6000)}`
            : fullTextbook.slice(0, 6000);

        type DownstreamKey = "scheduling" | "projects" | "careers";
        const downstreamMap: Record<DownstreamKey, { agentId: string; prompt: string }> = {
          scheduling: {
            agentId: AGENTS.scheduling,
            prompt: `Create a study schedule for a ${timeCommitment} course based on:\n\n${textbookSummary}`,
          },
          projects: {
            agentId: AGENTS.projects,
            prompt: `Generate hands-on projects for each chapter of the following course:\n\n${textbookSummary}`,
          },
          careers: {
            agentId: AGENTS.careers,
            prompt: `Suggest career paths for someone studying:\n\n${textbookSummary}`,
          },
        };

        const selected = (selectedAgents as string[]).filter(
          (k): k is DownstreamKey => k in downstreamMap
        );

        await Promise.all(
          selected.map(async (key) => {
            send(controller, { type: "step", step: key, status: "running" });
            try {
              const { response } = await chatWithAgent(
                downstreamMap[key].agentId,
                downstreamMap[key].prompt
              );
              send(controller, { type: "result", step: key, content: response });
              send(controller, { type: "step", step: key, status: "done" });
            } catch (err) {
              send(controller, {
                type: "step",
                step: key,
                status: "error",
                message: err instanceof Error ? err.message : String(err),
              });
            }
          })
        );

        // ── Quiz phase: run sequentially after all other agents ──
        if (runQuiz && quizPromises.length > 0) {
          send(controller, { type: "step", step: "quiz", status: "running" });
          for (const content of quizPromises) {
            ping(controller);
            try {
              const { response } = await chatWithAgent(AGENTS.quiz, content);
              if (response.trim()) quizPages.push(response);
            } catch { /* skip failed quiz calls */ }
          }
          if (quizPages.length > 0) {
            send(controller, { type: "result", step: "quiz", content: quizPages.join("\n\n---\n\n") });
            send(controller, { type: "step", step: "quiz", status: "done" });
          } else {
            send(controller, { type: "step", step: "quiz", status: "error", message: "No quiz content generated" });
          }
        } else if (runQuiz) {
          send(controller, { type: "step", step: "quiz", status: "error", message: "No quiz content" });
        }

        clearTimeout(safetyTimeout);
        ping(controller);
        send(controller, { type: "done" });
        controller.close();

      } catch (err) {
        clearTimeout(safetyTimeout);
        try {
          ping(controller);
          send(controller, { type: "error", message: err instanceof Error ? err.message : String(err) });
          send(controller, { type: "done" });
          controller.close();
        } catch { /* already closed */ }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",   // disable nginx/proxy buffering
      "Transfer-Encoding": "chunked",
    },
  });
}
