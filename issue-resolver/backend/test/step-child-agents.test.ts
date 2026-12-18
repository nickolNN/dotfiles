import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import {
  childAgentId,
  childRosterDirFor,
  stepChildAgents,
  stepChildAllow,
  writeChildRoster,
} from '../src/pi/child-agents';
import { readPrompt } from '../src/workflow/prompts/loader';

const ALL_IDS = ['ir-recon', 'ir-spec', 'ir-standards', 'ir-viewer', 'ir-worker'];

describe('step child agents', () => {
  it('gives every review child a toolset that cannot execute or write', () => {
    for (const agent of stepChildAgents(PipelineStep.review)) {
      if (agent.name === 'viewer') continue;
      const excluded = (agent.excludeTools ?? '').split(',');
      expect(excluded).toContain('bash');
      expect(excluded).toContain('write');
      expect(excluded).toContain('edit');
      expect(excluded).toContain('mcp__chrome_devtools__*');
      expect(excluded).toContain('memory_*');
    }
  });

  it('gives resolve a worker that keeps the full toolset minus shared memory', () => {
    const worker = stepChildAgents(PipelineStep.resolve).find(
      (agent) => agent.name === 'worker',
    );
    expect(worker).toBeDefined();
    expect(worker?.excludeTools).toBe('memory_*');
    expect(worker?.tools).toBeUndefined();
  });

  it('offers viewer in every step with read as its only tool', () => {
    for (const step of Object.values(PipelineStep)) {
      const viewer = stepChildAgents(step).find((agent) => agent.name === 'viewer');
      expect(viewer?.tools).toBe('read');
      expect(viewer?.excludeTools).toBeUndefined();
    }
  });

  it('prefixes every child id so it cannot collide with an operator agent', () => {
    for (const step of Object.values(PipelineStep)) {
      for (const agent of stepChildAgents(step)) {
        expect(childAgentId(agent.name)).toBe(`ir-${agent.name}`);
      }
    }
  });

  it('writes one shared roster outside any task folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'child-roster-'));
    try {
      const written = await writeChildRoster(root);

      expect(written).toBe(childRosterDirFor(root));
      expect(written).toBe(join(root, '.child-roster'));
      expect(readdirSync(written).sort()).toEqual(ALL_IDS.map((id) => `${id}.md`));
      expect(existsSync(join(root, '.pi'))).toBe(false);

      const standards = readFileSync(join(written, 'ir-standards.md'), 'utf-8');
      expect(standards).toContain('name: ir-standards');
      expect(standards).toContain('tools: "+grep,+find,+ls"');
      expect(standards).toContain('excludeTools: "bash,powershell,write,edit');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is idempotent and drops a child that no longer exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'child-roster-idem-'));
    try {
      const dir = await writeChildRoster(root);
      const before = readFileSync(join(dir, 'ir-viewer.md'), 'utf-8');
      writeFileSync(join(dir, 'ir-retired.md'), 'stale', 'utf-8');

      await writeChildRoster(root);

      expect(readFileSync(join(dir, 'ir-viewer.md'), 'utf-8')).toBe(before);
      expect(readdirSync(dir).sort()).toEqual(ALL_IDS.map((id) => `${id}.md`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes child bodies from prompts/ alongside every other prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'child-roster-body-'));
    try {
      const dir = await writeChildRoster(root);
      const rules = readPrompt('child-return-rules.md');
      for (const id of ALL_IDS) {
        const name = id.replace(/^ir-/, '');
        const file = readFileSync(join(dir, `${id}.md`), 'utf-8');
        expect(file).toContain(readPrompt(`child-${name}.md`));
        expect(file).toContain(rules);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('has a prompt file for every child of every step', () => {
    for (const step of Object.values(PipelineStep)) {
      for (const agent of stepChildAgents(step)) {
        expect(readPrompt(`child-${agent.name}.md`).length).toBeGreaterThan(0);
      }
    }
  });

  it('gives the driving rules to the children whose tools allow a browser', async () => {
    const root = mkdtempSync(join(tmpdir(), 'child-roster-driving-'));
    try {
      const dir = await writeChildRoster(root);
      const worker = readFileSync(join(dir, 'ir-worker.md'), 'utf-8');
      expect(worker).toContain('Driving a page');
      expect(worker).toContain('ONE `bash` call');
      for (const id of ALL_IDS.filter((id) => id !== 'ir-worker')) {
        expect(readFileSync(join(dir, `${id}.md`), 'utf-8')).not.toContain(
          'Driving a page',
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('stepChildAllow', () => {
  it('names exactly the children of its step, prefixed', () => {
    expect(stepChildAllow(PipelineStep.resolve)).toBe('ir-viewer,ir-worker');
    expect(stepChildAllow(PipelineStep.review)).toBe('ir-viewer,ir-standards,ir-spec');
    expect(stepChildAllow(PipelineStep.refine)).toBe('ir-viewer,ir-recon');
  });

  it('keeps a writing worker out of a read-only step', () => {
    const readOnly = [
      PipelineStep.review,
      PipelineStep.refine,
      PipelineStep.pr,
      PipelineStep.manager,
    ];
    for (const step of readOnly) {
      expect(stepChildAllow(step).split(',')).not.toContain('ir-worker');
    }
  });

  it('allows viewer in every step', () => {
    for (const step of Object.values(PipelineStep)) {
      expect(stepChildAllow(step).split(',')).toContain('ir-viewer');
    }
  });
});