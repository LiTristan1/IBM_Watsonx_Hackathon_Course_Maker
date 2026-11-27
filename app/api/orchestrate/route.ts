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
  difficulty?: string;
  estimatedMinutes?: number;
  prerequisites?: string[];
  keyPoints?: string[];
  examples?: unknown[];
  misconceptions?: string[];
  applications?: string[];
  authorInstructions?: string[];
  sources?: unknown[];
}

interface Chapter {
  chapterId: string;
  title: string;
  objective?: string;
  subtopics: Subtopic[];
}

interface ResearchJSON {
  courseTitle?: string;
  chapters?: Chapter[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function send(controller: ReadableStreamDefaultController, event: PipelineEvent) {
  controller.enqueue(
    new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
  );
}

/**
 * Try to extract a JSON object from the research agent response.
 * The agent sometimes wraps JSON in prose or markdown code fences.
 */
function extractResearchJSON(raw: string): ResearchJSON | null {
  // Try direct parse first
  try { return JSON.parse(raw) as ResearchJSON; } catch { /* fall through */ }

  // Try extracting from ```json ... ``` block
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) as ResearchJSON; } catch { /* fall through */ }
  }

  // Try extracting the first { ... } block
  const braceStart = raw.indexOf("{");
  const braceEnd = raw.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try { return JSON.parse(raw.slice(braceStart, braceEnd + 1)) as ResearchJSON; } catch { /* fall through */ }
  }

  return null;
}

/** Collect all subtopics across all chapters, tagged with their chapter title. */
function flattenSubtopics(research: ResearchJSON): Array<Subtopic & { chapterTitle: string }> {
  const all: Array<Subtopic & { chapterTitle: string }> = [];
  for (const ch of research.chapters ?? []) {
    for (const st of ch.subtopics ?? []) {
      all.push({ ...st, chapterTitle: ch.title });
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
        const MAX_SUBTOPICS = 10;
        const allSubtopics = researchJSON ? flattenSubtopics(researchJSON).slice(0, MAX_SUBTOPICS) : [];
        const courseTitle = researchJSON?.courseTitle ?? topic;

        // Debug: surface parse result so we can diagnose if research JSON is malformed
        send(controller, {
          type: "result",
          step: "research",
          content: `[DEBUG] parsed ${allSubtopics.length} subtopics from research. courseTitle="${courseTitle}". raw length=${researchRaw.length}`,
        });

        const textbookPages: string[] = [];
        const quizPages: string[] = [];
        const quizPromises: string[] = [];
        const runQuiz = (selectedAgents as string[]).includes("quiz");

        if (allSubtopics.length === 0) {
          // Fallback: research didn't produce structured subtopics — skip authoring gracefully
          send(controller, {
            type: "step", step: "author", status: "error",
            message: "Research agent did not return structured subtopics. Raw output: " + researchRaw.slice(0, 500),
          });
        } else {
          // Process subtopics sequentially: author one at a time, quiz queued for later
          const total = allSubtopics.length;

          send(controller, { type: "subtopic_progress", current: 0, total, label: "Starting…" });
  
            for (let i = 0; i < total; i++) {
              const subtopic = allSubtopics[i];
              const pageNum = textbookPages.length + 1;
              const label = subtopic.subtopicId
                ? `${subtopic.subtopicId}: ${subtopic.title}`
                : subtopic.title;
  
              send(controller, { type: "subtopic_progress", current: i + 1, total, label });
  
              const sp = subtopic;
              const authorPrompt =
                `Write a textbook section for the following subchapter. Course: "${courseTitle}". ` +
                `Chapter: "${sp.chapterTitle}". Subchapter: "${sp.title}". ` +
                `Objective: ${sp.objective ?? ""}. ` +
                `Key points to cover: ${(sp.keyPoints ?? []).join("; ")}. ` +
                `Prerequisites: ${(sp.prerequisites ?? []).join(", ") || "none"}. ` +
                `Examples to include: ${(sp.examples ?? []).map((e: unknown) => typeof e === "string" ? e : JSON.stringify(e)).join("; ") || "none"}. ` +
                `Misconceptions to address: ${(sp.misconceptions ?? []).join("; ") || "none"}. ` +
                `Applications: ${(sp.applications ?? []).join("; ") || "none"}.`;

              let authorContent: string;
              let authorSucceeded = false;
              try {
                const { response } = await chatWithAgent(AGENTS.author, authorPrompt);
                const isRefusal =
                  response.toLowerCase().includes("i can't fulfill") ||
                  response.toLowerCase().includes("i cannot fulfill") ||
                  response.toLowerCase().includes("i'm sorry") ||
                  response.toLowerCase().includes("i'm unable to") ||
                  response.trim().length < 80;
                if (isRefusal) {
                  authorContent = `## ${sp.title}\n\n*(Content generation was skipped)*\n\n[STATUS: INCOMPLETE]`;
                } else {
                  authorContent = response;
                  authorSucceeded = true;
                }
              } catch {
                authorContent = `## ${sp.title}\n\n*(Content generation failed)*\n\n[STATUS: INCOMPLETE]`;
              }

              textbookPages.push(authorContent);

              // Only queue quiz if author actually produced real content
              if (runQuiz && authorSucceeded) {
                quizPromises.push(authorContent);
              }

              send(controller, { type: "subtopic_progress", current: i + 1, total, label: `${label} ✓` });
            }

        }

        // Emit textbook immediately — don't wait for quiz
        const fullTextbook = textbookPages.join("\n\n");
        send(controller, { type: "result", step: "author", content: fullTextbook });
        send(controller, { type: "step", step: "author", status: "done" });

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

        // ── Quiz phase: run after all other agents, with a hard 90s total budget ──
        if (runQuiz && quizPromises.length > 0) {
          send(controller, { type: "step", step: "quiz", status: "running" });
          const QUIZ_BATCH = 2;
          const QUIZ_TIMEOUT_MS = 45_000; // 45s per individual call
          const QUIZ_TOTAL_DEADLINE = Date.now() + 90_000; // 90s hard cap for entire quiz phase

          for (let qi = 0; qi < quizPromises.length; qi += QUIZ_BATCH) {
            if (Date.now() >= QUIZ_TOTAL_DEADLINE) break;
            const batch = quizPromises.slice(qi, qi + QUIZ_BATCH);
            const results = await Promise.all(
              batch.map((content) =>
                Promise.race([
                  chatWithAgent(AGENTS.quiz, content).then(({ response }) => response),
                  new Promise<string>((resolve) => setTimeout(() => resolve(""), QUIZ_TIMEOUT_MS)),
                ]).catch(() => "")
              )
            );
            quizPages.push(...results.filter(Boolean));
          }

          if (quizPages.length > 0) {
            send(controller, { type: "result", step: "quiz", content: quizPages.join("\n\n---\n\n") });
            send(controller, { type: "step", step: "quiz", status: "done" });
          } else {
            send(controller, { type: "step", step: "quiz", status: "error", message: "Quiz generation timed out" });
          }
        } else if (runQuiz) {
          send(controller, { type: "step", step: "quiz", status: "error", message: "No content to quiz" });
        }

        send(controller, { type: "done" });
        controller.close();

      } catch (err) {
        send(controller, {
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
