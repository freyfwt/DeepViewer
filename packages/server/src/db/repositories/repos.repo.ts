import { nanoid } from 'nanoid';
import { asc, eq } from 'drizzle-orm';
import type { GitHost, WatchedRepo } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { watchedRepos } from '../schema.js';
import { notFoundError } from '../../errors.js';

interface RepoRow {
  id: string;
  host: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  isPrivate: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
}

function toDomain(row: RepoRow): WatchedRepo {
  return {
    id: row.id,
    host: row.host as GitHost,
    owner: row.owner,
    repo: row.repo,
    defaultBranch: row.defaultBranch,
    isPrivate: row.isPrivate,
    lastSyncedAt: row.lastSyncedAt,
    createdAt: row.createdAt,
  };
}

export function listRepos(): WatchedRepo[] {
  const rows = getDb()
    .select()
    .from(watchedRepos)
    .orderBy(asc(watchedRepos.createdAt))
    .all() as RepoRow[];
  return rows.map(toDomain);
}

export function getRepo(id: string): WatchedRepo | null {
  const row = getDb().select().from(watchedRepos).where(eq(watchedRepos.id, id)).get() as
    | RepoRow
    | undefined;
  return row ? toDomain(row) : null;
}

export function getRepoBySlug(host: GitHost, owner: string, repo: string): WatchedRepo | null {
  const row = getDb()
    .select()
    .from(watchedRepos)
    .where(eq(watchedRepos.owner, owner))
    .all()
    .map((r) => r as RepoRow)
    .find((r) => r.host === host && r.repo === repo);
  return row ? toDomain(row) : null;
}

/** 关注仓库（存在则更新 defaultBranch / isPrivate） */
export function addRepo(params: {
  host: GitHost;
  owner: string;
  repo: string;
  defaultBranch: string;
  isPrivate: boolean;
}): WatchedRepo {
  const existing = getRepoBySlug(params.host, params.owner, params.repo);
  if (existing) {
    getDb()
      .update(watchedRepos)
      .set({ defaultBranch: params.defaultBranch, isPrivate: params.isPrivate })
      .where(eq(watchedRepos.id, existing.id))
      .run();
    return getRepo(existing.id)!;
  }
  const id = nanoid();
  getDb()
    .insert(watchedRepos)
    .values({
      id,
      host: params.host,
      owner: params.owner,
      repo: params.repo,
      defaultBranch: params.defaultBranch,
      isPrivate: params.isPrivate,
      lastSyncedAt: null,
      createdAt: new Date().toISOString(),
    })
    .run();
  return getRepo(id)!;
}

export function touchRepoSynced(id: string): void {
  getDb()
    .update(watchedRepos)
    .set({ lastSyncedAt: new Date().toISOString() })
    .where(eq(watchedRepos.id, id))
    .run();
}

/** 移出关注列表（FK 级联清理 PR 及分析记录） */
export function deleteRepo(id: string): void {
  const repo = getRepo(id);
  if (!repo) throw notFoundError('Repository not found');
  getDb().delete(watchedRepos).where(eq(watchedRepos.id, id)).run();
}
