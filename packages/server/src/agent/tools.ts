import fs from 'node:fs';
import path from 'node:path';
import { minimatch } from 'minimatch';
import type { DiffFile } from '@deepviewer/shared';
import { runGit, runCommand, GitExecError } from '../git/exec.js';
import type { LlmToolSpec } from './types.js';

const MAX_TOOL_OUTPUT = 12_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', '__pycache__']);

/**
 * 路径安全守卫：禁止绝对路径、`..` 穿越与符号链接逃逸。
 * 所有涉及文件路径的工具必须先过此函数。
 */
export function assertSafeWorktreePath(worktreeDir: string, relPath: string): string {
  if (path.isAbsolute(relPath)) throw new Error('Absolute path is not allowed');
  const root = fs.realpathSync(worktreeDir);
  const candidate = path.resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error(`Path traversal denied: ${relPath}`);
  }
  if (fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error(`Symlink escape denied: ${relPath}`);
    }
  }
  return candidate;
}

function truncate(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT)}\n[truncated: output exceeded ${MAX_TOOL_OUTPUT} chars]`;
}

function isBinaryFile(absPath: string): boolean {
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const bytes = fs.readSync(fd, buf, 0, 8192, 0);
      return buf.subarray(0, bytes).includes(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export interface ToolContext {
  worktreeDir: string;
  bareDir: string;
  mergeBaseSha: string;
  /** 可选 PR Diff 列表（供 get_pr_diff_stat / read_diff_hunks 按需拉取） */
  diffFiles?: DiffFile[];
  /** 可选回调：记录 Agent 实际深度审阅过的文件路径（用于 focused 聚焦模式统计覆盖范围） */
  onInspectFile?: (filePath: string) => void;
}

export interface ToolExecutor {
  specs: LlmToolSpec[];
  /** 按名称筛选子集工具（减少单步 prompt token 与无效工具探索） */
  selectSpecs(names: string[]): LlmToolSpec[];
  execute(name: string, argsJson: string, signal: AbortSignal): Promise<string>;
  /** 最近一次工具调用的人类可读摘要（用于 SSE 展示） */
  getLastSummary(): string | null;
}

export function createToolExecutor(ctx: ToolContext): ToolExecutor {
  const state: { lastSummary: string | null } = { lastSummary: null };
  const diffFileMap = new Map<string, DiffFile>((ctx.diffFiles ?? []).map((f) => [f.path, f]));

  async function readFileTool(args: Record<string, unknown>): Promise<string> {
    const relPath = String(args['path'] ?? '');
    if (!relPath) throw new Error('read_file requires path');
    const absPath = assertSafeWorktreePath(ctx.worktreeDir, relPath);
    if (!fs.existsSync(absPath)) throw new Error(`File not found: ${relPath}`);
    if (!fs.statSync(absPath).isFile()) throw new Error(`Not a file: ${relPath}`);
    if (isBinaryFile(absPath)) throw new Error(`Binary file skipped: ${relPath}`);
    if (diffFileMap.has(relPath)) ctx.onInspectFile?.(relPath);

    const allLines = fs.readFileSync(absPath, 'utf8').split('\n');
    const totalLines = allLines.length;
    const startLine = Math.max(1, Number(args['startLine'] ?? 1) || 1);
    const requestedEnd = Number(args['endLine'] ?? startLine + 199);
    const desiredEnd = Math.min(totalLines, Math.max(startLine, requestedEnd || startLine + 199));
    const endLine = Math.min(desiredEnd, startLine + 299);
    const out: string[] = [];
    let chars = 0;
    let lastShownLine = startLine - 1;
    let charTruncated = false;
    for (let n = startLine; n <= endLine; n += 1) {
      const lineText = `L${n}: ${allLines[n - 1] ?? ''}`;
      const nextChars = chars + (out.length > 0 ? 1 : 0) + lineText.length;
      if (out.length > 0 && nextChars > MAX_TOOL_OUTPUT) {
        charTruncated = true;
        break;
      }
      out.push(lineText);
      chars = nextChars;
      lastShownLine = n;
    }
    if (charTruncated) {
      state.lastSummary = `Read ${relPath} (lines ${startLine}-${lastShownLine})`;
      return `${out.join('\n')}\n[truncated at line ${lastShownLine}/${totalLines}: output exceeded ${MAX_TOOL_OUTPUT} chars; continue with startLine=${lastShownLine + 1}]`;
    }
    state.lastSummary = `Read ${relPath} (lines ${startLine}-${endLine})`;
    if (endLine < desiredEnd) {
      return `${out.join('\n')}\n[clamped to 300 lines (shown ${startLine}-${endLine} of ${totalLines}); continue with startLine=${endLine + 1}]`;
    }
    return truncate(out.join('\n'));
  }

  async function grepFallback(
    query: string,
    isRegex: boolean,
    signal: AbortSignal,
  ): Promise<string[]> {
    try {
      const grepArgs = ['-C', ctx.worktreeDir, 'grep', '-n', '-I'];
      if (!isRegex) grepArgs.push('-F');
      grepArgs.push('--', query);
      const res = await runGit(grepArgs, { timeoutMs: 30_000, signal });
      return res.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => l.replace(/^\.\//, ''));
    } catch (err) {
      if (err instanceof GitExecError && err.code === 1) return []; // git grep exit 1 = 无匹配
      throw err;
    }
  }

  async function searchCodeTool(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const query = String(args['query'] ?? '');
    if (!query) throw new Error('search_code requires query');
    const isRegex = Boolean(args['isRegex']);
    const glob = args['glob'] !== undefined ? String(args['glob']) : undefined;
    const maxResults = Math.min(Number(args['maxResults'] ?? 40) || 40, 60);

    let lines: string[] = [];
    try {
      const rgArgs = [
        '--line-number',
        '--no-heading',
        '--max-count',
        '10',
        '--max-columns',
        '200',
      ];
      if (!isRegex) rgArgs.push('--fixed-strings');
      if (glob) rgArgs.push('--glob', glob);
      rgArgs.push('--', query, '.');
      const res = await runCommand('rg', rgArgs, { cwd: ctx.worktreeDir, timeoutMs: 30_000, signal });
      lines = res.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => l.replace(/^\.\//, ''));
    } catch (err) {
      if (err instanceof GitExecError && err.code === 1) {
        lines = []; // rg exit 1 = 无匹配
      } else if (err instanceof GitExecError && err.code === 127) {
        // rg 缺失 → 降级 git grep（忽略 glob）
        lines = await grepFallback(query, isRegex, signal);
      } else if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        // spawn 找不到 rg 可执行文件
        lines = await grepFallback(query, isRegex, signal);
      } else {
        throw err;
      }
    }
    if (lines.length === 0) return 'No matches found.';
    state.lastSummary = `Search "${query.slice(0, 60)}"${glob ? ` in ${glob}` : ''} (${Math.min(lines.length, maxResults)} hits)`;
    return truncate(lines.slice(0, maxResults).join('\n'));
  }

  async function listDirTool(args: Record<string, unknown>): Promise<string> {
    const relPath = args['path'] !== undefined ? String(args['path']) : '.';
    const depth = Math.min(Math.max(Number(args['depth'] ?? 2) || 2, 1), 3);
    const rootAbs = assertSafeWorktreePath(ctx.worktreeDir, relPath);
    const out: string[] = [];
    const walk = (dir: string, level: number) => {
      if (out.length >= 200 || level > depth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= 200) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const rel = path.relative(ctx.worktreeDir, path.join(dir, entry.name));
        out.push(entry.isDirectory() ? `${rel}/` : rel);
        if (entry.isDirectory()) walk(path.join(dir, entry.name), level + 1);
      }
    };
    walk(rootAbs, 1);
    state.lastSummary = `List dir ${relPath} (depth ${depth})`;
    return truncate(out.join('\n') || '(empty)');
  }

  async function findFilesTool(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const pattern = String(args['pattern'] ?? '');
    if (!pattern) throw new Error('find_files requires pattern');
    const res = await runGit(['-C', ctx.worktreeDir, 'ls-files'], { timeoutMs: 30_000, signal });
    const all = res.stdout.split('\n').filter(Boolean);
    const matched = all.filter((f) => minimatch(f, pattern, { dot: true })).slice(0, 100);
    state.lastSummary = `Find files "${pattern}" (${matched.length})`;
    return truncate(matched.join('\n') || '(no match)');
  }

  async function gitShowBaseTool(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const relPath = String(args['path'] ?? '');
    if (!relPath) throw new Error('git_show_base requires path');
    // 路径结构对 worktree 校验，再在 bare repo 上读取旧版本
    assertSafeWorktreePath(ctx.worktreeDir, relPath);
    const res = await runGit(['-C', ctx.bareDir, 'show', `${ctx.mergeBaseSha}:${relPath}`], {
      timeoutMs: 30_000,
      signal,
    });
    const allLines = res.stdout.split('\n');
    const startLine = Math.max(1, Number(args['startLine'] ?? 1) || 1);
    const endLine = Math.min(
      allLines.length,
      Number(args['endLine'] ?? startLine + 249) || startLine + 249,
      startLine + 249,
    );
    const out: string[] = [];
    for (let n = startLine; n <= endLine; n += 1) {
      out.push(`L${n}: ${allLines[n - 1] ?? ''}`);
    }
    state.lastSummary = `Git base ${relPath}:${startLine}-${endLine}`;
    return truncate(out.join('\n') || '(empty file)');
  }

  async function gitBlameTool(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const relPath = String(args['path'] ?? '');
    const startLine = Number(args['startLine'] ?? 0);
    const endLine = Number(args['endLine'] ?? 0);
    if (!relPath || !startLine || !endLine) {
      throw new Error('git_blame requires path, startLine, endLine');
    }
    if (endLine - startLine > 80) throw new Error('git_blame range exceeds 80 lines');
    assertSafeWorktreePath(ctx.worktreeDir, relPath);
    const res = await runGit(
      ['-C', ctx.worktreeDir, 'blame', '-L', `${startLine},${endLine}`, '--porcelain', relPath],
      { timeoutMs: 30_000, signal },
    );
    // 解析 porcelain：块头 <sha> <orig> <final> [<count>]；author 行；\t 内容行
    const out: string[] = [];
    let sha = '';
    let author = '';
    let date = '';
    let finalLine = 0;
    for (const line of res.stdout.split('\n')) {
      const header = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
      if (header) {
        sha = header[1]!.slice(0, 8);
        finalLine = Number(header[2]);
        continue;
      }
      if (line.startsWith('author ')) {
        author = line.slice('author '.length);
        continue;
      }
      if (line.startsWith('author-time ')) {
        const ts = Number(line.slice('author-time '.length)) * 1000;
        date = new Date(ts).toISOString().slice(0, 10);
        continue;
      }
      if (line.startsWith('\t')) {
        out.push(`L${finalLine} (${sha} ${author} ${date}): ${line.slice(1)}`);
        continue;
      }
    }
    state.lastSummary = `Git blame ${relPath}:${startLine}-${endLine}`;
    return truncate(out.join('\n'));
  }

  async function getPrDiffStatTool(args: Record<string, unknown>): Promise<string> {
    const files = ctx.diffFiles ?? [];
    if (files.length === 0) return '(No PR diff files available)';
    const pathPrefix = typeof args['pathPrefix'] === 'string' ? args['pathPrefix'].trim().replace(/^\.\//, '') : '';
    const includeNonBusiness = args['includeNonBusiness'] !== false;
    const filtered = files.filter((f) => {
      if (f.isIgnored || f.isBinary) return false;
      if (!includeNonBusiness && f.isNonBusiness) return false;
      if (pathPrefix && !f.path.startsWith(pathPrefix)) return false;
      return true;
    });
    if (filtered.length === 0) return 'No matching changed files.';
    const lines = filtered.map((f) => {
      const symbols: string[] = [];
      for (const h of f.hunks) {
        const m = h.header.match(/@@[^@]+@@\s*(.+)$/);
        const sym = m?.[1]?.trim();
        if (sym && !symbols.includes(sym) && symbols.length < 4) symbols.push(sym.slice(0, 60));
      }
      const symText = symbols.length > 0 ? ` | ctx: ${symbols.join('; ')}` : '';
      return `- ${f.path} [${f.status}] +${f.additions}/-${f.deletions} (${f.hunks.length} hunks)${f.isNonBusiness ? ' [non-business]' : ''}${symText}`;
    });
    state.lastSummary = pathPrefix
      ? `PR diff stat "${pathPrefix}" (${filtered.length} files)`
      : `PR diff stat (${filtered.length} files)`;
    return truncate(lines.join('\n'));
  }

  async function readDiffHunksTool(args: Record<string, unknown>): Promise<string> {
    const relPath = String(args['path'] ?? '').trim();
    if (!relPath) throw new Error('read_diff_hunks requires path');
    assertSafeWorktreePath(ctx.worktreeDir, relPath);
    const file = diffFileMap.get(relPath);
    if (!file) throw new Error(`File not in PR diff: ${relPath}`);
    if (file.hunks.length === 0) return `(No text hunks in ${relPath})`;

    ctx.onInspectFile?.(relPath);

    const rawIndices = Array.isArray(args['hunkIndices'])
      ? (args['hunkIndices'] as unknown[])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n >= 0 && n < file.hunks.length)
      : null;
    const startLine = typeof args['startLine'] === 'number' && Number.isFinite(args['startLine']) ? args['startLine'] : null;
    const endLine = typeof args['endLine'] === 'number' && Number.isFinite(args['endLine']) ? args['endLine'] : null;

    let selected = rawIndices && rawIndices.length > 0
      ? file.hunks.filter((_, idx) => rawIndices.includes(idx))
      : file.hunks;

    if (startLine !== null || endLine !== null) {
      const s = startLine ?? 1;
      const e = endLine ?? Number.MAX_SAFE_INTEGER;
      selected = selected.filter((h) => {
        const hStart = h.newStart;
        const hEnd = h.newStart + Math.max(h.newLines, 1) - 1;
        return hEnd >= s && hStart <= e;
      });
    }

    if (selected.length === 0) {
      return `No diff hunks matched for ${relPath}. Available hunks: 0..${file.hunks.length - 1}.`;
    }

    const out: string[] = [
      `### DIFF: ${file.path} (${selected.length}/${file.hunks.length} hunks) | ${describeLegalLines(file)}`,
    ];
    let used = out[0]!.length;
    let truncatedAt: number | null = null;
    selected.forEach((hunk, idx) => {
      if (truncatedAt !== null) return;
      const hunkIdx = hunk.index ?? idx;
      const block = formatSingleHunk(hunk, hunkIdx);
      if (out.length > 1 && used + block.length + 1 > MAX_TOOL_OUTPUT) {
        truncatedAt = hunkIdx;
        return;
      }
      out.push(block);
      used += block.length + 1;
    });
    if (truncatedAt !== null) {
      out.push(
        `[truncated before hunk #${truncatedAt}; call read_diff_hunks with hunkIndices=[${truncatedAt}, ...] to inspect remaining hunks]`,
      );
    }
    const idxLabel =
      rawIndices && rawIndices.length > 0
        ? ` hunks [${rawIndices.slice(0, 6).join(',')}]`
        : startLine !== null
          ? `:${startLine}-${endLine ?? ''}`
          : '';
    state.lastSummary = `Read diff ${relPath}${idxLabel}`;
    return truncate(out.join('\n'));
  }

  const handlers: Record<
    string,
    (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
  > = {
    read_file: readFileTool,
    search_code: searchCodeTool,
    list_dir: listDirTool,
    find_files: findFilesTool,
    git_show_base: gitShowBaseTool,
    git_blame: gitBlameTool,
    get_pr_diff_stat: getPrDiffStatTool,
    read_diff_hunks: readDiffHunksTool,
  };

  const specs: LlmToolSpec[] = [
    {
      name: 'read_file',
      description:
        'Read a specified line range of any file in the repository (1-based, up to 300 lines per call), with L<n>: line prefixes. Use to trace callers and type definitions across files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative file path' },
          startLine: { type: 'integer', description: 'Start line number (default 1)' },
          endLine: { type: 'integer', description: 'End line number (default startLine+199)' },
        },
        required: ['path'],
      },
    },
    {
      name: 'search_code',
      description:
        'Search symbol definitions, callers, or config entries across the repository. Literal match by default; regex when isRegex=true.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          glob: { type: 'string', description: 'Optional file glob filter, e.g. "src/**/*.ts"' },
          isRegex: { type: 'boolean', default: false },
          maxResults: { type: 'integer', default: 40 },
        },
        required: ['query'],
      },
    },
    {
      name: 'list_dir',
      description:
        'Recursively list directory entries (automatically skips .git/node_modules/etc.), up to 200 items.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', default: '.' },
          depth: { type: 'integer', default: 2, maximum: 3 },
        },
      },
    },
    {
      name: 'find_files',
      description: 'Find files in the repository matching a glob pattern (e.g. "**/*.test.ts"), up to 100 items.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' } },
        required: ['pattern'],
      },
    },
    {
      name: 'git_show_base',
      description: 'Read a line range of a file at the PR merge-base (before changes).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
        },
        required: ['path'],
      },
    },
    {
      name: 'git_blame',
      description: 'Inspect commit history (sha/author/date/code) for a line range (<= 80 lines) in a file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
        },
        required: ['path', 'startLine', 'endLine'],
      },
    },
    {
      name: 'get_pr_diff_stat',
      description:
        'List changed files in this PR with status, +add/-del counts, hunk counts, and hunk context headers. Use to triage and locate high-risk files before pulling detailed diffs.',
      parameters: {
        type: 'object',
        properties: {
          pathPrefix: { type: 'string', description: 'Optional directory/path prefix filter, e.g. "packages/server/"' },
          includeNonBusiness: { type: 'boolean', default: true, description: 'Include test/docs/config files (default true)' },
        },
      },
    },
    {
      name: 'read_diff_hunks',
      description:
        'Read specific diff hunks of a changed file in this PR with legal [L<n>/R<n>] line number prefixes for GitHub review anchors. Use for large files or on-demand inspection.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative path of a changed file in this PR' },
          hunkIndices: {
            type: 'array',
            items: { type: 'integer' },
            description: 'Optional 0-based hunk indices to read (e.g. [0, 1, 2])',
          },
          startLine: { type: 'integer', description: 'Optional RIGHT-side start line filter' },
          endLine: { type: 'integer', description: 'Optional RIGHT-side end line filter' },
        },
        required: ['path'],
      },
    },
  ];

  return {
    specs,
    selectSpecs(names) {
      const allowed = new Set(names);
      return specs.filter((s) => allowed.has(s.name));
    },
    execute(name, argsJson, signal) {
      const handler = handlers[name];
      if (!handler) return Promise.reject(new Error(`Unknown tool: ${name}`));
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
      } catch {
        return Promise.reject(new Error(`Invalid tool arguments JSON for ${name}`));
      }
      return handler(args, signal);
    },
    getLastSummary() {
      return state.lastSummary;
    },
  };
}

/** Render a single diff hunk with legal [L<n>/R<n>] line number tags */
export function formatSingleHunk(hunk: DiffFile['hunks'][number], fallbackIndex = 0): string {
  const idx = hunk.index ?? fallbackIndex;
  const parts: string[] = [`# hunk ${idx}: ${hunk.header}`];
  for (const line of hunk.lines) {
    const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
    const lineNo =
      line.type === 'context'
        ? `L${line.oldLine}/R${line.newLine}`
        : line.type === 'add'
          ? `R${line.newLine}`
          : `L${line.oldLine}`;
    parts.push(`${prefix} [${lineNo}] ${line.content}`);
  }
  return parts.join('\n');
}

/** Format legal line ranges for pr_review prompts */
export function describeLegalLines(file: DiffFile): string {
  const fmt = (arr: number[]) => (arr.length > 0 ? `${arr[0]}-${arr[arr.length - 1]}` : 'none');
  return `${file.path} (LEFT: ${fmt(file.legalLeftLines)}; RIGHT: ${fmt(file.legalRightLines)})`;
}
