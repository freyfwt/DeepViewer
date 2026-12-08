import { detectGhCliToken, resolveGithubTokenWithFallback } from './github-auth.js';
import { createGithubProvider } from './github.provider.js';
import { getSettings } from '../db/repositories/settings.repo.js';
import type { GitHostProvider } from './types.js';

/** 默认从设置解析 Token 的鉴权工厂 */
async function defaultGetAuth() {
  const settings = getSettings();
  return resolveGithubTokenWithFallback(settings.githubAuthMode);
}

let instance: GitHostProvider = createGithubProvider(defaultGetAuth);

/** 测试可注入 mock provider */
export function setGithubProviderForTest(provider: GitHostProvider): void {
  instance = provider;
}

export function resetGithubProvider(): void {
  instance = createGithubProvider(defaultGetAuth);
}

export const githubProvider: GitHostProvider = new Proxy({} as GitHostProvider, {
  get(_target, prop) {
    const value = Reflect.get(instance as object, prop);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});

export { detectGhCliToken };
