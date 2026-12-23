/**
 * Strict JSON Schema definitions passed to CLI agents (--output-schema / --json-schema).
 * Kept in sync with Zod schemas in packages/server/src/agent/registry.ts.
 */
export const PR_SUMMARY_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['motivation', 'keyChanges', 'impact', 'readingOrder'],
  properties: {
    motivation: { type: 'string' },
    keyChanges: { type: 'array', items: { type: 'string' } },
    impact: { type: 'string' },
    readingOrder: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['filePath', 'category', 'reason'],
        properties: {
          filePath: { type: 'string' },
          category: { type: 'string', enum: ['core', 'adapter', 'config', 'test', 'docs'] },
          reason: { type: 'string' },
        },
      },
    },
  },
};

export const FILE_EXPLAIN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['granularityMode', 'blocks'],
  properties: {
    granularityMode: { type: 'string', enum: ['file', 'chunk'] },
    blocks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['granularity', 'side', 'startLine', 'endLine', 'title', 'content', 'meaning'],
        properties: {
          granularity: { type: 'string', enum: ['file', 'chunk'] },
          side: { type: 'string', enum: ['RIGHT', 'LEFT'] },
          startLine: { type: ['integer', 'null'] },
          endLine: { type: ['integer', 'null'] },
          title: { type: 'string' },
          content: { type: 'string' },
          meaning: { type: 'string' },
        },
      },
    },
  },
};

export const BATCH_FILE_EXPLAIN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['files'],
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['filePath', 'title', 'content', 'meaning'],
        properties: {
          filePath: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          meaning: { type: 'string' },
        },
      },
    },
  },
};

export const PR_REVIEW_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['comments'],
  properties: {
    comments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['filePath', 'side', 'startLine', 'endLine', 'severity', 'title', 'body'],
        properties: {
          filePath: { type: 'string' },
          side: { type: 'string', enum: ['RIGHT', 'LEFT'] },
          startLine: { type: ['integer', 'null'] },
          endLine: { type: ['integer', 'null'] },
          severity: { type: 'string', enum: ['blocker', 'bug', 'suggestion', 'nitpick', 'question'] },
          title: { type: 'string' },
          body: { type: 'string' },
        },
      },
    },
  },
};
