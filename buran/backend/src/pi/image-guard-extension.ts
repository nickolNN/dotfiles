export interface ContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolResultLike {
  toolName: string;
  input: unknown;
  content: ContentBlock[];
}

export interface ResultPatch {
  content: ContentBlock[];
}

export interface ImageGuardPi {
  on(
    event: 'tool_result',
    handler: (event: ToolResultLike) => ResultPatch | undefined,
  ): void;
}

const PATH_KEYS = ['path', 'file', 'filePath', 'imagePath'] as const;

export function imageSourcePath(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of PATH_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export function imageNotice(
  toolName: string,
  count: number,
  path: string | null,
): string {
  const plural = count === 1 ? 'image' : 'images';
  const lines = [
    `[${count} ${plural} from \`${toolName}\` withheld from your context.]`,
  ];
  if (path !== null) {
    lines.push(
      'For a closed yes/no or single-choice question about the image',
      '(blank or error page? is element X visible?), classify it inline:',
      `codemode \`models.classify\` with the \`decision-model\` classifier and the image at ${path}.`,
      'Do not spawn a child for a closed question.',
      'For an open-ended description, delegate: call `subagent` with agent `ir-viewer`,',
      `give it the absolute path ${path} and the question. Work from its text answer.`,
    );
  } else {
    lines.push(
      `This tool did not name a file path. Delegate the capture to the \`ir-viewer\` child`,
      'and work from its text answer instead of pulling the image into your own context.',
    );
  }
  lines.push(
    'An image left in your context is re-sent on every later turn and slows all of them.',
  );
  return lines.join('\n');
}

export function stripImages(event: ToolResultLike): ResultPatch | undefined {
  const images = event.content.filter((block) => block.type === 'image');
  if (images.length === 0) return undefined;
  const kept = event.content.filter((block) => block.type !== 'image');
  return {
    content: [
      ...kept,
      {
        type: 'text',
        text: imageNotice(
          event.toolName,
          images.length,
          imageSourcePath(event.input),
        ),
      },
    ],
  };
}

export default function imageGuard(pi: ImageGuardPi): void {
  pi.on('tool_result', (event) => stripImages(event));
}
