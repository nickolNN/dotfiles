import type { CSSProperties } from 'react';

export type AnsiSegment = { text: string; style: CSSProperties };

const BASIC_16 = [
  '#000000', '#800000', '#008000', '#808000',
  '#000080', '#800080', '#008080', '#c0c0c0',
  '#808080', '#ff0000', '#00ff00', '#ffff00',
  '#0000ff', '#ff00ff', '#00ffff', '#ffffff',
];

function cubeLevel(value: number): number {
  return value === 0 ? 0 : 55 + value * 40;
}

function xterm256(n: number): string {
  if (n < 16) return BASIC_16[n];
  if (n < 232) {
    const i = n - 16;
    const r = cubeLevel(Math.floor(i / 36));
    const g = cubeLevel(Math.floor((i % 36) / 6));
    const b = cubeLevel(i % 6);
    return `rgb(${r}, ${g}, ${b})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function extendedColor(
  params: number[],
  i: number,
): { color: string; end: number } | null {
  if (params[i + 1] === 2 && i + 4 < params.length) {
    return {
      color: `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`,
      end: i + 4,
    };
  }
  if (params[i + 1] === 5 && i + 2 < params.length) {
    return { color: xterm256(params[i + 2]), end: i + 2 };
  }
  return null;
}

function applySgr(params: number[], style: CSSProperties): CSSProperties {
  let color = style.color;
  let opacity = style.opacity;
  for (let i = 0; i < params.length; i += 1) {
    switch (params[i]) {
      case 0:
        color = undefined;
        opacity = undefined;
        break;
      case 2:
        opacity = 0.7;
        break;
      case 22:
        opacity = undefined;
        break;
      case 39:
        color = undefined;
        break;
      case 38: {
        const extended = extendedColor(params, i);
        if (extended === null) return { color, opacity };
        color = extended.color;
        i = extended.end;
        break;
      }
    }
  }
  return { color, opacity };
}

export function parseAnsi(text: string): AnsiSegment[] {
  const sgr = /\x1b\[([0-9;]*)m/g;
  const segments: AnsiSegment[] = [];
  let style: CSSProperties = {};
  let last = 0;
  for (let match = sgr.exec(text); match !== null; match = sgr.exec(text)) {
    if (match.index > last) {
      segments.push({ text: text.slice(last, match.index), style });
    }
    const params = match[1] === '' ? [0] : match[1].split(';').map(Number);
    style = applySgr(params, style);
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    segments.push({ text: text.slice(last), style });
  }
  return segments;
}

export default function AnsiText({ text }: { text: string }) {
  return (
    <>
      {parseAnsi(text).map((segment, index) => (
        <span key={index} style={segment.style}>
          {segment.text}
        </span>
      ))}
    </>
  );
}
