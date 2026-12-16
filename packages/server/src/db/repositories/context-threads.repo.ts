import { nanoid } from 'nanoid';
import { and, asc, eq } from 'drizzle-orm';
import type {
  ContextDiscussionTargetType,
  ContextThreadMsg,
  SuggestedComment,
} from '@deepviewer/shared';
import { SuggestedCommentSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { contextThreads } from '../schema.js';

interface ContextThreadRow {
  id: string;
  prId: string;
  headSha: string;
  targetType: string;
  targetKey: string;
  role: string;
  content: string;
  suggestedCommentJson: string | null;
  toolTracesJson: string;
  createdAt: string;
}

function parseSuggestedComment(raw: string | null): SuggestedComment | null {
  if (!raw) return null;
  try {
    const parsed = SuggestedCommentSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseToolTraces(raw: string): Array<{ tool: string; summary: string }> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as Array<{ tool: string; summary: string }>) : [];
  } catch {
    return [];
  }
}

function toDomain(row: ContextThreadRow): ContextThreadMsg {
  return {
    id: row.id,
    prId: row.prId,
    headSha: row.headSha,
    targetType: row.targetType === 'explanation' ? 'explanation' : 'file_review',
    targetKey: row.targetKey,
    role: row.role === 'user' ? 'user' : 'assistant',
    content: row.content,
    suggestedComment: parseSuggestedComment(row.suggestedCommentJson),
    toolTraces: parseToolTraces(row.toolTracesJson),
    createdAt: row.createdAt,
  };
}

export function listContextThreads(
  prId: string,
  headSha: string,
  targetType: ContextDiscussionTargetType,
  targetKey: string,
): ContextThreadMsg[] {
  const rows = getDb()
    .select()
    .from(contextThreads)
    .where(
      and(
        eq(contextThreads.prId, prId),
        eq(contextThreads.headSha, headSha),
        eq(contextThreads.targetType, targetType),
        eq(contextThreads.targetKey, targetKey),
      ),
    )
    .orderBy(asc(contextThreads.createdAt))
    .all() as ContextThreadRow[];
  return rows.map(toDomain);
}

export function addContextThreadMsg(input: {
  prId: string;
  headSha: string;
  targetType: ContextDiscussionTargetType;
  targetKey: string;
  role: 'user' | 'assistant';
  content: string;
  suggestedComment?: SuggestedComment | null;
  toolTraces?: Array<{ tool: string; summary: string }>;
}): ContextThreadMsg {
  const id = nanoid();
  const now = new Date().toISOString();
  getDb()
    .insert(contextThreads)
    .values({
      id,
      prId: input.prId,
      headSha: input.headSha,
      targetType: input.targetType,
      targetKey: input.targetKey,
      role: input.role,
      content: input.content,
      suggestedCommentJson: input.suggestedComment ? JSON.stringify(input.suggestedComment) : null,
      toolTracesJson: JSON.stringify(input.toolTraces ?? []),
      createdAt: now,
    })
    .run();
  return {
    id,
    prId: input.prId,
    headSha: input.headSha,
    targetType: input.targetType,
    targetKey: input.targetKey,
    role: input.role,
    content: input.content,
    suggestedComment: input.suggestedComment ?? null,
    toolTraces: input.toolTraces ?? [],
    createdAt: now,
  };
}
