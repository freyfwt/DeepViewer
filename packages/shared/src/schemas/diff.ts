import { z } from 'zod';

export const DiffSideSchema = z.enum(['LEFT', 'RIGHT']);
export type DiffSide = z.infer<typeof DiffSideSchema>;

export const DiffLineSchema = z.object({
  type: z.enum(['context', 'add', 'delete']),
  content: z.string(), // 不含首字符 +/-/空格 与行尾 \n
  oldLine: z.number().int().nullable(),
  newLine: z.number().int().nullable(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

export const DiffHunkSchema = z.object({
  index: z.number().int(),
  header: z.string(), // 原样 @@ -a,b +c,d @@ ...
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  hunkHash: z.string(), // sha256(header + lines) 前 16 位
  lines: z.array(DiffLineSchema),
});
export type DiffHunk = z.infer<typeof DiffHunkSchema>;

export const DiffFileStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed']);
export type DiffFileStatus = z.infer<typeof DiffFileStatusSchema>;

export const DiffFileSchema = z.object({
  path: z.string(), // 新路径（删除文件时为旧路径）
  oldPath: z.string().nullable(), // 重命名时的旧路径
  status: DiffFileStatusSchema,
  isBinary: z.boolean(),
  isIgnored: z.boolean(), // 是否命中 ignorePatterns
  isNonBusiness: z.boolean(), // 是否命中 nonBusinessPatterns（测试/文档等）
  fileBlobSha: z.string(), // git rev-parse <head>:<path> 或 deleted 时的 base sha
  fileHunkHash: z.string(), // 该文件所有 hunkHash 拼接后的 sha256 前 16 位
  additions: z.number().int(),
  deletions: z.number().int(),
  hunks: z.array(DiffHunkSchema),
  legalLeftLines: z.array(z.number().int()), // GitHub API 合法 LEFT 行号集合（升序）
  legalRightLines: z.array(z.number().int()), // GitHub API 合法 RIGHT 行号集合（升序）
});
export type DiffFile = z.infer<typeof DiffFileSchema>;
