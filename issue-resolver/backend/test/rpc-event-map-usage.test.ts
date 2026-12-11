import { describe, expect, it } from 'vitest';
import { mapStatelessEvent } from '../src/pi/rpc-event-map';
import type { RpcEvent } from '../src/pi/rpc-events';

const endEvent = (result: unknown): RpcEvent => ({
  type: 'tool_execution_end',
  toolCallId: 'call-1',
  toolName: 'subagent',
  isError: false,
  durationMs: 1200,
  result,
});

describe('nested tool usage in tool_result', () => {
  it('carries the usage a delegating tool returned', () => {
    const mapped = mapStatelessEvent(
      endEvent({
        content: [{ type: 'text', text: 'facts' }],
        usage: {
          input: 100,
          output: 20,
          cacheRead: 30,
          cacheWrite: 4,
          totalTokens: 154,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
        },
      }),
    );
    expect(mapped).toMatchObject({
      type: 'tool_result',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 30,
        cacheWrite: 4,
        totalTokens: 154,
      },
    });
  });

  it('omits usage for an ordinary tool result', () => {
    const mapped = mapStatelessEvent(
      endEvent({ content: [{ type: 'text', text: '/workspace' }] }),
    );
    expect(mapped).toMatchObject({ type: 'tool_result' });
    expect(mapped).not.toHaveProperty('usage');
  });

  it('omits usage when the payload has no token counts', () => {
    const mapped = mapStatelessEvent(endEvent({ usage: { cost: { total: 1 } } }));
    expect(mapped).not.toHaveProperty('usage');
  });

  it('tolerates a non-object result', () => {
    expect(mapStatelessEvent(endEvent('plain text'))).not.toHaveProperty('usage');
    expect(mapStatelessEvent(endEvent(null))).not.toHaveProperty('usage');
  });

  it('marks a half-readable count malformed instead of folding it to zero', () => {
    const mapped = mapStatelessEvent(
      endEvent({ usage: { input: 'many', output: 20, totalTokens: 154 } }),
    );
    expect(mapped).not.toHaveProperty('usage');
    expect(mapped).toMatchObject({ type: 'tool_result', usageMalformed: true });
  });

  it('marks a malformed optional counter malformed rather than dropping it', () => {
    const mapped = mapStatelessEvent(
      endEvent({ usage: { input: 100, output: 20, totalTokens: 'lots' } }),
    );
    expect(mapped).not.toHaveProperty('usage');
    expect(mapped).toMatchObject({ usageMalformed: true });
  });

  it('treats an absent optional counter as zero, not as malformed', () => {
    const mapped = mapStatelessEvent(endEvent({ usage: { input: 100, output: 20 } }));
    expect(mapped).toMatchObject({
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    });
    expect(mapped).not.toHaveProperty('usageMalformed');
  });

  it('keeps absent usage distinct from malformed usage', () => {
    const absent = mapStatelessEvent(endEvent({ content: [] }));
    expect(absent).not.toHaveProperty('usageMalformed');
  });
});
