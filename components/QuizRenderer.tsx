"use client";

import React, { useState, useMemo } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

interface QuizOption {
  id?: string;    // "A" | "B" | "C" | "D" or index-based
  text: string;
}

interface QuizQuestion {
  question: string;
  type?: string;
  options: QuizOption[];
  /** The correct answer id(s) — may be a string "A", array ["A","C"], or index */
  correct_answer?: string | string[] | number;
  answer?: string | string[] | number;
  explanation?: string;
  hint?: string;
  difficulty?: string;
  points?: number;
  concept_tags?: string[];
  tags?: string[];
}

interface QuizBlock {
  subchapter_id?: string | number;
  title?: string;
  status?: string;
  questions: QuizQuestion[];
}

// ─── Parser ───────────────────────────────────────────────────────────────────

function tryParseJSON(raw: string): unknown | null {
  try { return JSON.parse(raw); } catch { /* fall through */ }
  // Strip markdown fences
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  // Extract first {...} block
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* fall through */ }
  }
  return null;
}

/** Normalize a raw parsed object into a QuizBlock */
function normalizeBlock(raw: unknown): QuizBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  // Find the questions array — may be nested
  let questions: unknown[] = [];
  if (Array.isArray(obj.questions)) questions = obj.questions;
  else if (Array.isArray(obj.quiz)) questions = obj.quiz as unknown[];
  else if (Array.isArray(obj.items)) questions = obj.items as unknown[];
  // If the root itself is an array
  if (Array.isArray(raw)) questions = raw as unknown[];

  if (questions.length === 0) return null;

  const normalized: QuizQuestion[] = questions.map((q) => {
    const qo = (q && typeof q === "object" ? q : {}) as Record<string, unknown>;

    // Options: may be array of strings, array of {id,text}, array of {label,text}, object {A:,B:,C:,D:}
    let opts: QuizOption[] = [];
    const rawOpts = qo.options ?? qo.choices ?? qo.answers ?? qo.answer_choices;
    if (Array.isArray(rawOpts)) {
      opts = (rawOpts as unknown[]).map((o, i) => {
        if (typeof o === "string") return { id: String.fromCharCode(65 + i), text: o };
        if (o && typeof o === "object") {
          const oo = o as Record<string, unknown>;
          const id = String(oo.id ?? oo.label ?? oo.key ?? String.fromCharCode(65 + i));
          const text = String(oo.text ?? oo.value ?? oo.content ?? oo.option ?? "");
          return { id, text };
        }
        return { id: String.fromCharCode(65 + i), text: String(o) };
      });
    } else if (rawOpts && typeof rawOpts === "object") {
      // object form: { "A": "...", "B": "..." }
      opts = Object.entries(rawOpts as Record<string, unknown>).map(([k, v]) => ({
        id: k,
        text: String(v),
      }));
    }

    return {
      question: String(qo.question ?? qo.text ?? qo.stem ?? qo.prompt ?? ""),
      type: qo.type ? String(qo.type) : undefined,
      options: opts,
      correct_answer: (qo.correct_answer ?? qo.correct ?? qo.answer ?? qo.correctAnswer) as string | string[] | number | undefined,
      explanation: qo.explanation ? String(qo.explanation) : undefined,
      hint: qo.hint ? String(qo.hint) : undefined,
      difficulty: qo.difficulty ? String(qo.difficulty) : undefined,
      points: typeof qo.points === "number" ? qo.points : undefined,
      concept_tags: Array.isArray(qo.concept_tags) ? (qo.concept_tags as unknown[]).map(String)
        : Array.isArray(qo.tags) ? (qo.tags as unknown[]).map(String) : undefined,
    };
  });

  return {
    subchapter_id: obj.subchapter_id !== undefined ? String(obj.subchapter_id) : undefined,
    title: obj.title ? String(obj.title) : undefined,
    status: obj.status ? String(obj.status) : undefined,
    questions: normalized,
  };
}

/** Parse the full quiz result string — may be multiple JSON blocks separated by "---" */
export function parseQuizResult(raw: string): QuizBlock[] {
  if (!raw.trim()) return [];

  const blocks: QuizBlock[] = [];

  // Split on --- separator (used by route.ts to join per-subtopic quizzes)
  const segments = raw.split(/\n\s*---\s*\n/);

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const parsed = tryParseJSON(trimmed);
    const block = normalizeBlock(parsed);
    if (block && block.questions.length > 0) blocks.push(block);
  }

  return blocks;
}

/** Returns true if the given option id matches the correct answer */
function isCorrect(optId: string, correct: string | string[] | number | undefined): boolean {
  if (correct === undefined || correct === null) return false;
  if (Array.isArray(correct)) return correct.map((c) => String(c).toUpperCase()).includes(optId.toUpperCase());
  return String(correct).toUpperCase() === optId.toUpperCase();
}

// ─── Single Question Card ─────────────────────────────────────────────────────

function QuestionCard({
  q,
  index,
  total,
  revealed,
  onReveal,
}: {
  q: QuizQuestion;
  index: number;
  total: number;
  revealed: boolean;
  onReveal: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);

  const handleSelect = (id: string) => {
    if (revealed) return;
    setSelected(id);
  };

  const answered = selected !== null;
  const correct = answered ? isCorrect(selected!, q.correct_answer) : false;

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
      {/* Header */}
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700">
            {index + 1}
          </span>
          {q.difficulty && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
              q.difficulty.toLowerCase().includes("easy") || q.difficulty.toLowerCase().includes("found")
                ? "bg-green-50 text-green-700"
                : q.difficulty.toLowerCase().includes("hard") || q.difficulty.toLowerCase().includes("anal")
                ? "bg-red-50 text-red-700"
                : "bg-amber-50 text-amber-700"
            }`}>
              {q.difficulty}
            </span>
          )}
          {q.points !== undefined && (
            <span className="text-[10px] text-gray-400">{q.points} pt{q.points !== 1 ? "s" : ""}</span>
          )}
        </div>
        <span className="flex-shrink-0 text-[10px] text-gray-400">{index + 1} / {total}</span>
      </div>

      {/* Question text */}
      <p className="mb-3 text-sm font-medium leading-relaxed text-gray-800">{q.question}</p>

      {/* Options */}
      {q.options.length > 0 ? (
        <div className="flex flex-col gap-2">
          {q.options.map((opt) => {
            const optId = opt.id ?? "";
            const isSelected = selected === optId;
            const optCorrect = isCorrect(optId, q.correct_answer);

            let cls = "border-gray-200 bg-white text-gray-700 hover:bg-gray-50";
            if (answered || revealed) {
              if (optCorrect) cls = "border-green-400 bg-green-50 text-green-800";
              else if (isSelected && !optCorrect) cls = "border-red-300 bg-red-50 text-red-700";
              else cls = "border-gray-100 bg-gray-50 text-gray-500";
            } else if (isSelected) {
              cls = "border-indigo-400 bg-indigo-50 text-indigo-700";
            }

            return (
              <button
                key={optId}
                onClick={() => handleSelect(optId)}
                disabled={answered || revealed}
                className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs text-left transition-colors disabled:cursor-default ${cls}`}
              >
                <span className={`mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border text-[9px] font-bold ${
                  (answered || revealed) && optCorrect
                    ? "border-green-500 bg-green-500 text-white"
                    : isSelected && !optCorrect && answered
                    ? "border-red-400 bg-red-400 text-white"
                    : isSelected
                    ? "border-indigo-500 bg-indigo-500 text-white"
                    : "border-gray-300"
                }`}>
                  {optId}
                </span>
                <span className="leading-relaxed">{opt.text}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-gray-400 italic">No answer options available.</p>
      )}

      {/* Feedback */}
      {answered && (
        <div className={`mt-3 rounded-lg px-3 py-2 text-xs ${correct ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>
          <span className="font-semibold">{correct ? "✓ Correct!" : "✗ Incorrect."}</span>
          {q.explanation && <span className="ml-1">{q.explanation}</span>}
        </div>
      )}
      {revealed && !answered && q.explanation && (
        <div className="mt-3 rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-800">
          <span className="font-semibold">Answer revealed.</span> {q.explanation}
        </div>
      )}

      {/* Hint */}
      {q.hint && !answered && !revealed && (
        <details className="mt-2">
          <summary className="cursor-pointer text-[10px] text-indigo-500 hover:text-indigo-700">Show hint</summary>
          <p className="mt-1 text-[11px] text-gray-500 italic">{q.hint}</p>
        </details>
      )}

      {/* Tags */}
      {q.concept_tags && q.concept_tags.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {q.concept_tags.map((tag, i) => (
            <span key={i} className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] text-gray-500">{tag}</span>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Full Quiz Renderer ───────────────────────────────────────────────────────

interface QuizRendererProps {
  /** Raw quiz result string from the pipeline — JSON or multi-block JSON separated by --- */
  content: string;
}

export default function QuizRenderer({ content }: QuizRendererProps) {
  const blocks = useMemo(() => parseQuizResult(content), [content]);
  const [revealedAll, setRevealedAll] = useState(false);
  const [activeBlock, setActiveBlock] = useState(0);

  if (blocks.length === 0) {
    return (
      <div className="rounded-xl border border-gray-200 bg-gray-50 p-6 text-center">
        <p className="text-sm text-gray-500">Could not parse quiz content.</p>
        <details className="mt-3 text-left">
          <summary className="cursor-pointer text-xs text-gray-400">Show raw output</summary>
          <pre className="mt-2 max-h-48 overflow-auto rounded bg-gray-100 p-3 text-[10px] text-gray-600 whitespace-pre-wrap">{content}</pre>
        </details>
      </div>
    );
  }

  const block = blocks[activeBlock];
  const totalQ = block.questions.length;

  return (
    <div className="space-y-4">
      {/* Block selector — shown when there are multiple subtopic quizzes */}
      {blocks.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {blocks.map((b, i) => (
            <button
              key={i}
              onClick={() => setActiveBlock(i)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                i === activeBlock
                  ? "bg-indigo-600 text-white"
                  : "bg-gray-100 text-gray-600 hover:bg-gray-200"
              }`}
            >
              {b.title ?? `Quiz ${i + 1}`}
            </button>
          ))}
        </div>
      )}

      {/* Block header */}
      {block.title && (
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-800">{block.title}</h3>
          <span className="text-xs text-gray-400">{totalQ} question{totalQ !== 1 ? "s" : ""}</span>
        </div>
      )}

      {/* Reveal all answers toggle */}
      <div className="flex justify-end">
        <button
          onClick={() => setRevealedAll((v) => !v)}
          className="text-xs text-indigo-500 underline hover:text-indigo-700"
        >
          {revealedAll ? "Hide answers" : "Reveal all answers"}
        </button>
      </div>

      {/* Questions */}
      <div className="space-y-4">
        {block.questions.map((q, i) => (
          <QuestionCard
            key={i}
            q={q}
            index={i}
            total={totalQ}
            revealed={revealedAll}
            onReveal={() => setRevealedAll(true)}
          />
        ))}
      </div>
    </div>
  );
}

// ─── Preview Card (used by Panel 6 on the main page) ─────────────────────────

export function QuizPreviewCard({ content }: { content: string }) {
  const blocks = useMemo(() => parseQuizResult(content), [content]);
  const [selected, setSelected] = useState<string | null>(null);

  if (blocks.length === 0 || blocks[0].questions.length === 0) {
    return <p className="text-xs text-gray-400 italic">No questions available.</p>;
  }

  const q = blocks[0].questions[0];
  const totalQ = blocks.reduce((sum, b) => sum + b.questions.length, 0);
  const answered = selected !== null;
  const correct = answered && isCorrect(selected!, q.correct_answer);

  return (
    <>
      <div className="mb-3">
        <div className="mb-1 flex items-center justify-between text-xs text-gray-500">
          <span>Question 1 of {totalQ}</span>
          {q.difficulty && <span className="capitalize">{q.difficulty}</span>}
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100">
          <div className="h-full rounded-full bg-indigo-600 transition-all" style={{ width: `${(1 / Math.max(totalQ, 1)) * 100}%` }} />
        </div>
      </div>

      <div className="mb-3 rounded-xl bg-gray-50 p-3">
        <p className="text-xs font-semibold text-gray-800 leading-relaxed">{q.question}</p>
      </div>

      <div className="flex flex-col gap-1.5">
        {q.options.slice(0, 4).map((opt) => {
          const optId = opt.id ?? "";
          const isSelected = selected === optId;
          const optCorrect = answered && isCorrect(optId, q.correct_answer);
          let cls = "border-gray-200 bg-white text-gray-700 hover:bg-gray-50";
          if (answered) {
            if (optCorrect) cls = "border-green-400 bg-green-50 text-green-800";
            else if (isSelected) cls = "border-red-300 bg-red-50 text-red-700";
            else cls = "border-gray-100 bg-gray-50 text-gray-400";
          } else if (isSelected) {
            cls = "border-indigo-400 bg-indigo-50 text-indigo-700";
          }
          return (
            <button
              key={optId}
              onClick={() => !answered && setSelected(optId)}
              disabled={answered}
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs text-left transition-colors disabled:cursor-default ${cls}`}
            >
              <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border text-[9px] font-bold ${
                answered && optCorrect ? "border-green-500 bg-green-500 text-white"
                  : isSelected && !optCorrect ? "border-red-400 bg-red-400 text-white"
                  : isSelected ? "border-indigo-500 bg-indigo-500 text-white"
                  : "border-gray-300"
              }`}>
                {optId}
              </span>
              <span className="truncate">{opt.text || `Option ${optId}`}</span>
            </button>
          );
        })}
      </div>

      {answered && (
        <p className={`mt-2 text-xs font-medium ${correct ? "text-green-700" : "text-red-600"}`}>
          {correct ? "✓ Correct!" : "✗ Incorrect."}{q.explanation ? ` ${q.explanation}` : ""}
        </p>
      )}
    </>
  );
}
