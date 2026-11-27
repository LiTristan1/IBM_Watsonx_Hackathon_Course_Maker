"use client";

import { useState, useRef } from "react";
import type { PipelineEvent, StepKey } from "@/app/api/orchestrate/route";
import TextbookRenderer from "@/components/TextbookRenderer";
import QuizRenderer, { QuizPreviewCard } from "@/components/QuizRenderer";

// ─── Types ────────────────────────────────────────────────────────────────────

type StepStatus = "idle" | "running" | "done" | "error";

interface PipelineState {
  verification: StepStatus;
  research: StepStatus;
  author: StepStatus;
  quiz: StepStatus;
  scheduling: StepStatus;
  projects: StepStatus;
  careers: StepStatus;
}

interface Results {
  verification?: string;
  research?: string;
  author?: string;
  quiz?: string;
  scheduling?: string;
  projects?: string;
  careers?: string;
}

type TabKey = "textbook" | "quiz" | "schedule" | "projects" | "careers";

const INITIAL_PIPELINE: PipelineState = {
  verification: "idle",
  research: "idle",
  author: "idle",
  quiz: "idle",
  scheduling: "idle",
  projects: "idle",
  careers: "idle",
};

// ─── Sub-components ───────────────────────────────────────────────────────────

function StepIcon({ status }: { status: StepStatus }) {
  if (status === "done")
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-indigo-600">
        <svg className="h-3 w-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      </span>
    );
  if (status === "running")
    return (
      <span className="flex h-5 w-5 items-center justify-center">
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-indigo-300 border-t-indigo-600" />
      </span>
    );
  if (status === "error")
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-100">
        <svg className="h-3 w-3 text-red-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </span>
    );
  return <span className="h-5 w-5 rounded-full border-2 border-gray-200" />;
}

function AgentRow({ label, icon, status }: { label: string; icon: React.ReactNode; status: StepStatus }) {
  return (
    <div className={`flex items-center justify-between rounded-lg px-3 py-2 ${status === "running" ? "bg-indigo-50" : "bg-gray-50"}`}>
      <div className="flex items-center gap-2">
        <span className="text-indigo-500">{icon}</span>
        <span className={`text-sm font-medium ${status === "running" ? "text-indigo-700" : "text-gray-700"}`}>{label}</span>
      </div>
      <StepIcon status={status} />
    </div>
  );
}

function ProgressBar({ pipeline }: { pipeline: PipelineState }) {
  const steps: StepKey[] = ["verification", "research", "author", "quiz", "scheduling", "projects", "careers"];
  const done = steps.filter((s) => pipeline[s] === "done").length;
  const pct = Math.round((done / steps.length) * 100);
  return (
    <div className="mt-3">
      <div className="mb-1 flex justify-between text-xs text-gray-500">
        <span>Generating your course…</span>
        <span>{pct}%</span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-gray-200">
        <div
          className="h-full rounded-full bg-indigo-600 transition-all duration-500"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function Home() {
  const [topic, setTopic] = useState("");
  const [timeCommitment, setTimeCommitment] = useState("8 weeks");
  const [pipeline, setPipeline] = useState<PipelineState>(INITIAL_PIPELINE);
  const [results, setResults] = useState<Results>({});
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>("textbook");
  const [activeNav, setActiveNav] = useState("Overview");
  const abortRef = useRef<AbortController | null>(null);

  const [subtopicProgress, setSubtopicProgress] = useState<{ current: number; total: number; label: string } | null>(null);

  async function handleGenerate() {
    if (!topic.trim()) return;
    abortRef.current = new AbortController();
    setGenerating(true);
    setGenerated(false);
    setResults({});
    setPipeline(INITIAL_PIPELINE);

    try {
      const res = await fetch("/api/orchestrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, timeCommitment, selectedAgents: ["quiz", "scheduling", "projects", "careers"] }),
        signal: abortRef.current.signal,
      });

      if (!res.body) throw new Error("No response body");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const event: PipelineEvent = JSON.parse(line.slice(6));
          if (event.type === "step") {
            setPipeline((p) => ({ ...p, [event.step]: event.status }));
            if (event.step === "author" && event.status !== "running") {
              setSubtopicProgress(null);
            }
          } else if (event.type === "subtopic_progress") {
            setSubtopicProgress({ current: event.current, total: event.total, label: event.label });
          } else if (event.type === "result") {
            setResults((r) => ({ ...r, [event.step]: event.content }));
          } else if (event.type === "done") {
            setGenerated(true);
          }
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name !== "AbortError") console.error(err);
    } finally {
      setGenerating(false);
    }
  }

  const navItems = ["Overview", "My courses", "Textbook", "Schedule", "Assessments", "Career explorer", "Settings"];

  const tabs: { key: TabKey; label: string }[] = [
    { key: "textbook", label: "Textbook" },
    { key: "quiz", label: "Quiz" },
    { key: "schedule", label: "Schedule" },
    { key: "projects", label: "Projects" },
    { key: "careers", label: "Careers" },
  ];

  return (
    <div className="min-h-screen bg-gray-50 font-sans">
      {/* ── Header ── */}
      <header className="border-b border-gray-200 bg-white px-6 py-3">
        <div className="mx-auto flex max-w-screen-xl items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600">
              <svg className="h-5 w-5 text-white" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" stroke="white" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <span className="text-lg font-bold text-gray-900">AI Course Maker</span>
            <span className="ml-2 hidden border-l border-gray-200 pl-4 text-sm text-gray-500 md:block">
              An agentic learning platform that turns your goals into a complete, personalized course.
            </span>
          </div>
          <nav className="hidden items-center gap-1 text-sm text-gray-600 md:flex">
            {["Course Creation", "AI Agents", "Learn", "Practice", "Career"].map((item) => (
              <span key={item} className="cursor-pointer rounded-md px-3 py-1 hover:bg-gray-100">
                {item}
              </span>
            ))}
          </nav>
        </div>
      </header>

      {/* ── Grid ── */}
      <main className="mx-auto grid max-w-screen-xl grid-cols-1 gap-4 p-4 md:grid-cols-2 xl:grid-cols-4">

        {/* ── Panel 1: Course Creation ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">1</span>
            <span className="font-semibold text-gray-800">Course Creation (Input)</span>
          </div>
          <div className="mb-4 flex flex-col items-center gap-2">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-50">
              <svg className="h-8 w-8 text-indigo-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
              </svg>
            </div>
            <h2 className="text-center text-lg font-bold text-gray-900">What do you want to master?</h2>
            <p className="text-center text-sm text-gray-500">Turn your goal into a personalized course.</p>
          </div>
          <textarea
            className="w-full resize-none rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-800 placeholder-gray-400 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            rows={3}
            placeholder="e.g. I want to master linear algebra for machine learning."
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
          />
          <div className="mt-3 mb-4">
            <p className="mb-2 text-xs font-medium text-gray-500">Time commitment</p>
            <div className="flex gap-2">
              {["2 weeks", "4 weeks", "8 weeks"].map((w) => (
                <button
                  key={w}
                  onClick={() => setTimeCommitment(w)}
                  className={`flex-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
                    timeCommitment === w
                      ? "border-indigo-600 bg-indigo-600 text-white"
                      : "border-gray-200 bg-white text-gray-600 hover:border-indigo-300"
                  }`}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>
          <button
            onClick={handleGenerate}
            disabled={generating || !topic.trim()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 3l14 9-14 9V3z" />
            </svg>
            {generating ? "Generating…" : "Generate my course"}
          </button>
        </div>

        {/* ── Panel 2: Agent Orchestration ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">2</span>
            <span className="font-semibold text-gray-800">Agent Orchestration (Generation)</span>
          </div>
          <div className="mb-4 flex items-center gap-3 rounded-xl bg-indigo-50 p-3">
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-indigo-100">
              <svg className="h-5 w-5 text-indigo-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
              </svg>
            </div>
            <div>
              <p className="text-sm font-semibold text-indigo-800">AI agents building your learning experience</p>
              <p className="text-xs text-indigo-600">A team of specialized agents works together.</p>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <AgentRow
              label="Safety Agent"
              status={pipeline.verification}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.955 11.955 0 003 12c0 5.592 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
                </svg>
              }
            />
            <AgentRow
              label="Research Agent"
              status={pipeline.research}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 15.803a7.5 7.5 0 0010.607 0z" />
                </svg>
              }
            />
            <div>
              <AgentRow
                label="Author Agent"
                status={pipeline.author}
                icon={
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z" />
                  </svg>
                }
              />
              {subtopicProgress && pipeline.author === "running" && (
                <div className="mt-1 ml-3 rounded-lg bg-indigo-50 px-3 py-1.5">
                  <div className="mb-1 flex justify-between text-[10px] text-indigo-600">
                    <span className="truncate max-w-[160px]">{subtopicProgress.label}</span>
                    <span className="ml-2 flex-shrink-0 tabular-nums">{subtopicProgress.current}/{subtopicProgress.total}</span>
                  </div>
                  <div className="h-1 w-full overflow-hidden rounded-full bg-indigo-100">
                    <div
                      className="h-full rounded-full bg-indigo-500 transition-all duration-300"
                      style={{ width: `${Math.round((subtopicProgress.current / subtopicProgress.total) * 100)}%` }}
                    />
                  </div>
                  <p className="mt-1 text-[9px] text-indigo-400">Each subtopic takes ~30–90s via WXO — please wait…</p>
                </div>
              )}
            </div>
            <AgentRow
              label="Scheduler Agent"
              status={pipeline.scheduling}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5" />
                </svg>
              }
            />
            <AgentRow
              label="Quiz Agent"
              status={pipeline.quiz}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827v.75M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9 5.25h.008v.008H12v-.008z" />
                </svg>
              }
            />
            <AgentRow
              label="Project Agent"
              status={pipeline.projects}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z" />
                </svg>
              }
            />
            <AgentRow
              label="Career Agent"
              status={pipeline.careers}
              icon={
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 14.15v4.25c0 1.094-.787 2.036-1.872 2.18-2.087.277-4.216.42-6.378.42s-4.291-.143-6.378-.42c-1.085-.144-1.872-1.086-1.872-2.18v-4.25m16.5 0a2.18 2.18 0 00.75-1.661V8.706c0-1.081-.768-2.015-1.837-2.175a48.114 48.114 0 00-3.413-.387m4.5 8.006c-.194.165-.42.295-.673.38A23.978 23.978 0 0112 15.75c-2.648 0-5.195-.429-7.577-1.22a2.016 2.016 0 01-.673-.38m0 0A2.18 2.18 0 013 12.489V8.706c0-1.081.768-2.015 1.837-2.175a48.111 48.111 0 013.413-.387m7.5 0V5.25A2.25 2.25 0 0013.5 3h-3a2.25 2.25 0 00-2.25 2.25v.894m7.5 0a48.667 48.667 0 00-7.5 0" />
                </svg>
              }
            />
          </div>
          {(generating || generated) && <ProgressBar pipeline={pipeline} />}
        </div>

        {/* ── Panel 3: Learning Dashboard ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">3</span>
            <span className="font-semibold text-gray-800">Main Learning Dashboard</span>
          </div>
          {!generated ? (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gray-100">
                <svg className="h-7 w-7 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
                </svg>
              </div>
              <p className="text-sm text-gray-400">Your course will appear here after generation.</p>
            </div>
          ) : (
            <>
              <h3 className="mb-1 text-xl font-bold text-gray-900">Your learning journey</h3>
              <p className="mb-4 text-sm text-gray-500">A personalized course to reach your goal.</p>
              <div className="mb-4 grid grid-cols-3 gap-2 text-center">
                {[
                  { icon: "📚", value: "0%", label: "Progress" },
                  { icon: "⚡", value: "0 days", label: "Streak" },
                  { icon: "🎯", value: "—", label: "Quiz avg" },
                ].map((stat) => (
                  <div key={stat.label} className="rounded-xl bg-gray-50 py-2">
                    <div className="text-lg">{stat.icon}</div>
                    <div className="text-sm font-bold text-gray-900">{stat.value}</div>
                    <div className="text-xs text-gray-500">{stat.label}</div>
                  </div>
                ))}
              </div>
              <div className="mb-4 rounded-xl border border-gray-100 bg-gray-50 p-3">
                <div className="mb-1 flex items-center gap-2">
                  <svg className="h-4 w-4 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 18L9 11.25l4.306 4.307a11.95 11.95 0 015.814-5.519l2.74-1.22m0 0l-5.94-2.28m5.94 2.28l-2.28 5.941" />
                  </svg>
                  <span className="text-sm font-semibold text-gray-800">{topic}</span>
                </div>
                <p className="mb-2 text-xs text-gray-500">Chapter 1 of —</p>
                <div className="h-2 w-full overflow-hidden rounded-full bg-gray-200">
                  <div className="h-full w-0 rounded-full bg-indigo-600" />
                </div>
              </div>
              <button className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700">
                <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M5 3l14 9-14 9V3z" />
                </svg>
                Continue learning
              </button>
            </>
          )}
        </div>

        {/* ── Panel 4: Interactive Textbook ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">4</span>
            <span className="font-semibold text-gray-800">Interactive Textbook</span>
          </div>
          {!results.author ? (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gray-100">
                <svg className="h-7 w-7 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
                </svg>
              </div>
              <p className="text-sm text-gray-400">Textbook will appear after the Author Agent completes.</p>
            </div>
          ) : (
            <>
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-gray-800">
                  <svg className="h-4 w-4 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
                  </svg>
                  {topic || "Your Course"}
                </div>
                <span className="rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-gray-600">Chapter 1 ▾</span>
              </div>
              <div className="mb-3 max-h-56 overflow-y-auto">
                <TextbookRenderer content={results.author!} />
              </div>
              <div className="flex gap-2">
                {[
                  { icon: "📖", label: "Read" },
                  { icon: "🎯", label: "Practice" },
                  { icon: "💡", label: "Explain" },
                ].map((btn) => (
                  <button
                    key={btn.label}
                    className="flex flex-1 items-center justify-center gap-1 rounded-xl border border-gray-200 py-2 text-xs font-medium text-gray-700 hover:bg-indigo-50 hover:border-indigo-200 hover:text-indigo-700"
                  >
                    <span>{btn.icon}</span> {btn.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {/* ── Panel 5: Adaptive Schedule ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">5</span>
            <span className="font-semibold text-gray-800">Adaptive Schedule</span>
          </div>
          <p className="mb-3 text-xs text-gray-500">A personalized plan that adapts to your progress.</p>
          {!results.scheduling ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <StepIcon status={pipeline.scheduling} />
              <p className="text-xs text-gray-400">
                {pipeline.scheduling === "running" ? "Generating schedule…" : "Schedule will appear here."}
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                {["Week 1", "Week 2", "Week 3", "Week 4"].map((week, i) => (
                  <div key={week} className={`flex items-center justify-between rounded-lg px-3 py-2 ${i === 2 ? "bg-indigo-50" : "bg-gray-50"}`}>
                    <span className="text-xs font-semibold text-gray-600 w-14">{week}</span>
                    <span className="flex-1 text-xs text-gray-700 ml-2 truncate">
                      {results.scheduling?.split("\n")[i * 3] || `Week ${i + 1} content`}
                    </span>
                    {i < 2 ? (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-indigo-600 ml-2">
                        <svg className="h-3 w-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      </span>
                    ) : i === 2 ? (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-indigo-600 ml-2">
                        <svg className="h-3 w-3 text-white" fill="currentColor" viewBox="0 0 24 24">
                          <path d="M5 3l14 9-14 9V3z" />
                        </svg>
                      </span>
                    ) : (
                      <span className="h-5 w-5 rounded-full border-2 border-gray-200 ml-2" />
                    )}
                  </div>
                ))}
              </div>
              <div className="mt-3 flex items-center gap-1 text-xs text-gray-400">
                <svg className="h-3 w-3 text-indigo-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
                </svg>
                Adapts automatically as you learn.
              </div>
            </>
          )}
        </div>

        {/* ── Panel 6: Quiz & Assessment ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">6</span>
            <span className="font-semibold text-gray-800">Quiz & Assessment</span>
          </div>
          <p className="mb-3 text-xs text-gray-500">Check your understanding and build mastery.</p>
          {!results.quiz ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <StepIcon status={pipeline.quiz} />
              <p className="text-xs text-gray-400">
                {pipeline.quiz === "running" ? "Generating quiz…" : "Quiz will appear here."}
              </p>
            </div>
          ) : (
            <QuizPreviewCard content={results.quiz} />
          )}
        </div>

        {/* ── Panel 7: Career Discovery ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">7</span>
            <span className="font-semibold text-gray-800">Career Discovery</span>
          </div>
          <p className="mb-3 text-xs text-gray-500">Turn what you learn into career opportunities.</p>
          {!results.careers ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <StepIcon status={pipeline.careers} />
              <p className="text-xs text-gray-400">
                {pipeline.careers === "running" ? "Discovering careers…" : "Career suggestions will appear here."}
              </p>
            </div>
          ) : (
            <>
              <div className="mb-3 flex items-center gap-3 rounded-xl bg-indigo-50 p-3">
                <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-indigo-100">
                  <svg className="h-5 w-5 text-indigo-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.59 14.37a6 6 0 01-5.84 7.38v-4.8m5.84-2.58a14.98 14.98 0 006.16-12.12A14.98 14.98 0 009.631 8.41m5.96 5.96a14.926 14.926 0 01-5.841 2.58m-.119-8.54a6 6 0 00-7.381 5.84h4.8m2.581-5.84a14.927 14.927 0 00-2.58 5.84m2.699 2.7c-.103.021-.207.041-.311.06a15.09 15.09 0 01-2.448-2.448 14.9 14.9 0 01.06-.312m-2.24 2.39a4.493 4.493 0 00-1.757 4.306 4.493 4.493 0 004.306-1.758M16.5 9a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0z" />
                  </svg>
                </div>
                <div>
                  <p className="text-xs font-semibold text-indigo-800">Turn knowledge into opportunity</p>
                  <p className="text-xs text-indigo-600">Explore careers that match your skills.</p>
                </div>
              </div>
              <div className="flex flex-col divide-y divide-gray-100">
                {["Machine Learning Engineer", "Data Scientist", "Computer Vision Engineer"].map((career) => (
                  <button key={career} className="flex items-center justify-between py-2.5 text-xs text-gray-700 hover:text-indigo-600 text-left">
                    <div className="flex items-center gap-2">
                      <svg className="h-4 w-4 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
                      </svg>
                      {career}
                    </div>
                    <svg className="h-3.5 w-3.5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                    </svg>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {/* ── Panel 8: Navigation & Workspace ── */}
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">8</span>
            <span className="font-semibold text-gray-800">Navigation & Workspace Shell</span>
          </div>
          <p className="mb-3 text-xs text-gray-500">Your central workspace for learning and creating.</p>
          <div className="flex gap-3">
            <nav className="flex flex-col gap-0.5 w-36 flex-shrink-0">
              {navItems.map((item) => (
                <button
                  key={item}
                  onClick={() => setActiveNav(item)}
                  className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-left transition-colors ${
                    activeNav === item
                      ? "bg-indigo-50 text-indigo-700 font-medium"
                      : "text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  {item}
                </button>
              ))}
            </nav>
            <div className="flex flex-1 flex-col items-center justify-between gap-3 rounded-xl bg-indigo-50 p-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-100">
                <svg className="h-6 w-6 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6.429 9.75L2.25 12l4.179 2.25m0-4.5l5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0l4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0l-5.571 3-5.571-3" />
                </svg>
              </div>
              <div className="text-center">
                <p className="text-xs font-semibold text-indigo-800">Welcome back</p>
                <p className="text-[10px] text-indigo-600 mt-0.5">Continue learning, create a new course, or explore your workspace.</p>
              </div>
              <button
                onClick={handleGenerate}
                disabled={generating || !topic.trim()}
                className="flex w-full items-center justify-center gap-1 rounded-lg bg-indigo-600 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                </svg>
                New course
              </button>
            </div>
          </div>
        </div>

      </main>

      {/* ── Full Results Drawer (shown after generation) ── */}
      {generated && (
        <section className="mx-auto max-w-screen-xl px-4 pb-10">
          <div className="rounded-2xl border border-gray-200 bg-white shadow-sm overflow-hidden">
            <div className="flex border-b border-gray-200">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  onClick={() => setActiveTab(tab.key)}
                  className={`flex-1 py-3 text-sm font-medium transition-colors ${
                    activeTab === tab.key
                      ? "border-b-2 border-indigo-600 text-indigo-600"
                      : "text-gray-500 hover:text-gray-700"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="p-6">
              {activeTab === "textbook" && (
                results.author
                  ? <TextbookRenderer content={results.author} fullScroll />
                  : <p className="text-sm text-gray-400">No textbook content yet.</p>
              )}
              {activeTab === "quiz" && (
                results.quiz
                  ? <QuizRenderer content={results.quiz} />
                  : <p className="text-sm text-gray-400">No quiz content yet.</p>
              )}
              {activeTab === "schedule" && (
                results.scheduling
                  ? <TextbookRenderer content={results.scheduling} fullScroll />
                  : <p className="text-sm text-gray-400">No schedule content yet.</p>
              )}
              {activeTab === "projects" && (
                results.projects
                  ? <TextbookRenderer content={results.projects} fullScroll />
                  : <p className="text-sm text-gray-400">No projects content yet.</p>
              )}
              {activeTab === "careers" && (
                results.careers
                  ? <TextbookRenderer content={results.careers} fullScroll />
                  : <p className="text-sm text-gray-400">No careers content yet.</p>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
