import fs from 'node:fs';
import path from 'node:path';
import type { DiffFile } from '@deepviewer/shared';
import { assertSafeWorktreePath } from './tools.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', '__pycache__', '.next', 'target']);

export interface ExpandedContextOptions {
  /** 小于等于该行数且不超过 maxChars 时直接内联完整文件 */
  maxFullLines?: number;
  /** 每个 Hunk 上下额外预加载的上下文行数 */
  contextRadius?: number;
  /** 单文件最大内联字符数 */
  maxChars?: number;
  /** 大文件窗口预加载时跳过 Diff 已完整展示的 RIGHT 侧行，避免重复占用上下文预算 */
  excludeDiffLines?: boolean;
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

/**
 * 从本地 worktree 零延迟预加载变更文件的扩展上下文：
 * - 小文件（<= 220 行且 <= maxChars）直接附带完整带行号源码；
 * - 大文件则按每个 Hunk 的新行区间扩展 ±18 行并合并相邻窗口。
 * 显著减少模型反复调用 read_file 查看函数签名/类定义/导入语句的往返轮次。
 */
export function buildExpandedFileContext(
  worktreeDir: string,
  file: DiffFile,
  opts: ExpandedContextOptions = {},
): string | null {
  if (file.status === 'deleted' || file.isBinary) return null;
  const maxFullLines = opts.maxFullLines ?? 220;
  const contextRadius = opts.contextRadius ?? 18;
  const maxChars = opts.maxChars ?? 12_000;

  let absPath: string;
  try {
    absPath = assertSafeWorktreePath(worktreeDir, file.path);
  } catch {
    return null;
  }
  if (!fs.existsSync(absPath)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > 512_000) return null;

  let rawBuf: Buffer;
  try {
    rawBuf = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  if (isBinaryBuffer(rawBuf.subarray(0, Math.min(rawBuf.length, 8192)))) return null;

  const allLines = rawBuf.toString('utf8').split('\n');
  const totalLines = allLines.length;

  // 小文件：直接完整内联
  if (totalLines <= maxFullLines) {
    const rendered = allLines.map((line, i) => `L${i + 1}: ${line}`).join('\n');
    if (rendered.length <= maxChars) {
      return `(Full file, ${totalLines} lines)\n${rendered}`;
    }
  }

  // 大文件：提取每个 Hunk 的 RIGHT 侧行区间并向上下扩展
  const windows: Array<{ start: number; end: number }> = [];
  // 顺便附带文件顶部导入/模块声明（前 25 行）帮助理解类型与依赖
  windows.push({ start: 1, end: Math.min(totalLines, 25) });

  for (const hunk of file.hunks) {
    let minLine = Number.POSITIVE_INFINITY;
    let maxLine = 0;
    for (const line of hunk.lines) {
      if (line.newLine !== null) {
        if (line.newLine < minLine) minLine = line.newLine;
        if (line.newLine > maxLine) maxLine = line.newLine;
      }
    }
    if (maxLine > 0 && minLine <= maxLine) {
      windows.push({
        start: Math.max(1, minLine - contextRadius),
        end: Math.min(totalLines, maxLine + contextRadius),
      });
    }
  }

  // 按起始行排序并合并重叠/接近的窗口（间隔 <= 4 行直接合并）
  windows.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const w of windows) {
    const prev = merged[merged.length - 1];
    if (prev && w.start <= prev.end + 5) {
      prev.end = Math.max(prev.end, w.end);
    } else {
      merged.push({ ...w });
    }
  }

  const diffShownLines = new Set<number>();
  if (opts.excludeDiffLines) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.newLine !== null) diffShownLines.add(line.newLine);
      }
    }
  }

  const out: string[] = [
    opts.excludeDiffLines
      ? `(File has ${totalLines} lines; preloaded header and ±${contextRadius} surrounding lines outside diff hunks)`
      : `(File has ${totalLines} lines; preloaded header and ±${contextRadius} lines around changes)`,
  ];
  let used = out[0]!.length;
  let lastEnd = 0;

  const pushLine = (lineStr: string): boolean => {
    if (used + lineStr.length + 1 > maxChars) {
      out.push(`... (context reached ${maxChars} char budget; use read_file for remaining lines) ...`);
      return false;
    }
    out.push(lineStr);
    used += lineStr.length + 1;
    return true;
  };

  for (const w of merged) {
    if (lastEnd > 0 && w.start > lastEnd + 1) {
      const gap = `... (omitted L${lastEnd + 1}-L${w.start - 1}) ...`;
      if (used + gap.length + 1 > maxChars) break;
      out.push(gap);
      used += gap.length + 1;
    }
    let skippedStart = 0;
    let skippedEnd = 0;
    const flushSkipped = (): boolean => {
      if (skippedStart <= 0) return true;
      const range = skippedStart === skippedEnd ? `L${skippedStart}` : `L${skippedStart}-L${skippedEnd}`;
      skippedStart = 0;
      skippedEnd = 0;
      return pushLine(`... (${range} already shown in diff above) ...`);
    };
    for (let n = w.start; n <= w.end; n += 1) {
      if (diffShownLines.has(n)) {
        if (skippedStart === 0) skippedStart = n;
        skippedEnd = n;
        continue;
      }
      if (!flushSkipped()) return out.join('\n');
      if (!pushLine(`L${n}: ${allLines[n - 1] ?? ''}`)) return out.join('\n');
    }
    if (!flushSkipped()) return out.join('\n');
    lastEnd = w.end;
  }

  return out.join('\n');
}

/** 紧凑的顶层目录结构摘要（深度 2），避免模型仅为了解目录就浪费一轮 list_dir */
export function buildRepoTreeSummary(worktreeDir: string, maxEntries = 70): string {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= maxEntries || depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxEntries) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(worktreeDir, full);
      out.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(worktreeDir, 1);
  return out.join('\n');
}

/** 按已缓存的建议阅读顺序对文件排序（核心业务优先，未收录的业务文件次之，非业务靠后） */
export function sortFilesByReadingOrder(
  files: DiffFile[],
  readingOrder: Array<{ filePath: string }> | undefined,
): DiffFile[] {
  const rank = new Map<string, number>();
  if (readingOrder) {
    readingOrder.forEach((item, idx) => {
      if (!rank.has(item.filePath)) rank.set(item.filePath, idx);
    });
  }
  return [...files].sort((a, b) => {
    const ra = rank.get(a.path);
    const rb = rank.get(b.path);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    if (a.isNonBusiness !== b.isNonBusiness) return a.isNonBusiness ? 1 : -1;
    return a.path.localeCompare(b.path);
  });
}
