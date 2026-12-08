import { createHash } from 'node:crypto';
import { minimatch } from 'minimatch';
import type { DiffFile, DiffFileStatus, DiffHunk, DiffLine } from '@deepviewer/shared';
import { runGit } from './exec.js';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function sha16(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export interface RawDiffEntry {
  oldBlobSha: string;
  newBlobSha: string;
  status: DiffFileStatus;
  oldPath: string;
  newPath: string;
}

export interface ParseDiffOptions {
  ignorePatterns: string[];
  nonBusinessPatterns: string[];
}

/**
 * 解析 `git diff --raw -z -M --no-abbrev` 输出（-z 避免中文/空格文件名转义问题）。
 */
export function parseRawDiff(rawOutput: string): RawDiffEntry[] {
  const entries: RawDiffEntry[] = [];
  const parts = rawOutput.split('\0');
  let i = 0;
  while (i < parts.length) {
    const token = parts[i]!;
    if (!token.startsWith(':')) {
      i += 1;
      continue;
    }
    const meta = token.slice(1).split(' ');
    // [oldMode, newMode, oldSha, newSha, status]
    if (meta.length < 5) {
      i += 1;
      continue;
    }
    const oldBlobSha = meta[2]!;
    const newBlobSha = meta[3]!;
    const statusCode = meta[4]!;
    const statusLetter = statusCode[0]!;
    i += 1;
    const pathA = parts[i] ?? '';
    i += 1;
    if (statusLetter === 'R' || statusLetter === 'C') {
      const pathB = parts[i] ?? '';
      i += 1;
      entries.push({
        oldBlobSha,
        newBlobSha,
        status: statusLetter === 'R' ? 'renamed' : 'added',
        oldPath: pathA,
        newPath: pathB,
      });
    } else {
      entries.push({
        oldBlobSha,
        newBlobSha,
        status:
          statusLetter === 'A' ? 'added' : statusLetter === 'D' ? 'deleted' : 'modified',
        oldPath: pathA,
        newPath: pathA,
      });
    }
  }
  return entries;
}

interface PatchFileState {
  oldPathFromHeader: string | null;
  newPathFromHeader: string | null;
  gitHeaderOldPath: string | null;
  gitHeaderNewPath: string | null;
  isBinary: boolean;
  hunks: DiffHunk[];
}

/**
 * Patch 状态机解析（逐行扫描，严禁正则拆块）。
 */
export function parsePatch(patchOutput: string): PatchFileState[] {
  const files: PatchFileState[] = [];
  let current: PatchFileState | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldCur = 0;
  let newCur = 0;

  const lines = patchOutput.split('\n');
  // 去掉末尾 split 产生的空串伪影（避免最后一个文件多出一条伪 context 行）
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const headerMatch = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      current = {
        oldPathFromHeader: null,
        newPathFromHeader: null,
        gitHeaderOldPath: headerMatch ? headerMatch[1]! : null,
        gitHeaderNewPath: headerMatch ? headerMatch[2]! : null,
        isBinary: false,
        hunks: [],
      };
      files.push(current);
      currentHunk = null;
      continue;
    }
    if (!current) continue;

    if (line.startsWith('rename from ')) {
      current.oldPathFromHeader = line.slice('rename from '.length);
      currentHunk = null;
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.newPathFromHeader = line.slice('rename to '.length);
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      current.isBinary = true;
      currentHunk = null;
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = line.slice(4);
      current.oldPathFromHeader = p === '/dev/null' ? null : p.startsWith('a/') ? p.slice(2) : p.replace(/^"(.*)"$/, '$1');
      currentHunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4);
      current.newPathFromHeader = p === '/dev/null' ? null : p.startsWith('b/') ? p.slice(2) : p.replace(/^"(.*)"$/, '$1');
      continue;
    }

    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const header = hunkMatch[0];
      oldCur = oldStart;
      newCur = newStart;
      currentHunk = {
        index: current.hunks.length,
        header,
        oldStart,
        oldLines,
        newStart,
        newLines,
        hunkHash: '',
        lines: [],
      };
      current.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;
    if (line.startsWith('\\')) {
      // \ No newline at end of file：跳过，不递增行号
      continue;
    }
    const first = line[0] ?? ' ';
    if (first === ' ' || line === '') {
      const dl: DiffLine = {
        type: 'context',
        content: line.slice(1),
        oldLine: oldCur,
        newLine: newCur,
      };
      currentHunk.lines.push(dl);
      oldCur += 1;
      newCur += 1;
    } else if (first === '-') {
      const dl: DiffLine = {
        type: 'delete',
        content: line.slice(1),
        oldLine: oldCur,
        newLine: null,
      };
      currentHunk.lines.push(dl);
      oldCur += 1;
    } else if (first === '+') {
      const dl: DiffLine = {
        type: 'add',
        content: line.slice(1),
        oldLine: null,
        newLine: newCur,
      };
      currentHunk.lines.push(dl);
      newCur += 1;
    }
  }

  // 计算 hunkHash
  for (const file of files) {
    for (const hunk of file.hunks) {
      const payload = `${hunk.header}\n${hunk.lines
        .map((l) => l.type[0]! + l.content)
        .join('\n')}`;
      hunk.hunkHash = sha16(payload);
    }
  }
  return files;
}

function legalLineNumbers(files: DiffFile): { left: number[]; right: number[] } {
  const leftSet = new Set<number>();
  const rightSet = new Set<number>();
  for (const hunk of files.hunks) {
    for (const line of hunk.lines) {
      if (line.oldLine !== null) leftSet.add(line.oldLine);
      if (line.newLine !== null) rightSet.add(line.newLine);
    }
  }
  return {
    left: [...leftSet].sort((a, b) => a - b),
    right: [...rightSet].sort((a, b) => a - b),
  };
}

/**
 * 汇编结构化 DiffFile[]：
 * raw 提供每个文件的 blob sha / status / rename 关系，patch 提供行级 hunk。
 */
export function assembleDiffFiles(
  rawEntries: RawDiffEntry[],
  patchFiles: PatchFileState[],
  opts: ParseDiffOptions,
): DiffFile[] {
  const files: DiffFile[] = [];
  for (const raw of rawEntries) {
    const path = raw.newPath || raw.oldPath;
    // 将 raw 条目与 patch 文件块配对（优先新路径，其次旧路径；兼容二进制块缺失 ---/+++ 头的情况）
    let patch: PatchFileState | undefined;
    let bestScore = 0;
    for (const f of patchFiles) {
      let score = 0;
      if (
        (f.newPathFromHeader === path || f.gitHeaderNewPath === path) &&
        path === raw.newPath
      ) {
        score = 2;
      } else if (
        raw.status === 'deleted' &&
        (f.oldPathFromHeader === raw.oldPath || f.gitHeaderOldPath === raw.oldPath)
      ) {
        score = 1;
      } else if (
        (f.oldPathFromHeader === raw.oldPath || f.gitHeaderOldPath === raw.oldPath) &&
        (f.newPathFromHeader === path || f.gitHeaderNewPath === path)
      ) {
        score = 2;
      }
      if (score > bestScore) {
        bestScore = score;
        patch = f;
      }
    }
    const hunks = patch?.hunks ?? [];
    const isBinary = Boolean(patch?.isBinary);
    const additions = hunks.reduce(
      (acc, h) => acc + h.lines.filter((l) => l.type === 'add').length,
      0,
    );
    const deletions = hunks.reduce(
      (acc, h) => acc + h.lines.filter((l) => l.type === 'delete').length,
      0,
    );
    const legal = legalLineNumbers({
      path,
      oldPath: raw.status === 'renamed' ? raw.oldPath : null,
      status: raw.status,
      isBinary,
      isIgnored: false,
      isNonBusiness: false,
      fileBlobSha: raw.status === 'deleted' ? raw.oldBlobSha : raw.newBlobSha,
      fileHunkHash: '',
      additions,
      deletions,
      hunks,
      legalLeftLines: [],
      legalRightLines: [],
    } as DiffFile);
    const fileHunkHash = sha16(hunks.map((h) => h.hunkHash).join('|'));
    files.push({
      path,
      oldPath: raw.status === 'renamed' ? raw.oldPath : null,
      status: raw.status,
      isBinary,
      isIgnored: opts.ignorePatterns.some((p) => minimatch(path, p, { dot: true })),
      isNonBusiness: opts.nonBusinessPatterns.some((p) => minimatch(path, p, { dot: true })),
      fileBlobSha: raw.status === 'deleted' ? raw.oldBlobSha : raw.newBlobSha,
      fileHunkHash,
      additions,
      deletions,
      hunks,
      legalLeftLines: legal.left,
      legalRightLines: legal.right,
    });
  }
  return files;
}

/** 在 bareDir 生成结构化 Diff（先 --raw -z 元信息，再 unified patch） */
export async function parseGitDiff(
  bareDir: string,
  mergeBaseSha: string,
  headSha: string,
  opts: ParseDiffOptions,
  token?: string | null,
  signal?: AbortSignal,
): Promise<DiffFile[]> {
  const raw = await runGit(
    ['diff', '--raw', '-z', '-M', '--no-abbrev', mergeBaseSha, headSha],
    { cwd: bareDir, token, signal },
  );
  const patch = await runGit(
    ['-c', 'core.quotePath=false', 'diff', '--unified=3', '--no-color', '--no-ext-diff', '-M', mergeBaseSha, headSha],
    { cwd: bareDir, token, signal, timeoutMs: 120_000 },
  );
  return assembleDiffFiles(parseRawDiff(raw.stdout), parsePatch(patch.stdout), opts);
}
