/**
 * Normalizes whitespace and typographic punctuation for reliable verbatim
 * matching across PDF line wraps and carry-over comparisons between versions.
 */
export function normalizeForComparison(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Hallucination defense: verifies that the LLM's quoted evidence passage
 * actually appears verbatim in the parsed text of the document version.
 *
 * Checks exact substring first, then whitespace-collapsed substring (so PDF
 * line-wrapping doesn't reject real quotes while altered/fabricated words fail).
 */
export function isEvidenceVerbatim(
  parsedText: string,
  evidence: string | null | undefined
): boolean {
  if (!evidence) return false;
  const trimmedQuote = evidence.trim();
  if (trimmedQuote.length === 0) return false;

  if (parsedText.includes(trimmedQuote)) {
    return true;
  }

  const normalizedDoc = normalizeForComparison(parsedText);
  const normalizedQuote = normalizeForComparison(trimmedQuote);

  return normalizedQuote.length > 0 && normalizedDoc.includes(normalizedQuote);
}

