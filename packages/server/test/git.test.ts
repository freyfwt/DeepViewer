import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { runGit, buildGitAuthArgs, redactGitSecrets, withRepoLock } = await import(
  '../src/git/exec.js'
);
const cacheManager = await import('../src/git/cache-manager.js');
const diffParser = await import('../src/git/diff-parser.js');
const { validateAndClampAnchor } = await import('../src/git/line-validator.js');
const { DEFAULT_IGNORE_PATTERNS, DEFAULT_NON_BUSINESS_PATTERNS } = await import(
  '@deepviewer/shared'
);

// ---------- git fixture ----------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deepviewer-git-test-'));
const originDir = path.join(tmpRoot, 'origin');
const cacheDir = path.join(tmpRoot, 'cache');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

let baseSha = '';
let prHeadSha = '';
let newHeadSha = '';

beforeAll(() => {
  // 构造 origin 仓库：main 分支 + feature 分支模拟 PR
  fs.mkdirSync(originDir, { recursive: true });
  git(originDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(originDir, 'README.md'), '# demo\n');
  fs.mkdirSync(path.join(originDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(originDir, 'src', 'app.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  fs.writeFileSync(path.join(originDir, 'package-lock.json'), '{}\n');
  // 无换行符结尾的文件（存在于 base，验证 \ No newline 标记解析）
  fs.writeFileSync(path.join(originDir, 'nonewline.txt'), 'line1\nline2');
  // 纯重命名素材（内容不变，保证 -M 识别为 rename）
  fs.writeFileSync(path.join(originDir, 'keep-me.txt'), 'keep\n');
  git(originDir, ['add', '.']);
  git(originDir, ['commit', '-m', 'init']);
  baseSha = git(originDir, ['rev-parse', 'HEAD']).trim();

  git(originDir, ['checkout', '-b', 'feature']);
  fs.writeFileSync(
    path.join(originDir, 'src', 'app.ts'),
    'const a = 1;\nconst b = 20;\nconst c = 3;\nconst d = compute(a, b);\nfunction compute(x: number, y: number): number {\n  return x + y;\n}\n',
  );
  fs.writeFileSync(path.join(originDir, 'src', 'new-file.ts'), 'export const x = 1;\n');
  fs.mkdirSync(path.join(originDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(originDir, 'docs', 'guide.md'), '# guide\n\nhello\n');
  fs.writeFileSync(path.join(originDir, 'nonewline.txt'), 'line1\nline2-plus');
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'feature work']);
  prHeadSha = git(originDir, ['rev-parse', 'HEAD']).trim();

  // 纯重命名 + 新增文件（old-module.ts 随后在同 range 内删除，故整体 diff 不应出现）
  git(originDir, ['mv', 'keep-me.txt', 'renamed.txt']);
  fs.writeFileSync(path.join(originDir, 'old-module.ts'), 'export {};\n');
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'rename & add']);
  fs.writeFileSync(path.join(originDir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'add binary']);
  fs.rmSync(path.join(originDir, 'old-module.ts'));
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'delete module']);
  newHeadSha = git(originDir, ['rev-parse', 'HEAD']).trim();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('git/exec', () => {
  it('builds auth args without leaking plaintext into config', () => {
    const args = buildGitAuthArgs('ghp_secret');
    expect(args).toHaveLength(2);
    expect(args[0]).toBe('-c');
    expect(args[1]).toContain('AUTHORIZATION: basic ');
    expect(args[1]).not.toContain('ghp_secret');
  });

  it('redacts authorization headers', () => {
    const text = 'error near AUTHORIZATION: basic aGVsbG8= and x-access-token:ghp_x@github.com';
    const redacted = redactGitSecrets(text);
    expect(redacted).not.toContain('aGVsbG8=');
    expect(redacted).toContain('[REDACTED]');
  });

  it('runs git via spawn and fails cleanly on bad args', async () => {
    const ok = await runGit(['rev-parse', 'HEAD'], { cwd: originDir });
    expect(ok.stdout.trim()).toHaveLength(40);
    await expect(runGit(['this-is-not-a-git-command'], { cwd: originDir })).rejects.toThrow();
  });

  it('serializes work per repo lock', async () => {
    const order: string[] = [];
    const t1 = withRepoLock('k', async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('first-done');
    });
    const t2 = withRepoLock('k', async () => {
      order.push('second-start');
    });
    await Promise.all([t1, t2]);
    expect(order[0]).toBe('first-done');
    expect(order[1]).toBe('second-start');
  });
});

describe('git/cache-manager', () => {
  it('throws CACHE_DIR_NOT_CONFIGURED for empty dir', () => {
    expect(() => cacheManager.requireCacheDir(null)).toThrow();
    expect(() => cacheManager.requireCacheDir('  ')).toThrow();
  });

  it('performs clone → fetch → worktree checkout, then switches to new commit', async () => {
    // 用本地路径模拟远端：直接把 origin 当作 clone 源
    // ensurePrWorktree 使用 https URL，这里手动执行等价流程验证（clone 用 file://）
    fs.mkdirSync(path.join(cacheDir, 'repos', 'github.com', 'octocat'), { recursive: true });
    const bareDir = cacheManager.getBareRepoDir(cacheDir, 'github.com', 'octocat', 'demo');
    await import('../src/git/exec.js').then(({ runGit }) =>
      runGit(['clone', '--bare', '--filter=blob:none', originDir, bareDir], {}),
    );

    const stages: string[] = [];
    // fetch PR head（origin 里 refs/pull 不存在，改用手动 refspec 模拟 GitHub refs/pull）
    git(bareDir, [
      'fetch',
      '--no-tags',
      'origin',
      `+refs/heads/feature:refs/deepviewer/pr/1/head`,
    ]);

    // Step3: worktree add
    const worktreeDir = cacheManager.getWorktreeDir(cacheDir, 'github.com', 'octocat', 'demo', 1);
    await runGit(['-C', bareDir, 'worktree', 'add', '--detach', '--force', worktreeDir, prHeadSha], {});
    expect(fs.existsSync(path.join(worktreeDir, '.git'))).toBe(true);
    const head1 = (await runGit(['-C', worktreeDir, 'rev-parse', 'HEAD'], {})).stdout.trim();
    expect(head1).toBe(prHeadSha);

    // 新 commit 更新：checkout --detach 新 sha
    await runGit(['-C', bareDir, 'fetch', '--no-tags', 'origin', 'feature'], {});
    await runGit(['-C', bareDir, 'worktree', 'prune'], {});
    await runGit(['-C', worktreeDir, 'checkout', '--detach', '--force', newHeadSha], {});
    await runGit(['-C', worktreeDir, 'clean', '-fd'], {});
    const head2 = (await runGit(['-C', worktreeDir, 'rev-parse', 'HEAD'], {})).stdout.trim();
    expect(head2).toBe(newHeadSha);
    expect(fs.existsSync(path.join(worktreeDir, 'renamed.txt'))).toBe(true);

    // merge-base 计算
    const mergeBase = (
      await runGit(['-C', bareDir, 'merge-base', baseSha, newHeadSha], {})
    ).stdout.trim();
    expect(mergeBase).toBe(baseSha);
    void stages;
  }, 60000);

  it('getCacheStats reports repo count and worktree sizes', async () => {
    const stats = await cacheManager.getCacheStats(cacheDir);
    expect(stats.repoCount).toBe(1);
    expect(stats.worktrees).toHaveLength(1);
    expect(stats.worktrees[0]!.prNumber).toBe(1);
    expect(stats.totalBytes).toBeGreaterThan(0);
  });

  it('pruneCache removes targeted worktree', async () => {
    const wt = cacheManager.getWorktreeDir(cacheDir, 'github.com', 'octocat', 'demo', 1);
    const result = await cacheManager.pruneCache(cacheDir, { targetWorktreePath: wt });
    expect(result.removedCount).toBe(1);
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('git/diff-parser', () => {
  let files: import('@deepviewer/shared').DiffFile[];

  beforeAll(async () => {
    const bareDir = cacheManager.getBareRepoDir(cacheDir, 'github.com', 'octocat', 'demo');
    files = await diffParser.parseGitDiff(
      bareDir,
      baseSha,
      newHeadSha,
      {
        ignorePatterns: DEFAULT_IGNORE_PATTERNS,
        nonBusinessPatterns: DEFAULT_NON_BUSINESS_PATTERNS,
      },
    );
  });

  it('parses all changed files with correct statuses', () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    // old-module.ts 在 range 内先增后删，整体 diff 不应出现
    expect(files).toHaveLength(6);
    expect(byPath.get('src/app.ts')?.status).toBe('modified');
    expect(byPath.get('src/new-file.ts')?.status).toBe('added');
    expect(byPath.get('docs/guide.md')?.status).toBe('added');
    expect(byPath.get('renamed.txt')?.status).toBe('renamed');
    expect(byPath.get('renamed.txt')?.oldPath).toBe('keep-me.txt');
    expect(byPath.get('nonewline.txt')?.status).toBe('modified');
    expect(byPath.get('logo.png')?.status).toBe('added');
    expect(byPath.get('logo.png')?.isBinary).toBe(true);
    expect(byPath.get('logo.png')?.hunks).toHaveLength(0);
  });

  it('computes blob shas and hunk hashes', () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const app = byPath.get('src/app.ts')!;
    // blob sha 应与 git rev-parse head:path 一致
    const bareDir = cacheManager.getBareRepoDir(cacheDir, 'github.com', 'octocat', 'demo');
    const expectedSha = git(bareDir, ['rev-parse', `${newHeadSha}:src/app.ts`]).trim();
    expect(app.fileBlobSha).toBe(expectedSha);
    expect(app.fileHunkHash).toHaveLength(16);
    expect(app.hunks[0]!.hunkHash).toHaveLength(16);
    expect(app.additions).toBe(5);
    expect(app.deletions).toBe(1);
  });

  it('extracts legal LEFT/RIGHT line sets', () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const app = byPath.get('src/app.ts')!;
    // 上下文行 1、3 同属两侧
    expect(app.legalRightLines).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(app.legalLeftLines).toEqual([1, 2, 3]);
    // 新文件只有 RIGHT 侧行号
    const added = byPath.get('src/new-file.ts')!;
    expect(added.legalRightLines).toEqual([1]);
    expect(added.legalLeftLines).toEqual([]);
    // 纯重命名（内容不变）→ 无 hunk
    const renamed = byPath.get('renamed.txt')!;
    expect(renamed.hunks).toHaveLength(0);
    expect(renamed.additions).toBe(0);
  });

  it('marks ignored / non-business patterns', () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    // docs/guide.md 应为非业务
    expect(byPath.get('docs/guide.md')?.isNonBusiness).toBe(true);
    expect(byPath.get('src/app.ts')?.isNonBusiness).toBe(false);
  });

  it('handles no-newline-at-eof without corrupting line numbers', () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const noNl = byPath.get('nonewline.txt')!;
    expect(noNl.additions).toBe(1);
    expect(noNl.deletions).toBe(1);
    // \ No newline 标记不产生伪影行，行号严格落在 hunk 声称的范围内
    const hunk = noNl.hunks[0]!;
    for (const line of hunk.lines) {
      if (line.newLine !== null) {
        expect(line.newLine).toBeGreaterThanOrEqual(hunk.newStart);
        expect(line.newLine).toBeLessThan(hunk.newStart + hunk.newLines);
      }
      if (line.oldLine !== null) {
        expect(line.oldLine).toBeGreaterThanOrEqual(hunk.oldStart);
        expect(line.oldLine).toBeLessThan(hunk.oldStart + hunk.oldLines);
      }
    }
  });
});

describe('git/line-validator', () => {
  const file = (overrides: Partial<import('@deepviewer/shared').DiffFile> = {}): import('@deepviewer/shared').DiffFile => ({
    path: 'src/a.ts',
    oldPath: null,
    status: 'modified',
    isBinary: false,
    isIgnored: false,
    isNonBusiness: false,
    fileBlobSha: 'x',
    fileHunkHash: 'y',
    additions: 0,
    deletions: 0,
    hunks: [
      {
        index: 0,
        header: '@@ -10,6 +10,8 @@',
        oldStart: 10,
        oldLines: 6,
        newStart: 10,
        newLines: 8,
        hunkHash: 'h0',
        lines: [
          { type: 'context', content: 'a', oldLine: 10, newLine: 10 },
          { type: 'add', content: 'b', oldLine: null, newLine: 11 },
          { type: 'add', content: 'c', oldLine: null, newLine: 12 },
          { type: 'context', content: 'd', oldLine: 11, newLine: 13 },
          { type: 'context', content: 'e', oldLine: 12, newLine: 14 },
          { type: 'delete', content: 'f', oldLine: 13, newLine: null },
          { type: 'delete', content: 'g', oldLine: 14, newLine: null },
          { type: 'context', content: 'h', oldLine: 15, newLine: 15 },
        ],
      },
      {
        index: 1,
        header: '@@ -40,4 +42,5 @@',
        oldStart: 40,
        oldLines: 4,
        newStart: 42,
        newLines: 5,
        hunkHash: 'h1',
        lines: [
          { type: 'context', content: 'i', oldLine: 40, newLine: 42 },
          { type: 'add', content: 'j', oldLine: null, newLine: 43 },
          { type: 'context', content: 'k', oldLine: 41, newLine: 44 },
          { type: 'delete', content: 'l', oldLine: 42, newLine: null },
          { type: 'context', content: 'm', oldLine: 43, newLine: 45 },
        ],
      },
    ],
    legalLeftLines: [10, 11, 12, 13, 14, 15, 40, 41, 42, 43],
    legalRightLines: [10, 11, 12, 13, 14, 15, 42, 43, 44, 45],
    ...overrides,
  });

  it('accepts fully legal anchors unchanged', () => {
    const result = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: 11,
      endLine: 12,
    });
    expect(result).toEqual({
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 11,
      endLine: 12,
      lineAdjustedNote: null,
    });
  });

  it('clamps multi-line anchors that cross hunks', () => {
    const result = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: 14,
      endLine: 43,
    });
    expect(result.anchorType).toBe('line');
    expect(result.lineAdjustedNote).toContain('crossed diff hunks');
    expect(result.endLine).toBe(43);
    expect(result.startLine).toBeLessThanOrEqual(43);
    // startLine 必须收束到 endLine 所在 hunk（合法行 42-45）
    expect(result.startLine).toBeGreaterThanOrEqual(42);
  });

  it('snaps to nearest legal line within ±3', () => {
    const result = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: 16,
      endLine: 17,
    });
    expect(result.anchorType).toBe('line');
    expect(result.endLine).toBe(15);
    expect(result.lineAdjustedNote).toContain('L17');
    expect(result.lineAdjustedNote).toContain('L15');
  });

  it('degrades to file-level when far from any diff hunk', () => {
    const result = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: 500,
      endLine: 502,
    });
    expect(result.anchorType).toBe('file');
    expect(result.startLine).toBeNull();
    expect(result.lineAdjustedNote).toContain('downgraded to a file-level comment');
  });

  it('switches side when requested side has no legal lines', () => {
    const added = file({
      path: 'src/new.ts',
      status: 'added',
      legalLeftLines: [],
      legalRightLines: [1, 2],
      hunks: [
        {
          index: 0,
          header: '@@ -0,0 +1,2 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          hunkHash: 'h',
          lines: [
            { type: 'add', content: 'x', oldLine: null, newLine: 1 },
            { type: 'add', content: 'y', oldLine: null, newLine: 2 },
          ],
        },
      ],
    });
    const result = validateAndClampAnchor([added], {
      filePath: 'src/new.ts',
      side: 'LEFT',
      startLine: 1,
      endLine: 2,
    });
    expect(result.side).toBe('RIGHT');
    expect(result.anchorType).toBe('line');
  });

  it('degrades unknown files, binary files and file-less anchors to file-level', () => {
    expect(
      validateAndClampAnchor([file()], { filePath: 'nope.ts', side: 'RIGHT', startLine: 1, endLine: 2 })
        .anchorType,
    ).toBe('file');
    expect(
      validateAndClampAnchor([file({ isBinary: true })], {
        filePath: 'src/a.ts',
        side: 'RIGHT',
        startLine: 1,
        endLine: 2,
      }).anchorType,
    ).toBe('file');
    const nullAnchor = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
    });
    expect(nullAnchor.anchorType).toBe('file');
    expect(nullAnchor.lineAdjustedNote).toBeNull();
  });

  it('normalizes reversed ranges', () => {
    const result = validateAndClampAnchor([file()], {
      filePath: 'src/a.ts',
      side: 'RIGHT',
      startLine: 12,
      endLine: 11,
    });
    expect(result.startLine).toBe(11);
    expect(result.endLine).toBe(12);
  });
});
