"use client";

/**
 * TextbookRenderer — renders a single page of textbook markdown content.
 *
 * Handles:
 *  - # / ## / ### headings
 *  - **bold** and *italic* inline
 *  - ```code blocks```
 *  - `inline code`
 *  - | table | rows |
 *  - - / * bullet lists
 *  - > blockquotes
 *  - Blank lines → paragraph breaks
 */

type Segment =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "table"; rows: string[][] }
  | { kind: "list"; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "hr" };

function parseInline(text: string): React.ReactNode {
  // Split on **bold**, *italic*, `code`, preserving delimiters
  const parts = text.split(/(\*\*[\s\S]+?\*\*|\*[\s\S]+?\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**"))
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*"))
      return <em key={i}>{part.slice(1, -1)}</em>;
    if (part.startsWith("`") && part.endsWith("`"))
      return (
        <code key={i} className="rounded bg-indigo-50 px-1 py-0.5 font-mono text-[0.85em] text-indigo-700">
          {part.slice(1, -1)}
        </code>
      );
    return part;
  });
}

function segmentPage(content: string): Segment[] {
  const lines = content.split("\n");
  const segments: Segment[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) { i++; continue; }

    // Horizontal rule
    if (/^---+$/.test(line.trim())) {
      segments.push({ kind: "hr" });
      i++;
      continue;
    }

    // Headings
    const h3 = line.match(/^###\s+(.*)/);
    const h2 = line.match(/^##\s+(.*)/);
    const h1 = line.match(/^#\s+(.*)/);
    if (h3) { segments.push({ kind: "heading", level: 3, text: h3[1] }); i++; continue; }
    if (h2) { segments.push({ kind: "heading", level: 2, text: h2[1] }); i++; continue; }
    if (h1) { segments.push({ kind: "heading", level: 1, text: h1[1] }); i++; continue; }

    // Fenced code block
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // consume closing ```
      segments.push({ kind: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    // Blockquote
    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      segments.push({ kind: "quote", text: quoteLines.join("\n") });
      continue;
    }

    // Table (line contains |)
    if (line.includes("|") && line.trim().startsWith("|")) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim().startsWith("|")) {
        tableLines.push(lines[i]);
        i++;
      }
      // Filter out separator rows (---|---|---)
      const rows = tableLines
        .filter((l) => !/^\|[\s\-:|]+\|$/.test(l.trim()))
        .map((l) =>
          l
            .split("|")
            .slice(1, -1)
            .map((c) => c.trim())
        );
      if (rows.length > 0) segments.push({ kind: "table", rows });
      continue;
    }

    // Bullet list
    if (/^[-*]\s/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s/.test(lines[i])) {
        items.push(lines[i].replace(/^[-*]\s/, ""));
        i++;
      }
      segments.push({ kind: "list", items });
      continue;
    }

    // Paragraph — collect until blank line or block element
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith("#") &&
      !lines[i].startsWith("```") &&
      !lines[i].startsWith(">") &&
      !/^[-*]\s/.test(lines[i]) &&
      !(lines[i].includes("|") && lines[i].trim().startsWith("|")) &&
      !/^---+$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      segments.push({ kind: "paragraph", text: paraLines.join(" ") });
    }
  }

  return segments;
}

// ─── Rendered Segments ───────────────────────────────────────────────────────

function RenderSegment({ seg }: { seg: Segment }) {
  switch (seg.kind) {
    case "heading":
      if (seg.level === 1)
        return <h1 className="mt-4 mb-2 text-xl font-bold text-gray-900">{parseInline(seg.text)}</h1>;
      if (seg.level === 2)
        return <h2 className="mt-3 mb-1.5 text-base font-semibold text-gray-800">{parseInline(seg.text)}</h2>;
      return <h3 className="mt-2 mb-1 text-sm font-semibold text-gray-700">{parseInline(seg.text)}</h3>;

    case "paragraph":
      return <p className="mb-2 text-sm leading-relaxed text-gray-700">{parseInline(seg.text)}</p>;

    case "code":
      return (
        <div className="my-3 overflow-x-auto rounded-xl bg-gray-900">
          {seg.lang && (
            <div className="border-b border-gray-700 px-4 py-1.5 text-xs font-medium text-gray-400">
              {seg.lang}
            </div>
          )}
          <pre className="p-4 text-xs leading-relaxed text-green-300 font-mono whitespace-pre">
            {seg.text}
          </pre>
        </div>
      );

    case "table": {
      const [header, ...body] = seg.rows;
      return (
        <div className="my-3 overflow-x-auto rounded-xl border border-gray-200">
          <table className="w-full text-xs">
            {header && (
              <thead>
                <tr className="bg-indigo-50">
                  {header.map((cell, i) => (
                    <th key={i} className="border-b border-gray-200 px-3 py-2 text-left font-semibold text-indigo-700">
                      {parseInline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {body.map((row, ri) => (
                <tr key={ri} className={ri % 2 === 0 ? "bg-white" : "bg-gray-50"}>
                  {row.map((cell, ci) => (
                    <td key={ci} className="border-b border-gray-100 px-3 py-2 text-gray-700">
                      {parseInline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    case "list":
      return (
        <ul className="my-2 ml-4 list-disc space-y-1">
          {seg.items.map((item, i) => (
            <li key={i} className="text-sm leading-relaxed text-gray-700">
              {parseInline(item)}
            </li>
          ))}
        </ul>
      );

    case "quote":
      return (
        <blockquote className="my-3 border-l-4 border-indigo-300 bg-indigo-50 pl-4 pr-3 py-2 text-sm text-indigo-800 italic rounded-r-xl">
          {seg.text.split("\n").map((line, i) => (
            <p key={i} className="mb-1 last:mb-0">{parseInline(line)}</p>
          ))}
        </blockquote>
      );

    case "hr":
      return <hr className="my-4 border-gray-200" />;
  }
}

// ─── Public Component ─────────────────────────────────────────────────────────

interface TextbookRendererProps {
  content: string;
  /** If true, renders all pages in a scroll view (for the full results drawer). */
  fullScroll?: boolean;
}

import React, { useState } from "react";
import { parsePages } from "@/lib/parseTextbook";

export default function TextbookRenderer({ content, fullScroll = false }: TextbookRendererProps) {
  const pages = parsePages(content);
  const [currentPage, setCurrentPage] = useState(0);

  if (fullScroll) {
    return (
      <div className="space-y-8">
        {pages.map((page, idx) => (
          <div key={idx}>
            {idx > 0 && <hr className="my-6 border-gray-200" />}
            <div className="mb-2 text-xs font-semibold text-indigo-500 uppercase tracking-wide">
              Page {idx + 1}
            </div>
            {segmentPage(page).map((seg, si) => (
              <RenderSegment key={si} seg={seg} />
            ))}
          </div>
        ))}
      </div>
    );
  }

  const page = pages[currentPage] ?? "";
  const segments = segmentPage(page);

  return (
    <div className="flex flex-col h-full">
      {/* Page content */}
      <div className="flex-1 overflow-y-auto">
        {segments.length > 0 ? (
          segments.map((seg, i) => (
            <RenderSegment key={i} seg={seg} />
          ))
        ) : (
          <pre className="whitespace-pre-wrap text-xs text-gray-500 leading-relaxed">{page || content}</pre>
        )}
      </div>

      {/* Page navigation */}
      {pages.length > 1 && (
        <div className="mt-3 flex items-center justify-between border-t border-gray-100 pt-3">
          <button
            onClick={() => setCurrentPage((p) => Math.max(0, p - 1))}
            disabled={currentPage === 0}
            className="flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
          >
            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
            </svg>
            Prev
          </button>
          <span className="text-xs text-gray-500">
            Page {currentPage + 1} of {pages.length}
          </span>
          <button
            onClick={() => setCurrentPage((p) => Math.min(pages.length - 1, p + 1))}
            disabled={currentPage === pages.length - 1}
            className="flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
          >
            Next
            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
