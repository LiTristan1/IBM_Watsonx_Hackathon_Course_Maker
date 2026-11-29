import { NextRequest } from "next/server";
import { chatWithAgent, AGENTS } from "@/lib/wxo";

export const maxDuration = 800;

// ─── Types ────────────────────────────────────────────────────────────────────

export type PipelineEvent =
  | { type: "step"; step: StepKey; status: "running" | "done" | "error"; message?: string }
  | { type: "subtopic_progress"; current: number; total: number; label: string }
  | { type: "result"; step: StepKey; content: string }
  | { type: "diagnostic"; agent: string; stage: string; message: string }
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
  weeks?: Chapter[];      // research agent sometimes uses "weeks" instead of "chapters"
  modules?: Chapter[];    // additional alias seen in some responses
}

// ─── Quiz JSON types (canonical schema) ──────────────────────────────────────

export interface QuizQuestion {
  type: "multiple_choice" | "multiple_select" | "true_false" | "open_ended" | string;
  prompt: string;
  /** Options: dict {"A": "text"} or list ["A. text", …] or null for open_ended */
  options: Record<string, string> | null;
  /** Answer keys — empty for open_ended */
  answer: string[];
  explanation?: string;
  hint?: string;
  difficulty?: string;
  points?: number;
  tags?: string[];
}

export interface QuizBlock {
  subchapter_id?: string | null;
  title: string;
  questions: QuizQuestion[];
  /** Validation issues found during normalization */
  _warnings?: string[];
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

// ─── Diagnostic logging ───────────────────────────────────────────────────────

function logRaw(agent: string, label: string, raw: string) {
  const preview = raw.slice(0, 400).replace(/\n/g, "↵");
  console.log(`[${agent}][${label}] length=${raw.length} preview="${preview}"`);

  // Log unique non-ASCII code points to detect encoding issues
  const nonAscii = [...new Set(
    [...raw]
      .filter(c => c.charCodeAt(0) > 127)
      .map(c => `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}(${c})`)
  )];
  if (nonAscii.length > 0) {
    console.log(`[${agent}][${label}] non-ASCII(${nonAscii.length}): ${nonAscii.slice(0, 30).join(" ")}`);
  }
}

function logParseError(agent: string, err: unknown, raw: string) {
  const msg = String(err);
  console.error(`[${agent}][PARSE ERROR] ${msg.slice(0, 200)}`);
  // Show context around error position when available
  const posMatch = msg.match(/position (\d+)/);
  if (posMatch) {
    const pos = parseInt(posMatch[1]);
    const ctx = [...raw.slice(Math.max(0, pos - 40), pos + 40)]
      .map(c => c.charCodeAt(0) > 127 ? `[U+${c.charCodeAt(0).toString(16).toUpperCase()}]` : c)
      .join("");
    console.error(`[${agent}][PARSE CTX pos=${pos}] ${ctx}`);
  }
}

// ─── Response validation ─────────────────────────────────────────────────────

/**
 * Detect whether an agent response is a conversational non-deliverable instead of
 * the expected task output.
 *
 * Rules:
 *  - Length < 80 chars is too short to be a real deliverable.
 *  - Explicit refusal phrases → invalid.
 *  - Response starts with clarification-seeking phrases → invalid.
 *  - Response starts with plan-announcement phrases → invalid (plan ≠ deliverable).
 *  - Response starts with conversational filler → invalid.
 *
 *  NOTE: We do NOT use the mere presence of "?" as a signal — educational
 *  content (quiz questions, reflection prompts) legitimately contains questions.
 */
function detectConversationalResponse(response: string): string | null {
  const r = response.trim();

  if (r.length < 80) {
    return `Response too short (${r.length} chars) — likely incomplete`;
  }

  const lower = r.toLowerCase();

  // ── 1. Explicit refusal / apology phrases ───────────────────────────────
  // These are only checked at the very START of the full response (not inside it),
  // because educational content can legitimately contain "I'm sorry" mid-sentence.
  const refusalPhrases = [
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
  ];
  for (const phrase of refusalPhrases) {
    if (lower.startsWith(phrase) || lower.startsWith("as an ai, " + phrase)) {
      return `Response appears to be a refusal: starts with "${phrase}"`;
    }
  }

  // ── 2. First-line opener checks ──────────────────────────────────────────
  // Find the first meaningful line (> 10 chars, not a Markdown heading).
  // A Markdown heading (## ...) is structural content — never flag it.
  const firstMeaningfulLine = r.split(/\n/).find(l => {
    const t = l.trim();
    return t.length > 10 && !t.startsWith("#");
  })?.trim().toLowerCase() ?? "";

  // Plan-announcement openers: agent describes what it will do instead of doing it.
  // Only match at the START of the first meaningful non-heading line.
  const planOpeners = [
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
  ];

  // Conversational filler openers — only match at start of first meaningful line.
  const fillerOpeners = [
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
  ];

  // Clarification-seeking openers that are ONLY conversational when they START the
  // first meaningful line.  "Before we dive in" at the start of a paragraph is a
  // non-deliverable; "before we" mid-sentence in educational prose is legitimate.
  const clarificationOpeners = [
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
  ];

  // All opener checks use startsWith only — never substring match to avoid
  // false positives when phrases appear in the middle of educational prose.
  for (const opener of [...planOpeners, ...fillerOpeners, ...clarificationOpeners]) {
    if (firstMeaningfulLine.startsWith(opener)) {
      return `Response starts with non-deliverable phrase: "${firstMeaningfulLine.slice(0, 100)}"`;
    }
  }

  // ── 3. Plan-only body detection ──────────────────────────────────────────
  // Detect responses composed entirely of "I will…" / "I'll…" bullet lines with
  // no actual deliverable content (no headings, no code, no JSON, no math).
  const lines = r.split(/\n/).filter(l => l.trim().length > 0);
  const hasStructuralContent = lines.some(l => {
    const t = l.trim();
    return t.startsWith("#") ||
           t.startsWith("```") ||
           t.startsWith("{") ||
           t.startsWith("|") ||
           t.match(/^\d+\.\s+\S/) !== null ||
           t.includes("$$") ||
           t.includes("$\\") ||
           t.includes('"title"') ||
           t.includes('"questions"') ||
           t.includes('"chapters"');
  });
  const planLineCount = lines.filter(l => {
    const t = l.trim().toLowerCase();
    return t.startsWith("i will ") ||
           t.startsWith("i'll ") ||
           t.startsWith("i would ") ||
           t.startsWith("- i will ") ||
           t.startsWith("- i'll ") ||
           t.match(/^step\s*\d+\s*[—:-]/i) !== null;  // "Step 1 —/: Gather" but not "Step 1: ..." in real content
  }).length;

  if (!hasStructuralContent && planLineCount > 2 && planLineCount >= lines.length * 0.6) {
    return `Response appears to be a plan (${planLineCount}/${lines.length} plan lines) with no actual deliverable content`;
  }

  return null; // valid
}

/**
 * Call chatWithAgent with automatic retry on conversational/invalid responses.
 * On retry, appends explicit validation feedback to the original message.
 */
async function chatWithValidation(
  agentId: string,
  message: string,
  label: string,
  maxRetries = 2,
): Promise<string> {
  let attempt = 0;
  let lastReason = "";

  while (attempt <= maxRetries) {
    const retryNote = attempt === 0 ? "" :
      `\n\n[VALIDATION FEEDBACK — attempt ${attempt + 1}/${maxRetries + 1}]\n` +
      `Your previous response was rejected because: ${lastReason}\n` +
      `You MUST complete the assigned task immediately without asking questions.\n` +
      `Return the required output directly with no conversational text.\n`;

    const { response } = await chatWithAgent(agentId, message + retryNote, label);

    const reason = detectConversationalResponse(response);
    if (reason === null) {
      if (attempt > 0) {
        console.log(`[${label || agentId.slice(0, 8)}] retry ${attempt} succeeded`);
      }
      return response;
    }

    console.warn(`[${label || agentId.slice(0, 8)}] attempt ${attempt + 1} invalid: ${reason}`);
    lastReason = reason;
    attempt++;
  }

  // All retries exhausted — throw so the caller can handle it
  throw new Error(`Agent ${agentId} gave conversational responses after ${maxRetries + 1} attempts. Last reason: ${lastReason}`);
}

// ─── Research JSON extractor ──────────────────────────────────────────────────

/**
 * Try to extract a JSON object from the research agent response.
 *
 * IMPORTANT: We ONLY normalize characters that actually break JSON parsing
 * (curly quotes that corrupt string delimiters, C1 control codes).
 * We do NOT replace Unicode math symbols (ℝ, ², subscripts, Greek letters)
 * — those are valid content that must flow through to the frontend intact.
 */
function extractResearchJSON(raw: string): ResearchJSON | null {
  logRaw("research", "raw", raw);

  // Only fix characters that structurally break JSON.parse:
  //   - Curly quotes that replace " around keys/values
  //   - C1 control chars (U+0080-U+009F) which are always invalid in JSON text
  //   - Non-breaking hyphen in numeric values (not in math content)
  const normalized = raw
    .replace(/[\u201C\u201D]/g, '"')   // curly double quotes → straight (breaks JSON structure)
    .replace(/[\u2018\u2019]/g, "'")   // curly single quotes → straight
    .replace(/[\u0080-\u009F]/g, "")   // C1 control characters — invalid in JSON
    .replace(/\u00A0/g, " ");          // non-breaking space in structural positions

  // Strip Markdown bold/italic markers leaked around JSON keys by some LLMs
  // Only strip when immediately adjacent to quote chars, to avoid touching math content
  const stripped = normalized
    .replace(/\*\*(?=")/g, "")   // **"key" → "key"
    .replace(/(?<=")\*\*/g, "")  // "key"** → "key"
    .replace(/(?<=[:,\[{]\s*)\*\*/g, "")  // **: "value" → "value"
    .replace(/\*\*(?=\s*[,\]}])/g, "");   // "value"** → "value"

  // Attempt 1: direct parse
  try { return JSON.parse(stripped) as ResearchJSON; } catch (e) {
    logParseError("research", e, stripped);
  }

  // Attempt 2: extract from ```json ... ``` fence
  const fenceMatch = stripped.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/);
  if (fenceMatch) {
    try { return JSON.parse(fenceMatch[1].trim()) as ResearchJSON; } catch { /* fall through */ }
  }

  // Attempt 3: extract outermost { ... } block
  const braceStart = stripped.indexOf("{");
  const braceEnd = stripped.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try { return JSON.parse(stripped.slice(braceStart, braceEnd + 1)) as ResearchJSON; } catch { /* fall through */ }
  }

  // Attempt 4: truncated JSON — scan for last complete top-level object
  if (braceStart !== -1) {
    let depth = 0;
    let lastValidEnd = -1;
    for (let j = braceStart; j < stripped.length; j++) {
      if (stripped[j] === "{") depth++;
      else if (stripped[j] === "}") { depth--; if (depth === 0) lastValidEnd = j; }
    }
    if (lastValidEnd > braceStart) {
      try { return JSON.parse(stripped.slice(braceStart, lastValidEnd + 1)) as ResearchJSON; } catch { /* fall through */ }
    }
  }

  console.error("[research][PARSE FAILED] all extraction attempts exhausted");
  return null;
}

/**
 * Collect all subtopics across all chapters, tagged with their chapter title.
 *
 * The research agent inconsistently uses different top-level array keys:
 *   - "chapters"  (canonical)
 *   - "weeks"     (seen when agent structures by week)
 *   - "modules"   (occasionally used)
 * We try each in priority order and use the first non-empty one.
 */
function flattenSubtopics(research: ResearchJSON): Array<Subtopic & { chapterTitle: string }> {
  // Pick whichever array key is present and non-empty
  const rawObj = research as unknown as Record<string, unknown>;
  const chapters: Chapter[] =
    (Array.isArray(research.chapters) && research.chapters.length > 0 ? research.chapters : null) ??
    (Array.isArray(research.weeks)    && research.weeks.length    > 0 ? research.weeks    : null) ??
    (Array.isArray(research.modules)  && research.modules.length  > 0 ? research.modules  : null) ??
    // Last resort: scan every array-valued key on the root object
    (() => {
      for (const key of Object.keys(rawObj)) {
        const val = rawObj[key];
        if (Array.isArray(val) && val.length > 0 && typeof (val[0] as Record<string, unknown>)?.subtopics !== "undefined") {
          console.log(`[research] using fallback array key="${key}" length=${val.length}`);
          return val as Chapter[];
        }
      }
      return [];
    })();

  const all: Array<Subtopic & { chapterTitle: string }> = [];
  for (const ch of chapters) {
    // Research agent may use "title" or "chapterTitle" for the chapter heading
    const chRaw = ch as unknown as Record<string, unknown>;
    const chTitle =
      (typeof ch.title === "string" && ch.title) ||
      (typeof ch.chapterTitle === "string" && ch.chapterTitle) ||
      (typeof chRaw.chapterTitle === "string" && chRaw.chapterTitle as string) ||
      "";

    for (const st of ch.subtopics ?? []) {
      // subtopicId may be missing — generate one from index
      const stWithId = { ...st, subtopicId: st.subtopicId ?? String(all.length + 1) };
      // Normalize alternate field names the research agent uses
      const stRaw = stWithId as unknown as Record<string, unknown>;
      if (!stWithId.objective) {
        // learningObjective / learningObjectives (singular or plural)
        stWithId.objective =
          (typeof stWithId.learningObjective === "string" ? stWithId.learningObjective : undefined) ??
          (typeof stRaw.learningObjectives === "string" ? stRaw.learningObjectives as string : undefined);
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

// ─── LaTeX validator ─────────────────────────────────────────────────────────

/**
 * Validate LaTeX structure in a markdown textbook section.
 *
 * Returns an array of human-readable error strings.
 * An empty array means the content passed all checks.
 *
 * Checks performed:
 *   1. Balanced $$ block delimiters (even count).
 *   2. No unclosed \begin{env} without matching \end{env}.
 *   3. No bare \\ outside any math block (single backslash row separator is KaTeX-fatal).
 *   4. No \\[<dim>] row-spacing args (KaTeX displays "[4pt]" literally).
 *   5. No \( or \) delimiters (not supported by KaTeX in Streamlit).
 *   6. No \[ or \] delimiters outside of a \begin context (should be $$).
 */
function validateLatex(content: string): string[] {
  const errors: string[] = [];

  // ── 1. Balanced $$ delimiters ────────────────────────────────────────────
  const ddCount = (content.match(/\$\$/g) ?? []).length;
  if (ddCount % 2 !== 0) {
    errors.push(`Unbalanced $$ delimiters: found ${ddCount} (must be even)`);
  }

  // ── 2. Unmatched \begin{env} / \end{env} ─────────────────────────────────
  const begins = [...content.matchAll(/\\begin\{([^}]+)\}/g)].map(m => m[1]);
  const ends   = [...content.matchAll(/\\end\{([^}]+)\}/g)].map(m => m[1]);

  // Count per environment name
  const beginCount: Record<string, number> = {};
  const endCount:   Record<string, number> = {};
  for (const e of begins) beginCount[e] = (beginCount[e] ?? 0) + 1;
  for (const e of ends)   endCount[e]   = (endCount[e]   ?? 0) + 1;
  for (const env of new Set([...Object.keys(beginCount), ...Object.keys(endCount)])) {
    const b = beginCount[env] ?? 0;
    const en = endCount[env] ?? 0;
    if (b !== en) {
      errors.push(`Unmatched \\begin{${env}} / \\end{${env}}: ${b} opens vs ${en} closes`);
    }
  }

  // ── 3. \\[<dim>] row-spacing args ────────────────────────────────────────
  if (/\\\\(\[\d)/g.test(content)) {
    errors.push("Contains \\\\[<dim>] row-spacing arg — KaTeX will display it literally (e.g. [4pt])");
  }

  // ── 4. \( or \) delimiters ───────────────────────────────────────────────
  if (/\\\(/.test(content) || /\\\)/.test(content)) {
    errors.push("Contains \\( or \\) delimiters — use $...$ instead");
  }

  // ── 5. \[ or \] outside of \begin context ────────────────────────────────
  // \[ that is NOT part of \begin{array} column spec
  if (/(?<!\\begin\{[^}]*)\\\[(?!\s*\\begin)/.test(content)) {
    errors.push("Contains \\[ delimiter — use $$...$$ instead");
  }

  return errors;
}

// ─── Quiz normalizer ──────────────────────────────────────────────────────────

/**
 * Extract and normalize a quiz JSON block from raw agent text.
 *
 * The quiz agent may return:
 *   - A bare JSON object   { "title": ..., "questions": [...] }
 *   - A ```json ... ``` fenced block containing the above
 *   - options as a dict   { "A": "text", "B": "text" }
 *   - options as a list   ["A. text", "B. text"] or ["A: text"]
 *   - options as null     (open_ended questions)
 *   - answer as a string  "A"  instead of array  ["A"]
 *   - answer as null      (open_ended questions)
 *
 * Returns the normalized QuizBlock, or null if parsing fails entirely.
 * Warnings about schema deviations are attached as _warnings[].
 */
function normalizeQuizBlock(raw: string, blockIndex: number): QuizBlock | null {
  logRaw("quiz", `block[${blockIndex}]`, raw);

  let text = raw.trim();

  // Strip markdown code fence if present
  const fenceMatch = text.match(/^```(?:json)?\s*([\s\S]*?)(?:```\s*)?$/);
  if (fenceMatch) text = fenceMatch[1].trim();

  // Apply only structural JSON fixes (same conservative approach as research parser)
  const fixed = text
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u0080-\u009F]/g, "")
    .replace(/\u00A0/g, " ");

  let raw_obj: Record<string, unknown>;
  try {
    raw_obj = JSON.parse(fixed) as Record<string, unknown>;
  } catch (e) {
    logParseError("quiz", e, fixed);
    // Try brace extraction as fallback
    const start = fixed.indexOf("{");
    const end = fixed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        raw_obj = JSON.parse(fixed.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        console.error(`[quiz][block[${blockIndex}]] all parse attempts failed`);
        return null;
      }
    } else {
      return null;
    }
  }

  const warnings: string[] = [];

  // Extract title
  const title = typeof raw_obj.title === "string"
    ? raw_obj.title
    : `Quiz ${blockIndex + 1}`;

  // Extract questions array
  const rawQuestions = Array.isArray(raw_obj.questions) ? raw_obj.questions : [];
  if (!Array.isArray(raw_obj.questions)) {
    warnings.push(`questions field missing or not an array; got ${typeof raw_obj.questions}`);
  }

  const questions: QuizQuestion[] = rawQuestions.map((q: unknown, qi: number) => {
    if (typeof q !== "object" || q === null) {
      warnings.push(`question[${qi}] is not an object`);
      return null;
    }
    const qobj = q as Record<string, unknown>;

    // prompt
    const prompt = typeof qobj.prompt === "string" ? qobj.prompt : "";
    if (!prompt) warnings.push(`question[${qi}] missing prompt`);

    // type
    const qtype = typeof qobj.type === "string" ? qobj.type : "multiple_choice";

    // Question types that never have multiple-choice options
    const OPTIONLESS_TYPES = new Set([
      "open_ended", "calculation", "conceptual", "short_answer", "essay",
    ]);

    // options normalization
    let options: Record<string, string> | null = null;
    const rawOpts = qobj.options;
    if (rawOpts === null || rawOpts === undefined) {
      if (!OPTIONLESS_TYPES.has(qtype)) {
        warnings.push(`Q${qi} (${qtype}) has no options`);
      }
      options = null;
    } else if (typeof rawOpts === "object" && !Array.isArray(rawOpts)) {
      // Standard dict: { "A": "...", "B": "..." }
      options = Object.fromEntries(
        Object.entries(rawOpts as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])
      );
    } else if (Array.isArray(rawOpts)) {
      // List form: ["A. text", "A: text", "A) text", or bare "text"]
      options = {};
      (rawOpts as unknown[]).forEach((item, idx) => {
        const s = String(item ?? "");
        // Match leading label: "A.", "A:", "A)", "(A)"
        const labelMatch = s.match(/^\(?([A-Za-z])\)?[.:)]\s*/);
        if (labelMatch) {
          options![labelMatch[1].toUpperCase()] = s.slice(labelMatch[0].length);
        } else {
          // No label — use letter by index
          const key = String.fromCharCode(65 + idx);
          options![key] = s;
          warnings.push(`question[${qi}] option[${idx}] had no label; assigned "${key}"`);
        }
      });
    } else {
      warnings.push(`question[${qi}] options has unexpected type: ${typeof rawOpts}`);
      options = null;
    }

    // answer normalization — may be string, array, or null
    let answer: string[] = [];
    const rawAnswer = qobj.answer;
    if (Array.isArray(rawAnswer)) {
      answer = (rawAnswer as unknown[]).map(a => String(a ?? "")).filter(Boolean);
    } else if (typeof rawAnswer === "string" && rawAnswer.trim()) {
      answer = [rawAnswer.trim()];
    } else if (rawAnswer !== null && rawAnswer !== undefined) {
      warnings.push(`question[${qi}] answer has unexpected type: ${typeof rawAnswer}`);
    }
    if (answer.length === 0 && !OPTIONLESS_TYPES.has(qtype)) {
      warnings.push(`question[${qi}] answer is empty for type "${qtype}"`);
    }

    const normalized: QuizQuestion = {
      type: qtype,
      prompt,
      options,
      answer,
      explanation: typeof qobj.explanation === "string" ? qobj.explanation : undefined,
      hint: typeof qobj.hint === "string" ? qobj.hint : undefined,
      difficulty: typeof qobj.difficulty === "string" ? qobj.difficulty : undefined,
      points: typeof qobj.points === "number" ? qobj.points : undefined,
      tags: Array.isArray(qobj.tags)
        ? (qobj.tags as unknown[]).map(t => String(t))
        : undefined,
    };

    return normalized;
  }).filter((q): q is QuizQuestion => q !== null);

  if (warnings.length > 0) {
    console.warn(`[quiz][block[${blockIndex}]] ${warnings.length} warning(s): ${warnings.join(" | ")}`);
  }

  return {
    subchapter_id: typeof raw_obj.subchapter_id === "string" ? raw_obj.subchapter_id : null,
    title,
    questions,
    _warnings: warnings.length > 0 ? warnings : undefined,
  };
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

        const verificationResponse = await chatWithValidation(
          AGENTS.promptVerification,
          verificationPayload,
          "verification",
        );
        logRaw("verification", "response", verificationResponse);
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
        const researchRaw = await chatWithValidation(
          AGENTS.research,
          `Generate a structured course curriculum in JSON for the following topic. Time commitment: ${timeCommitment}.\n\nTopic: ${researchTopic}`,
          "research",
        );
        send(controller, { type: "result", step: "research", content: researchRaw });
        send(controller, { type: "step", step: "research", status: "done" });

        // ── Step 3: Author (per subtopic) ────────────────────────────────────
        send(controller, { type: "step", step: "author", status: "running" });

        const researchJSON = extractResearchJSON(researchRaw);
        const MAX_SUBTOPICS = 5;
        const allSubtopics = researchJSON ? flattenSubtopics(researchJSON).slice(0, MAX_SUBTOPICS) : [];
        const courseTitle = researchJSON?.courseTitle ?? topic;

        console.log(`[research] parsed=${!!researchJSON} subtopics=${allSubtopics.length} courseTitle="${courseTitle}"`);
        if (researchJSON) {
          const researchRawObj = researchJSON as unknown as Record<string, unknown>;
          const arrayKey = ["chapters","weeks","modules"].find(k => Array.isArray(researchRawObj[k]) && (researchRawObj[k] as unknown[]).length > 0) ?? "none";
          console.log(`[research] keys=${Object.keys(researchJSON).join(",")} arrayKey="${arrayKey}" length=${Array.isArray(researchRawObj[arrayKey]) ? (researchRawObj[arrayKey] as unknown[]).length : 0}`);
        }

        const textbookPages: string[] = [];
        const quizPromises: string[] = [];
        const runQuiz = (selectedAgents as string[]).includes("quiz");

        if (allSubtopics.length === 0) {
          // Research parse failed — surface error
          const detail = researchJSON
            ? `parsed OK but 0 subtopics — keys: ${Object.keys(researchJSON).join(",")}`
            : `JSON parse failed — preview: ${researchRaw.slice(0, 300)}`;
          send(controller, {
            type: "step", step: "author", status: "error",
            message: `Research produced no subtopics. ${detail}`,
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
            console.log(`[author] START subtopic=${logId} i=${i}/${total - 1}`);
            const callStart = Date.now();

            let authorContent: string;
            let authorSucceeded = false;
            try {
              // chatWithValidation retries up to 2 times if the agent gives a conversational response
              let response = await chatWithValidation(AGENTS.author, authorPrompt, `author-${logId}`);
              const elapsed = Date.now() - callStart;
              logRaw("author", `subtopic=${logId} elapsed=${elapsed}ms`, response);

              // ── LaTeX validation with one bounded regeneration ───────────
              const latexErrors = validateLatex(response);
              if (latexErrors.length > 0) {
                console.warn(`[author] subtopic=${logId} LaTeX validation failed (${latexErrors.length} issue(s)): ${latexErrors.join(" | ")}`);
                const fixPrompt =
                  authorPrompt +
                  `\n\n[LATEX VALIDATION FEEDBACK]\n` +
                  `Your previous response had the following LaTeX formatting issues that will cause broken rendering:\n` +
                  latexErrors.map((e, i) => `${i + 1}. ${e}`).join("\n") +
                  `\n\nRewrite the section from scratch, correcting all these issues. ` +
                  `Follow the Mathematical Formatting Rules exactly. Return the complete section.`;
                try {
                  const retryResponse = await chatWithValidation(AGENTS.author, fixPrompt, `author-${logId}-fix`);
                  const retryErrors = validateLatex(retryResponse);
                  if (retryErrors.length < latexErrors.length) {
                    console.log(`[author] subtopic=${logId} LaTeX retry improved: ${latexErrors.length} -> ${retryErrors.length} issues`);
                    response = retryResponse;
                  } else {
                    console.warn(`[author] subtopic=${logId} LaTeX retry did not improve (${retryErrors.length} issues) — using original`);
                  }
                } catch (retryErr) {
                  console.warn(`[author] subtopic=${logId} LaTeX retry failed: ${String(retryErr)} — using original`);
                }
              }

              authorContent = response;
              authorSucceeded = true;
            } catch (err) {
              console.error(`[author] ERROR subtopic=${logId} error=${String(err)}`);
              authorContent = `## ${subtopic.title}\n\n*(Content generation failed — ${String(err).slice(0, 120)})*\n`;
            }

            console.log(`[author] COMPLETE subtopic=${logId} succeeded=${authorSucceeded}`);

            textbookPages.push(authorContent);

            // Emit each page immediately as it completes
            send(controller, { type: "result", step: "author", content: textbookPages.join("\n\n---\n\n") });

            // Only queue quiz for real content
            if (runQuiz && authorSucceeded) {
              quizPromises.push(authorContent);
            }

            // Progress updates to ✓ only AFTER response is received
            send(controller, { type: "subtopic_progress", current: i + 1, total, label: `${label} ✓` });
          }
        }

        // Final textbook emit (only if we have content)
        const fullTextbook = textbookPages.join("\n\n---\n\n");
        console.log(`[author] DONE pages=${textbookPages.length} chars=${fullTextbook.length}`);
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
              const response = await chatWithValidation(
                downstreamMap[key].agentId,
                downstreamMap[key].prompt,
                key,
              );
              logRaw(key, "response", response);
              send(controller, { type: "result", step: key, content: response });
              send(controller, { type: "step", step: key, status: "done" });
            } catch (err) {
              console.error(`[${key}] agent error: ${String(err)}`);
              send(controller, {
                type: "step",
                step: key,
                status: "error",
                message: err instanceof Error ? err.message : String(err),
              });
            }
          })
        );

        // ── Quiz phase: normalize + re-serialize canonical JSON ──────────────
        if (runQuiz && quizPromises.length > 0) {
          send(controller, { type: "step", step: "quiz", status: "running" });

          const normalizedBlocks: QuizBlock[] = [];

          for (let qi = 0; qi < quizPromises.length; qi++) {
            ping(controller);
            const content = quizPromises[qi];
            let agentResponse: string;

            try {
              agentResponse = await chatWithValidation(AGENTS.quiz, content, `quiz-${qi}`);
            } catch (err) {
              console.error(`[quiz] agent call failed for block ${qi}: ${String(err)}`);
              continue;
            }

            if (!agentResponse.trim()) {
              console.warn(`[quiz] block ${qi} returned empty response`);
              continue;
            }

            const block = normalizeQuizBlock(agentResponse, qi);
            if (block === null) {
              console.error(`[quiz] block ${qi} could not be parsed — sending raw markdown fallback`);
              // Emit the raw text as a fallback block so it isn't silently dropped
              normalizedBlocks.push({
                title: `Quiz ${qi + 1}`,
                questions: [],
                _warnings: [`Failed to parse quiz JSON — raw response shown below:\n\n${agentResponse.slice(0, 800)}`],
              });
            } else {
              normalizedBlocks.push(block);
              console.log(`[quiz] block ${qi} normalized: title="${block.title}" questions=${block.questions.length} warnings=${block._warnings?.length ?? 0}`);
            }
          }

          if (normalizedBlocks.length > 0) {
            // Re-serialize as canonical JSON blocks separated by ---
            const quizContent = normalizedBlocks
              .map(b => JSON.stringify(b, null, 2))
              .join("\n\n---\n\n");
            send(controller, { type: "result", step: "quiz", content: quizContent });
            send(controller, { type: "step", step: "quiz", status: "done" });
          } else {
            send(controller, { type: "step", step: "quiz", status: "error", message: "No quiz content generated" });
          }

        } else if (runQuiz) {
          send(controller, { type: "step", step: "quiz", status: "error", message: "No subtopic content to quiz" });
        }

        clearTimeout(safetyTimeout);
        ping(controller);
        send(controller, { type: "done" });
        controller.close();

      } catch (err) {
        clearTimeout(safetyTimeout);
        console.error(`[pipeline] unhandled error: ${String(err)}`);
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
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",   // disable nginx/proxy buffering
      "Transfer-Encoding": "chunked",
    },
  });
}
