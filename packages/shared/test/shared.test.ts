import { describe, it, expect } from 'vitest';
import {
  parsePrReference,
  parseRepoReference,
  AppSettingsSchema,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_NON_BUSINESS_PATTERNS,
  DEFAULT_PROMPTS_EN,
  DEFAULT_PROMPTS_ZH,
  getDefaultPrompts,
  isDefaultPromptValue,
} from '../src/index.js';

describe('parsePrReference', () => {
  it('parses full GitHub PR URL with suffixes', () => {
    expect(parsePrReference('https://github.com/octocat/hello/pull/123')).toEqual({
      host: 'github',
      owner: 'octocat',
      repo: 'hello',
      prNumber: 123,
    });
    expect(parsePrReference('https://github.com/octocat/hello/pull/123/files')).toEqual({
      host: 'github',
      owner: 'octocat',
      repo: 'hello',
      prNumber: 123,
    });
    expect(parsePrReference('https://github.com/a/b/pull/9?diff=split#issuecomment-1')).toEqual({
      host: 'github',
      owner: 'a',
      repo: 'b',
      prNumber: 9,
    });
  });

  it('parses shorthand owner/repo#123', () => {
    expect(parsePrReference('facebook/react#42')).toEqual({
      host: 'github',
      owner: 'facebook',
      repo: 'react',
      prNumber: 42,
    });
  });

  it('parses plain number with fallback repo', () => {
    expect(parsePrReference('77', { owner: 'x', repo: 'y' })).toEqual({
      host: 'github',
      owner: 'x',
      repo: 'y',
      prNumber: 77,
    });
    expect(parsePrReference('#13', { owner: 'x', repo: 'y' })).toEqual({
      host: 'github',
      owner: 'x',
      repo: 'y',
      prNumber: 13,
    });
  });

  it('returns null without fallback repo for bare numbers', () => {
    expect(parsePrReference('77')).toBeNull();
    expect(parsePrReference('not-a-pr')).toBeNull();
    expect(parsePrReference('')).toBeNull();
  });
});

describe('parseRepoReference', () => {
  it('parses owner/repo shorthand', () => {
    expect(parseRepoReference('vercel/next.js')).toEqual({ owner: 'vercel', repo: 'next.js' });
  });

  it('parses GitHub URL with .git suffix', () => {
    expect(parseRepoReference('https://github.com/foo/bar.git')).toEqual({
      owner: 'foo',
      repo: 'bar',
    });
    expect(parseRepoReference('https://github.com/foo/bar/')).toEqual({
      owner: 'foo',
      repo: 'bar',
    });
  });

  it('returns null on invalid input', () => {
    expect(parseRepoReference('justonechunk')).toBeNull();
    expect(parseRepoReference('')).toBeNull();
  });
});

describe('AppSettingsSchema', () => {
  it('applies documented defaults', () => {
    const settings = AppSettingsSchema.parse({
      cacheDir: null,
      ignorePatterns: DEFAULT_IGNORE_PATTERNS,
      nonBusinessPatterns: DEFAULT_NON_BUSINESS_PATTERNS,
      prompts: {
        summaryPrompt: 'a',
        explainGranularityPrompt: 'b',
        reviewPrompt: 'c',
        reviewSummaryPrompt: 'd',
      },
    });
    expect(settings.uiLang).toBe('en');
    expect(settings.cacheRetentionDays).toBe(14);
    expect(settings.githubAuthMode).toBe('none');
    expect(settings.hasGithubPat).toBe(false);
    expect(settings.defaultSummaryLang).toBe('en');
    expect(settings.defaultExplainProviderId).toBeNull();
    expect(settings.defaultReviewProviderId).toBeNull();
  });

  it('provides English and Chinese default prompts with helper checks', () => {
    expect(getDefaultPrompts('en')).toEqual(DEFAULT_PROMPTS_EN);
    expect(getDefaultPrompts('zh')).toEqual(DEFAULT_PROMPTS_ZH);
    expect(isDefaultPromptValue('reviewPrompt', DEFAULT_PROMPTS_EN.reviewPrompt)).toBe(true);
    expect(isDefaultPromptValue('reviewPrompt', DEFAULT_PROMPTS_ZH.reviewPrompt)).toBe(true);
    expect(isDefaultPromptValue('reviewPrompt', 'custom prompt')).toBe(false);
  });

  it('rejects invalid cacheRetentionDays', () => {
    expect(() =>
      AppSettingsSchema.parse({
        cacheDir: '/tmp/x',
        cacheRetentionDays: 0,
        ignorePatterns: [],
        nonBusinessPatterns: [],
        prompts: {
          summaryPrompt: 'a',
          explainGranularityPrompt: 'b',
          reviewPrompt: 'c',
          reviewSummaryPrompt: 'd',
        },
      }),
    ).toThrow();
  });
});
