export interface PrReference {
  host: 'github';
  owner: string;
  repo: string;
  prNumber: number;
}

/**
 * 解析 3 种 PR 引用输入：
 * 1. 完整 URL：https://github.com/owner/repo/pull/123（允许末尾带 /files、/commits、query 或 hash）
 * 2. 简写：owner/repo#123
 * 3. 纯数字或 #123（当 fallbackRepo 存在时解析为该仓库的 PR 号）
 */
export function parsePrReference(
  input: string,
  fallbackRepo?: { owner: string; repo: string },
): PrReference | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. 完整 URL
  const urlMatch = trimmed.match(
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch) {
    return {
      host: 'github',
      owner: urlMatch[1]!,
      repo: urlMatch[2]!.replace(/\.git$/i, ''),
      prNumber: Number(urlMatch[3]),
    };
  }

  // 2. 简写 owner/repo#123
  const shorthandMatch = trimmed.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  if (shorthandMatch) {
    return {
      host: 'github',
      owner: shorthandMatch[1]!,
      repo: shorthandMatch[2]!,
      prNumber: Number(shorthandMatch[3]),
    };
  }

  // 3. 纯数字或 #123
  const numberMatch = trimmed.match(/^#?(\d+)$/);
  if (numberMatch && fallbackRepo) {
    return {
      host: 'github',
      owner: fallbackRepo.owner,
      repo: fallbackRepo.repo,
      prNumber: Number(numberMatch[1]),
    };
  }

  return null;
}

/** 解析 owner/repo、GitHub HTTPS/无协议 URL 或 SSH URL */
export function parseRepoReference(
  input: string,
): { owner: string; repo: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. HTTPS 或无协议 github.com/owner/repo
  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i,
  );
  if (urlMatch) {
    return { owner: urlMatch[1]!, repo: urlMatch[2]! };
  }

  // 2. SSH 格式 git@github.com:owner/repo.git
  const sshMatch = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (sshMatch) {
    return { owner: sshMatch[1]!, repo: sshMatch[2]! };
  }

  // 3. 简写 owner/repo（容忍末尾 / 或 .git）
  const shorthandMatch = trimmed.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (shorthandMatch) {
    return { owner: shorthandMatch[1]!, repo: shorthandMatch[2]! };
  }

  return null;
}
