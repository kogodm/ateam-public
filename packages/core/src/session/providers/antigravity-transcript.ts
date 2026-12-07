import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Turn } from '@ateam/contract';

/**
 * Antigravity CLI (`agy`) conversation log, measured on 1.5.25:
 *   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * One JSON object per step: USER_INPUT, PLANNER_RESPONSE (thinking + tool_calls),
 * GENERIC (tool output). The conversation id is agy's own; Ateam discovers it
 * after spawn the same way it discovers a Codex thread.
 *
 * IDE data under ~/.gemini/antigravity/brain uses the same transcript name.
 */

const CAP = 8000;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** brain dir created after we spawned, with a little clock skew */
const SPAWN_SKEW_MS = 2_000;
const SPAWN_MATCH_WINDOW_MS = 120_000;

export interface AgyProjectionOptions {
  /** tool_use ids waiting for the following GENERIC rows, in order */
  pendingToolIds?: string[];
}

export function agyBrainRoots(home = homedir()): string[] {
  return [
    join(home, '.gemini', 'antigravity-cli', 'brain'),
    join(home, '.gemini', 'antigravity', 'brain'),
  ];
}

export function agyTranscriptPath(id: string, home = homedir()): string {
  const rel = join(id, '.system_generated', 'logs', 'transcript.jsonl');
  for (const root of agyBrainRoots(home)) {
    const path = join(root, rel);
    if (existsSync(path)) return path;
  }
  return join(agyBrainRoots(home)[0] ?? '', rel);
}

function cap(s: string): string {
  return s.length > CAP ? `${s.slice(0, CAP)}\n… (truncated)` : s;
}

function unquote(v: unknown): string {
  if (typeof v !== 'string') return v == null ? '' : JSON.stringify(v);
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

function toolLabel(name: string, args: Record<string, unknown>): { toolName: string; text: string; label?: string } {
  const summary = unquote(args.toolSummary);
  const cmd = unquote(args.CommandLine ?? args.command);
  const path = unquote(args.Path ?? args.path);
  switch (name) {
    case 'run_command':
      return { toolName: 'Bash', text: cmd || summary || name, label: summary || undefined };
    case 'read_file':
    case 'view_file':
      return { toolName: 'Read', text: path || summary || name, label: summary || undefined };
    default:
      return {
        toolName: name || 'tool',
        text: cmd || path || summary || JSON.stringify(args),
        label: summary || undefined,
      };
  }
}

function userText(raw: string): string {
  return raw
    .replace(/^\s*<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
    .trim();
}

interface AgyLine {
  step_index?: number;
  type?: string;
  created_at?: string;
  content?: unknown;
  thinking?: unknown;
  output_tokens?: unknown;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
}

/** One transcript.jsonl line → stream turns. Pass the same options object
 *  across a file so GENERIC rows attach to the planner tool calls before them. */
export function parseAgyBlocks(
  line: string,
  sessionId: string,
  nextSeq: number,
  options: AgyProjectionOptions = {},
): Turn[] {
  const raw = line.trim();
  if (!raw || raw[0] !== '{') return [];
  let rec: AgyLine;
  try {
    rec = JSON.parse(raw) as AgyLine;
  } catch {
    return [];
  }
  const at = typeof rec.created_at === 'string' ? rec.created_at : '';
  const step = typeof rec.step_index === 'number' ? rec.step_index : nextSeq;
  const out: Turn[] = [];
  let seq = nextSeq;
  const push = (partial: Omit<Turn, 'seq' | 'sessionId' | 'at'> & { at?: string }): void => {
    const text = partial.text.trim();
    if (!text) return;
    out.push({ ...partial, text: cap(text), seq: seq++, sessionId, at: partial.at ?? at });
  };

  if (rec.type === 'USER_INPUT') {
    push({ role: 'user', text: userText(typeof rec.content === 'string' ? rec.content : ''), kind: 'text' });
    return out;
  }

  if (rec.type === 'PLANNER_RESPONSE') {
    const tokens = typeof rec.output_tokens === 'number' ? rec.output_tokens : undefined;
    if (typeof rec.thinking === 'string' && rec.thinking.trim()) {
      push({
        role: 'assistant',
        text: rec.thinking,
        kind: 'thinking',
        ...(tokens != null ? { tokens } : {}),
      });
    }
    if (typeof rec.content === 'string' && rec.content.trim()) {
      push({ role: 'assistant', text: rec.content, kind: 'text' });
    }
    const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    options.pendingToolIds ??= [];
    // a new planner closes any unmatched calls from the previous one
    options.pendingToolIds.length = 0;
    calls.forEach((call, i) => {
      const args =
        call.args && typeof call.args === 'object' ? call.args : ({} as Record<string, unknown>);
      const shaped = toolLabel(typeof call.name === 'string' ? call.name : 'tool', args);
      const id = `agy:${step}:${i}`;
      options.pendingToolIds?.push(id);
      push({
        role: 'assistant',
        text: shaped.text,
        kind: 'tool_use',
        toolName: shaped.toolName,
        toolUseId: id,
        ...(shaped.label ? { label: shaped.label } : {}),
      });
    });
    return out;
  }

  if (rec.type === 'GENERIC') {
    const id = options.pendingToolIds?.shift();
    push({
      role: 'tool',
      text: typeof rec.content === 'string' ? rec.content : '',
      kind: 'tool_result',
      ...(id ? { toolUseId: id } : {}),
    });
  }
  return out;
}

interface AgyMetaEntry {
  summary?: {
    Title?: string;
    WorkspaceURIs?: string[];
    UpdatedAt?: string;
  };
  last_modified_time?: string;
}

function fileUriPath(uri: string): string | undefined {
  if (!uri.startsWith('file://')) return undefined;
  let path = uri.slice('file://'.length).replace(/[?#].*$/, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep */
  }
  if (!path.startsWith('/')) return undefined;
  return resolve(path);
}

function readMetadata(home: string): Record<string, AgyMetaEntry> {
  const path = join(home, '.gemini', 'antigravity-cli', 'cache', 'conversation_metadata.json');
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > 2_000_000) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const conversations = (parsed as { conversations?: unknown }).conversations;
    if (!conversations || typeof conversations !== 'object' || Array.isArray(conversations))
      return {};
    return conversations as Record<string, AgyMetaEntry>;
  } catch {
    return {};
  }
}

/** Newest unclaimed CLI conversation whose brain dir was born in the spawn
 *  window and whose metadata workspace is this cwd. Two matches stay unresolved. */
export function discoverAgyConversation(
  cwd: string,
  spawnedAtMs: number,
  isClaimed: (id: string) => boolean,
  home = homedir(),
): string | undefined {
  if (!Number.isFinite(spawnedAtMs)) return undefined;
  const absolute = resolve(cwd);
  const meta = readMetadata(home);
  const root = join(home, '.gemini', 'antigravity-cli', 'brain');
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  const hits: string[] = [];
  for (const id of names) {
    if (!ID_RE.test(id)) continue;
    let claimed = true;
    try {
      claimed = isClaimed(id);
    } catch {
      continue;
    }
    if (claimed) continue;
    const transcript = join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
    let born = Number.NaN;
    try {
      born = statSync(join(root, id)).birthtimeMs;
    } catch {
      continue;
    }
    if (!Number.isFinite(born)) continue;
    const delta = born - spawnedAtMs;
    if (delta < -SPAWN_SKEW_MS || delta > SPAWN_MATCH_WINDOW_MS) continue;
    if (!existsSync(transcript)) continue;
    const uris = meta[id]?.summary?.WorkspaceURIs ?? [];
    const workspaces = uris.map(fileUriPath).filter((p): p is string => !!p);
    if (!workspaces.includes(absolute)) continue;
    hits.push(id);
  }
  return hits.length === 1 ? hits[0] : undefined;
}

export function agyTitle(id: string, home = homedir()): string {
  return readMetadata(home)[id]?.summary?.Title?.trim() ?? '';
}

export function agyLastActiveAt(id: string, home = homedir()): string {
  try {
    return new Date(statSync(agyTranscriptPath(id, home)).mtimeMs).toISOString();
  } catch {
    return '';
  }
}

export function agyCreatedAt(id: string, home = homedir()): string {
  try {
    return new Date(statSync(agyTranscriptPath(id, home)).birthtimeMs).toISOString();
  } catch {
    return '';
  }
}

/** Model slug from the newest planner row in the tail of the transcript. */
export function agyModel(id: string, home = homedir()): string {
  const path = agyTranscriptPath(id, home);
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > 8_000_000) return '';
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n').slice(-40);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line?.includes('PLANNER_RESPONSE')) continue;
      try {
        const rec = JSON.parse(line) as { model?: unknown };
        if (typeof rec.model === 'string' && rec.model) return rec.model;
      } catch {
        /* next */
      }
    }
  } catch {
    return '';
  }
  return '';
}
