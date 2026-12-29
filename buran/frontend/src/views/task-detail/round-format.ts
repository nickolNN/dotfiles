export interface RoundQuestion {
  id: string;
  text: string;
  recommendation: string;
}

const QUESTION_MARKER = /❓\s*\*{0,2}Q(\d+)\*{0,2}/g;
const NUMBERED_HEADING = /^\*\*(\d+)[.)]\s+([^\n]+?)\*\*[ \t]*$/gm;
const RECOMMENDATION_MARKER = /➡️?/;

interface RoundMarker {
  id: string;
  start: number;
  end: number;
  heading?: string;
}

function markersOf(body: string): RoundMarker[] | null {
  const canonical = [...body.matchAll(QUESTION_MARKER)];
  if (canonical.length > 0) {
    return canonical.map((marker, i) => ({
      id: `Q${marker[1]}`,
      start: (marker.index ?? 0) + marker[0].length,
      end: canonical[i + 1]?.index ?? body.length,
    }));
  }
  const numbered = [...body.matchAll(NUMBERED_HEADING)];
  if (numbered.length === 0) return null;
  return numbered.map((marker, i) => ({
    id: `Q${marker[1]}`,
    start: (marker.index ?? 0) + marker[0].length,
    end: numbered[i + 1]?.index ?? body.length,
    heading: marker[2],
  }));
}

export function parseRound(body: string): RoundQuestion[] | null {
  const markers = markersOf(body);
  if (!markers) return null;
  return markers.map(({ id, start, end, heading }) => {
    const chunk = body.slice(start, end);
    const rec = chunk.match(RECOMMENDATION_MARKER);
    const recIndex = rec?.index ?? -1;
    const rawText = recIndex >= 0 ? chunk.slice(0, recIndex) : chunk;
    const cleaned = rawText
      .replace(/^[\s\-–—:]+/, "")
      .replace(/\*\*/g, "")
      .trim();
    const text = heading
      ? [heading, cleaned].filter(Boolean).join("\n")
      : cleaned;
    const recommendation =
      recIndex >= 0 ? chunk.slice(recIndex + (rec?.[0].length ?? 0)).trim() : "";
    return { id, text, recommendation };
  });
}

export function roundAnswerValue(
  questions: RoundQuestion[],
  answers: string[],
): string {
  return questions
    .map((q, i) => `${q.id}: ${(answers[i] ?? "").trim()}`)
    .join("\n\n");
}
