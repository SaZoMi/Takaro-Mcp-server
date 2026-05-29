import fs from 'fs';
import path from 'path';
import type { ToolCallRecord } from './stream-parser.js';

const DATA_DIR = path.resolve('data', 'known-issues');
const SINGLE_FILE = path.join(DATA_DIR, 'known-issues.json');

export interface KnownIssue {
  /** 'global' issues apply to every prompt; all others are prompt-specific */
  prompt: string;
  errorMessage: string;
  toolName: string;
  description?: string;
  occurrences: number;
  lastSeen: string;
}

interface IssueFile {
  issues: KnownIssue[];
}

function loadAll(): KnownIssue[] {
  if (!fs.existsSync(SINGLE_FILE)) return [];
  try {
    return (JSON.parse(fs.readFileSync(SINGLE_FILE, 'utf-8')) as IssueFile).issues ?? [];
  } catch {
    return [];
  }
}

function saveAll(issues: KnownIssue[]): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SINGLE_FILE, JSON.stringify({ issues }, null, 2), 'utf-8');
}

/**
 * Return known issues for a specific prompt plus all global issues.
 * Global issues (prompt === 'global') are always included regardless of promptName.
 */
export function loadKnownIssues(promptName: string): KnownIssue[] {
  return loadAll().filter(i => i.prompt === promptName || i.prompt === 'global');
}

/**
 * Persist failed tool calls from a run as known issues for a prompt.
 * Merges with existing entries by (toolName + errorMessage) key, incrementing occurrences.
 */
export function persistKnownIssues(promptName: string, toolCalls: ToolCallRecord[]): void {
  const failedCalls = toolCalls.filter(tc => tc.isError && tc.output);
  if (failedCalls.length === 0) return;

  const all = loadAll();
  const now = new Date().toISOString();

  for (const tc of failedCalls) {
    const msg = tc.output.slice(0, 500).trim();
    if (!msg) continue;

    const match = all.find(
      e => e.prompt === promptName && e.toolName === tc.name && e.errorMessage === msg,
    );
    if (match) {
      match.occurrences++;
      match.lastSeen = now;
    } else {
      all.push({ prompt: promptName, errorMessage: msg, toolName: tc.name, occurrences: 1, lastSeen: now });
    }
  }

  saveAll(all);
}

/** Return every unique non-global prompt name that has recorded issues. */
export function listKnownIssuePrompts(): string[] {
  const prompts = new Set(loadAll().map(i => i.prompt).filter(p => p !== 'global'));
  return [...prompts].sort();
}

export function formatIssuesAsMarkdown(issues: KnownIssue[]): string {
  if (issues.length === 0) return 'No known issues recorded yet.';
  return issues
    .sort((a, b) => b.occurrences - a.occurrences)
    .map(i => {
      const scope = i.prompt === 'global' ? '⚠️ global' : i.prompt;
      const desc = i.description ? `\n  > ${i.description}` : '';
      return `- **[${i.toolName}]** (${scope}, seen ${i.occurrences}x, last: ${i.lastSeen.slice(0, 10)})\n  \`${i.errorMessage.replace(/\n/g, ' ')}\`${desc}`;
    })
    .join('\n');
}
