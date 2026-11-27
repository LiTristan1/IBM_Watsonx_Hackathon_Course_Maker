/**
 * Splits raw textbook output (from the Author Agent) into pages.
 * Pages are delimited by [PAGE N] ... [END PAGE N] markers.
 * Returns an array of page content strings (markers stripped).
 * Falls back to the whole string as a single page if no markers found.
 */
export function parsePages(raw: string): string[] {
  const pageRegex = /\[PAGE\s+\d+\]([\s\S]*?)\[END PAGE\s+\d+\]/gi;
  const pages: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = pageRegex.exec(raw)) !== null) {
    pages.push(match[1].trim());
  }

  return pages.length > 0 ? pages : [raw.trim()];
}
