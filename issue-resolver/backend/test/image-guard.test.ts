import { PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import { stepChildAllow } from '../src/pi/child-agents';
import {
  imageNotice,
  imageSourcePath,
  stripImages,
  type ToolResultLike,
} from '../src/pi/image-guard-extension';
import { imageGuardExtensionPath, sessionArgs } from '../src/pi/rpc-spawn';

function result(overrides: Partial<ToolResultLike> = {}): ToolResultLike {
  return {
    toolName: 'read',
    input: { path: '/workspaces/issue-1/screenshots/report.png' },
    content: [
      { type: 'text', text: 'Read image file report.png' },
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    ],
    ...overrides,
  };
}

describe('image guard', () => {
  it('leaves a result without images untouched', () => {
    expect(
      stripImages(result({ content: [{ type: 'text', text: 'plain' }] })),
    ).toBeUndefined();
  });

  it('replaces the image with a notice naming the file and the viewer child', () => {
    const patch = stripImages(result());
    expect(patch).toBeDefined();
    const types = patch?.content.map((block) => block.type);
    expect(types).toEqual(['text', 'text']);
    const notice = patch?.content[1].text ?? '';
    expect(notice).toContain('/workspaces/issue-1/screenshots/report.png');
    expect(notice).toContain('`ir-viewer`');
    expect(notice).toContain('subagent');
    expect(JSON.stringify(patch)).not.toContain('aGVsbG8=');
  });

  it('names only children every step is allowed to call', () => {
    const notices = [
      imageNotice('read', 1, '/workspaces/issue-1/screenshots/a.png'),
      imageNotice('capture', 2, null),
    ];
    for (const notice of notices) {
      const ids = [...notice.matchAll(/`(ir-[a-z]+)`/g)].map((match) => match[1]);
      expect(ids.length).toBeGreaterThan(0);
      for (const step of Object.values(PipelineStep)) {
        for (const id of ids) {
          expect(stepChildAllow(step).split(',')).toContain(id);
        }
      }
    }
  });

  it('keeps the text the tool produced alongside the image', () => {
    const patch = stripImages(result());
    expect(patch?.content[0].text).toBe('Read image file report.png');
  });

  it('counts every image and drops all of them', () => {
    const patch = stripImages(
      result({
        content: [
          { type: 'image', data: 'one', mimeType: 'image/png' },
          { type: 'image', data: 'two', mimeType: 'image/png' },
        ],
      }),
    );
    expect(patch?.content).toHaveLength(1);
    expect(patch?.content[0].text).toContain('2 images');
    expect(JSON.stringify(patch)).not.toContain('one');
    expect(JSON.stringify(patch)).not.toContain('two');
  });

  it('still strips when the tool named no path', () => {
    const patch = stripImages(
      result({
        toolName: 'mcp__chrome_devtools__screenshot',
        input: {},
        content: [{ type: 'image', data: 'shot', mimeType: 'image/png' }],
      }),
    );
    expect(patch?.content).toHaveLength(1);
    expect(patch?.content[0].text).toContain('viewer');
    expect(patch?.content[0].text).toContain('mcp__chrome_devtools__screenshot');
  });

  it('reads the path from any of the keys tools use for it', () => {
    expect(imageSourcePath({ path: '/a.png' })).toBe('/a.png');
    expect(imageSourcePath({ file: '/b.png' })).toBe('/b.png');
    expect(imageSourcePath({ filePath: '/c.png' })).toBe('/c.png');
    expect(imageSourcePath({ imagePath: '/d.png' })).toBe('/d.png');
    expect(imageSourcePath({ url: 'https://example.com/e.png' })).toBeNull();
    expect(imageSourcePath(undefined)).toBeNull();
    expect(imageSourcePath('not an object')).toBeNull();
  });
});

describe('image guard wiring', () => {
  it('loads the guard into every step session, not only read-only ones', () => {
    const path = imageGuardExtensionPath();
    expect(path).not.toBeNull();
    const args = sessionArgs({});
    expect(args).toContain('--extension');
    expect(args).toContain(path);
  });

  it('keeps the read-only guard alongside it for review', () => {
    const args = sessionArgs({ readOnly: true });
    const extensions = args.filter((_, index) => args[index - 1] === '--extension');
    expect(extensions).toHaveLength(4);
    expect(extensions.some((path) => path.includes('read-only-extension'))).toBe(true);
    expect(extensions.some((path) => path.includes('image-guard-extension'))).toBe(true);
    expect(extensions.some((path) => path.includes('step-result-extension'))).toBe(true);
    expect(extensions.some((path) => path.includes('push-guard-extension'))).toBe(true);
  });
});
