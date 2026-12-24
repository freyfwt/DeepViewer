import { create } from 'zustand';
import type {
  CommentSeverity,
  ContextDiscussionTargetType,
  DiffSide,
  ExplanationBlock,
  FileReview,
  SseEvent,
  TaskTraceEntry,
  UiLang,
} from '@deepviewer/shared';

export interface ActiveContextDiscussion {
  targetType: ContextDiscussionTargetType;
  targetKey: string;
  filePath: string;
  block?: ExplanationBlock;
  fileReview?: FileReview;
}

const MAX_CLIENT_TRACES = 80;
const MAX_CLIENT_REASONING = 2_400;

export interface RunningTask {
  taskId?: string;
  message: string;
  current: number;
  total: number;
  startedAt?: number;
  lastToolCall?: string;
  traces?: TaskTraceEntry[];
  latestReasoning?: string;
  reasoningByFile?: Record<string, string>;
  latestMessageByFile?: Record<string, string>;
  abortController: AbortController;
}

export interface ActiveAnchor {
  filePath: string;
  side: DiffSide;
  startLine: number | null;
  endLine: number | null;
  cardId?: string;
}

export interface DraftLineSelection {
  filePath: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
}

interface WorkbenchState {
  uiLang: UiLang;
  diffLayout: 'unified' | 'split';
  viewFilter: 'all' | 'explanations' | 'reviews' | 'selected';
  severityFilter: CommentSeverity | 'all';
  fileOrderMode: 'reading_order' | 'file_tree';
  fileDrawerOpen: boolean;
  fileDrawerWidth: number;
  diffSplitRatio: number;
  discussionDrawerWidth: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  activeAnchor: ActiveAnchor | null;
  draftLineSelection: DraftLineSelection | null;
  activeDiscussionCommentId: string | null;
  activeContextDiscussion: ActiveContextDiscussion | null;
  runningTasks: Partial<Record<'sync' | 'explain' | 'review' | 'summary' | 'reviewSummary', RunningTask>>;

  setUiLang: (lang: UiLang) => void;
  setDiffLayout: (layout: 'unified' | 'split') => void;
  setViewFilter: (filter: 'all' | 'explanations' | 'reviews' | 'selected') => void;
  setSeverityFilter: (severity: CommentSeverity | 'all') => void;
  setFileOrderMode: (mode: 'reading_order' | 'file_tree') => void;
  setFileDrawerOpen: (open: boolean) => void;
  setFileDrawerWidth: (width: number) => void;
  setDiffSplitRatio: (ratio: number) => void;
  setDiscussionDrawerWidth: (width: number) => void;
  setSidebarWidth: (width: number) => void;
  toggleSidebar: () => void;
  setActiveAnchor: (anchor: ActiveAnchor | null) => void;
  setDraftLineSelection: (selection: DraftLineSelection | null) => void;
  setActiveDiscussionCommentId: (id: string | null) => void;
  setActiveContextDiscussion: (target: ActiveContextDiscussion | null) => void;
  setRunningTask: (kind: keyof WorkbenchState['runningTasks'], task: RunningTask | null) => void;
  updateRunningTask: (
    kind: keyof WorkbenchState['runningTasks'],
    patch: Partial<RunningTask> | ((prev: RunningTask) => Partial<RunningTask>),
  ) => void;
}

const UI_LANG_KEY = 'deepviewer:uiLang';
const FILE_DRAWER_WIDTH_KEY = 'deepviewer:fileDrawerWidth';
const DIFF_SPLIT_RATIO_KEY = 'deepviewer:diffSplitRatio';
const DISCUSSION_DRAWER_WIDTH_KEY = 'deepviewer:discussionDrawerWidth';
const SIDEBAR_WIDTH_KEY = 'deepviewer:sidebarWidth';

export const DEFAULT_DIFF_SPLIT_RATIO = 0.614;
export const MIN_DIFF_SPLIT_RATIO = 0.25;
export const MAX_DIFF_SPLIT_RATIO = 0.8;

export const DEFAULT_DISCUSSION_DRAWER_WIDTH = 460;
export const MIN_DISCUSSION_DRAWER_WIDTH = 340;
export const MAX_DISCUSSION_DRAWER_WIDTH = 960;

function syncDocumentLang(lang: UiLang): void {
  try {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    }
  } catch {
    // ignore
  }
}

function loadStoredUiLang(): UiLang {
  try {
    const raw = localStorage.getItem(UI_LANG_KEY);
    if (raw === 'zh' || raw === 'en') {
      syncDocumentLang(raw);
      return raw;
    }
  } catch {
    // ignore
  }
  syncDocumentLang('en');
  return 'en';
}
function loadStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // ignore
  }
  return fallback;
}

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  uiLang: loadStoredUiLang(),
  diffLayout: 'unified',
  viewFilter: 'all',
  severityFilter: 'all',
  fileOrderMode: 'reading_order',
  fileDrawerOpen: false,
  fileDrawerWidth: loadStoredWidth(FILE_DRAWER_WIDTH_KEY, 340, 260, 760),
  diffSplitRatio: loadStoredWidth(
    DIFF_SPLIT_RATIO_KEY,
    DEFAULT_DIFF_SPLIT_RATIO,
    MIN_DIFF_SPLIT_RATIO,
    MAX_DIFF_SPLIT_RATIO,
  ),
  discussionDrawerWidth: loadStoredWidth(
    DISCUSSION_DRAWER_WIDTH_KEY,
    DEFAULT_DISCUSSION_DRAWER_WIDTH,
    MIN_DISCUSSION_DRAWER_WIDTH,
    MAX_DISCUSSION_DRAWER_WIDTH,
  ),
  sidebarCollapsed: false,
  sidebarWidth: loadStoredWidth(SIDEBAR_WIDTH_KEY, 240, 180, 480),
  activeAnchor: null,
  draftLineSelection: null,
  activeDiscussionCommentId: null,
  activeContextDiscussion: null,
  runningTasks: {},

  setUiLang: (uiLang) => {
    try {
      localStorage.setItem(UI_LANG_KEY, uiLang);
    } catch {
      // ignore
    }
    syncDocumentLang(uiLang);
    set({ uiLang });
  },
  setDiffLayout: (diffLayout) => set({ diffLayout }),
  setViewFilter: (viewFilter) => set({ viewFilter }),
  setSeverityFilter: (severityFilter) => set({ severityFilter }),
  setFileOrderMode: (fileOrderMode) => set({ fileOrderMode }),
  setFileDrawerOpen: (fileDrawerOpen) => set({ fileDrawerOpen }),
  setFileDrawerWidth: (width) => {
    const clamped = Math.max(260, Math.min(760, Math.round(width)));
    try {
      localStorage.setItem(FILE_DRAWER_WIDTH_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ fileDrawerWidth: clamped });
  },
  setDiffSplitRatio: (ratio) => {
    const clamped = Math.max(
      MIN_DIFF_SPLIT_RATIO,
      Math.min(MAX_DIFF_SPLIT_RATIO, Math.round(ratio * 1000) / 1000),
    );
    try {
      localStorage.setItem(DIFF_SPLIT_RATIO_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ diffSplitRatio: clamped });
  },
  setDiscussionDrawerWidth: (width) => {
    const clamped = Math.max(
      MIN_DISCUSSION_DRAWER_WIDTH,
      Math.min(MAX_DISCUSSION_DRAWER_WIDTH, Math.round(width)),
    );
    try {
      localStorage.setItem(DISCUSSION_DRAWER_WIDTH_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ discussionDrawerWidth: clamped });
  },
  setSidebarWidth: (width) => {
    const clamped = Math.max(180, Math.min(480, Math.round(width)));
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ sidebarWidth: clamped });
  },
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  setActiveAnchor: (activeAnchor) => set({ activeAnchor }),
  setDraftLineSelection: (draftLineSelection) => set({ draftLineSelection }),
  setActiveDiscussionCommentId: (activeDiscussionCommentId) =>
    set((s) => ({
      activeDiscussionCommentId,
      ...(activeDiscussionCommentId ? { activeContextDiscussion: null } : { activeContextDiscussion: s.activeContextDiscussion }),
    })),
  setActiveContextDiscussion: (activeContextDiscussion) =>
    set((s) => ({
      activeContextDiscussion,
      ...(activeContextDiscussion ? { activeDiscussionCommentId: null } : { activeDiscussionCommentId: s.activeDiscussionCommentId }),
    })),
  setRunningTask: (kind, task) =>
    set((s) => {
      const runningTasks = { ...s.runningTasks };
      if (task === null) {
        delete runningTasks[kind];
      } else {
        const prev = runningTasks[kind];
        const preservedStart =
          task.startedAt ??
          (prev && prev.taskId && prev.taskId === task.taskId ? prev.startedAt : Date.now());
        runningTasks[kind] = { ...task, startedAt: preservedStart };
      }
      return { runningTasks };
    }),
  updateRunningTask: (kind, patch) =>
    set((s) => {
      const existing = s.runningTasks[kind];
      if (!existing) return s;
      const nextPatch = typeof patch === 'function' ? patch(existing) : patch;
      return { runningTasks: { ...s.runningTasks, [kind]: { ...existing, ...nextPatch } } };
    }),
}));

/** 从 SSE 事件更新运行任务状态的工具函数（含轨迹时间线与实时思考流） */
export function applyTaskEvent(
  kind: keyof WorkbenchState['runningTasks'],
  event: SseEvent,
  store: {
    setRunningTask: WorkbenchState['setRunningTask'];
    updateRunningTask: WorkbenchState['updateRunningTask'];
  },
  abortController: AbortController,
): void {
  if (event.type === 'task_started') {
    const lang = useWorkbenchStore.getState().uiLang;
    store.setRunningTask(kind, {
      taskId: event.taskId,
      message: lang === 'zh' ? '任务已启动...' : 'Task started...',
      current: 0,
      total: 0,
      traces: [],
      latestReasoning: '',
      reasoningByFile: {},
      latestMessageByFile: {},
      abortController,
    });
  } else if (event.type === 'progress') {
    store.updateRunningTask(kind, (prev) => {
      const next: Partial<RunningTask> = {
        message: event.message,
        ...(event.total > 0 ? { current: event.current, total: event.total } : {}),
      };
      if (event.filePaths && event.filePaths.length > 0) {
        const byFile = { ...(prev.latestMessageByFile ?? {}) };
        for (const fp of event.filePaths) byFile[fp] = event.message;
        next.latestMessageByFile = byFile;
      }
      if (event.stage !== 'llm_heartbeat' && event.message) {
        const prevTraces = prev.traces ?? [];
        const entry: TaskTraceEntry = {
          kind: event.stage === 'llm_step' ? 'step' : 'info',
          label: event.message,
          ...(event.filePaths ? { filePaths: event.filePaths } : {}),
          at: Date.now(),
        };
        next.traces = [...prevTraces, entry].slice(-MAX_CLIENT_TRACES);
      }
      return next;
    });
  } else if (event.type === 'tool_call') {
    const label = event.summary || event.tool;
    store.updateRunningTask(kind, (prev) => ({
      lastToolCall: label,
      traces: [
        ...(prev.traces ?? []),
        {
          kind: 'tool' as const,
          label,
          tool: event.tool,
          ...(event.filePaths ? { filePaths: event.filePaths } : {}),
          at: Date.now(),
        },
      ].slice(-MAX_CLIENT_TRACES),
    }));
  } else if (event.type === 'reasoning_delta') {
    store.updateRunningTask(kind, (prev) => {
      const baseGlobal = event.reset ? '' : (prev.latestReasoning ?? '');
      const latestReasoning = `${baseGlobal}${event.delta}`.slice(-MAX_CLIENT_REASONING);
      let reasoningByFile = prev.reasoningByFile;
      if (event.filePaths && event.filePaths.length > 0) {
        reasoningByFile = { ...(prev.reasoningByFile ?? {}) };
        for (const fp of event.filePaths) {
          const base = event.reset ? '' : (reasoningByFile[fp] ?? '');
          reasoningByFile[fp] = `${base}${event.delta}`.slice(-MAX_CLIENT_REASONING);
        }
      }
      return { latestReasoning, ...(reasoningByFile ? { reasoningByFile } : {}) };
    });
  }
}
