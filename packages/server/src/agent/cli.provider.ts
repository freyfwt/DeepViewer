import { AppError } from '../errors.js';
import { eventsToAsyncIterable } from './builtin.provider.js';
import { runCliPrReviewTask } from './cli/pr-review-cli.js';
import { runCommentDiscussTask } from './tasks/comment-discuss.task.js';
import { runContextDiscussTask } from './tasks/context-discuss.task.js';
import { runBatchNonBusinessExplainTask, runFileExplainTask } from './tasks/file-explain.task.js';
import { runPrSummaryTask } from './tasks/pr-summary.task.js';
import { runReviewSummaryTask } from './tasks/review-summary.task.js';
import type { AgentInternalEvent, AgentProvider, AgentTaskInput, ResolvedProviderConfig } from './types.js';

export const cliAgentProvider: AgentProvider = {
  kind: 'cli_agent',
  runTask(providerConfig: ResolvedProviderConfig, input: AgentTaskInput, signal: AbortSignal) {
    return eventsToAsyncIterable<AgentInternalEvent>(async (emit) => {
      switch (input.kind) {
        case 'pr_summary':
          await runPrSummaryTask(providerConfig, input, signal, emit);
          break;
        case 'file_explanation':
          await runFileExplainTask(providerConfig, input, signal, emit);
          break;
        case 'file_explanation_batch':
          await runBatchNonBusinessExplainTask(providerConfig, input, signal, emit);
          break;
        case 'pr_review':
          // CLI backend automatically uses Whole-PR single delegation
          await runCliPrReviewTask(providerConfig, input, signal, emit);
          break;
        case 'comment_discuss':
          await runCommentDiscussTask(providerConfig, input, signal, emit);
          break;
        case 'context_discuss':
          await runContextDiscussTask(providerConfig, input, signal, emit);
          break;
        case 'review_summary':
          await runReviewSummaryTask(providerConfig, input, signal, emit);
          break;
        default: {
          const exhaustive: never = input;
          throw new AppError(400, 'VALIDATION_ERROR', `Unknown task type: ${JSON.stringify(exhaustive)}`);
        }
      }
    });
  },
};
