import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import { stepChildAgents, writeChildAgents } from '../src/pi/child-agents';
import { stepAgentEnv } from '../src/pi/rpc-spawn';
import { readPrompt } from '../src/workflow/prompts/loader';

describe('step child agents', () => {
  it('gives every review child a toolset that cannot execute or write', () => {
    for (const agent of stepChildAgents(PipelineStep.review)) {
      if (agent.name === 'viewer') continue;
      const excluded = (agent.excludeTools ?? '').split(',');
      expect(excluded).toContain('bash');
      expect(excluded).toContain('write');
      expect(excluded).toContain('edit');
      expect(excluded).toContain('mcp__chrome_devtools__*');
      expect(excluded).toContain('memory_write');
    }
  });

  it('gives resolve a worker that keeps the full toolset', () => {
    const worker = stepChildAgents(PipelineStep.resolve).find(
      (agent) => agent.name === 'worker',
    );
    expect(worker).toBeDefined();
    expect(worker?.excludeTools).toBeUndefined();
    expect(worker?.tools).toBeUndefined();
  });

  it('offers viewer in every step with read as its only tool', () => {
    for (const step of Object.values(PipelineStep)) {
      const viewer = stepChildAgents(step).find((agent) => agent.name === 'viewer');
      expect(viewer?.tools).toBe('read');
      expect(viewer?.excludeTools).toBeUndefined();
    }
  });

  it('writes the roster where the subagent extension discovers project agents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'child-agents-'));
    try {
      const written = await writeChildAgents(dir, PipelineStep.review);
      expect(written).toBe(join(dir, '.pi', 'agents'));
      const standards = readFileSync(join(written, 'standards.md'), 'utf-8');
      expect(standards).toContain('name: standards');
      expect(standards).toContain('tools: +grep,+find,+ls');
      expect(standards).toContain('excludeTools: bash,powershell,write,edit');
      expect(readFileSync(join(written, 'spec.md'), 'utf-8')).toContain('name: spec');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves no writing worker behind when a later step is read-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'child-agents-seq-'));
    try {
      await writeChildAgents(dir, PipelineStep.resolve);
      expect(readdirSync(join(dir, '.pi', 'agents'))).toContain('worker.md');

      const written = await writeChildAgents(dir, PipelineStep.review);
      const left = readdirSync(written).sort();

      expect(left).toEqual(['spec.md', 'standards.md', 'viewer.md']);
      expect(left).not.toContain('worker.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes step agents to project children so a writing worker is absent from review', () => {
    expect(stepAgentEnv({}).PI_SUBAGENT_SCOPE).toBe('project');
    const reviewNames = stepChildAgents(PipelineStep.review).map((agent) => agent.name);
    expect(reviewNames).not.toContain('worker');
  });

  it('takes child bodies from prompts/ alongside every other prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'child-agents-body-'));
    try {
      const written = await writeChildAgents(dir, PipelineStep.review);
      const rules = readPrompt('child-return-rules.md');
      for (const agent of stepChildAgents(PipelineStep.review)) {
        const body = readPrompt(`child-${agent.name}.md`);
        const file = readFileSync(join(written, `${agent.name}.md`), 'utf-8');
        expect(file).toContain(body);
        expect(file).toContain(rules);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has a prompt file for every child of every step', () => {
    for (const step of Object.values(PipelineStep)) {
      for (const agent of stepChildAgents(step)) {
        expect(readPrompt(`child-${agent.name}.md`).length).toBeGreaterThan(0);
      }
    }
  });
});
