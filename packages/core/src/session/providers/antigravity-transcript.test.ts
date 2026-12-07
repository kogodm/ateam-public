import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agyTranscriptPath,
  discoverAgyConversation,
  parseAgyBlocks,
} from './antigravity-transcript';

const ID = '4320b244-98cf-4203-81f6-2a7e382c2cf2';

function line(rec: unknown): string {
  return JSON.stringify(rec);
}

describe('parseAgyBlocks', () => {
  it('projects user text, planner tools, and the following tool output', () => {
    const pending: string[] = [];
    const opts = { pendingToolIds: pending };
    const user = parseAgyBlocks(
      line({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-07T04:12:51Z',
        content: '<USER_REQUEST>\n看一下 README\n</USER_REQUEST>',
      }),
      's',
      0,
      opts,
    );
    const planner = parseAgyBlocks(
      line({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T04:12:52Z',
        thinking: 'need the file',
        output_tokens: 12,
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"/tmp/README.md"', toolSummary: '"Read readme"' },
          },
        ],
      }),
      's',
      1,
      opts,
    );
    const result = parseAgyBlocks(
      line({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-12-07T04:12:53Z',
        content: 'Showing lines 1-2 of 2\n# Hello',
      }),
      's',
      3,
      opts,
    );
    expect(user).toMatchObject([{ role: 'user', text: '看一下 README' }]);
    expect(planner).toMatchObject([
      { kind: 'thinking', text: 'need the file', tokens: 12 },
      {
        kind: 'tool_use',
        toolName: 'Read',
        text: '/tmp/README.md',
        label: 'Read readme',
        toolUseId: 'agy:1:0',
      },
    ]);
    expect(result).toMatchObject([
      { kind: 'tool_result', toolUseId: 'agy:1:0', text: 'Showing lines 1-2 of 2\n# Hello' },
    ]);
  });
});

describe('discoverAgyConversation', () => {
  it('claims the brain dir born after spawn whose workspace is this cwd', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-home-'));
    const cwd = '/work/app';
    const root = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(join(root, 'brain', ID, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(root, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n');
    mkdirSync(join(root, 'cache'), { recursive: true });
    writeFileSync(
      join(root, 'cache', 'conversation_metadata.json'),
      JSON.stringify({
        conversations: {
          [ID]: { summary: { Title: 'Hello', WorkspaceURIs: [`file://${cwd}`] } },
        },
      }),
    );
    const spawnedAt = Date.now() - 500;
    expect(discoverAgyConversation(cwd, spawnedAt, () => false, home)).toBe(ID);
    expect(discoverAgyConversation(cwd, spawnedAt, (id) => id === ID, home)).toBeUndefined();
    expect(discoverAgyConversation('/other', spawnedAt, () => false, home)).toBeUndefined();
    expect(agyTranscriptPath(ID, home)).toBe(
      join(root, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl'),
    );
  });
});
