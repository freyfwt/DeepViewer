import { create } from 'zustand';
import type { CommentSeverity, DiffSide, SseEvent } from '@deepviewer/shared';

export interface RunningTask {
  taskId?: string;
  message: string;
  current: number;
  total: number;
  startedAt?: number;
  lastToolCall?: string;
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
  diffLayout: 'unified' | 'split';
  viewFilter: 'all' | 'explanations' | 'reviews' | 'selected';
  severityFilter: CommentSeverity | 'all';
  fileOrderMode: 'reading_order' | 'file_tree';
  fileDrawerOpen: boolean;
  fileDrawerWidth: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  activeAnchor: ActiveAnchor | null;
  draftLineSelection: DraftLineSelection | null;
  activeDiscussionCommentId: string | null;
  runningTasks: Partial<Record<'sync' | 'explain' | 'review' | 'summary' | 'reviewSummary', RunningTask>>;

  setDiffLayout: (layout: 'unified' | 'split') => void;
  setViewFilter: (filter: 'all' | 'explanations' | 'reviews' | 'selected') => void;
  setSeverityFilter: (severity: CommentSeverity | 'all') => void;
  setFileOrderMode: (mode: 'reading_order' | 'file_tree') => void;
  setFileDrawerOpen: (open: boolean) => void;
  setFileDrawerWidth: (width: number) => void;
  setSidebarWidth: (width: number) => void;
  toggleSidebar: () => void;
  setActiveAnchor: (anchor: ActiveAnchor | null) => void;
  setDraftLineSelection: (selection: DraftLineSelection | null) => void;
  setActiveDiscussionCommentId: (id: string | null) => void;
  setRunningTask: (kind: keyof WorkbenchState['runningTasks'], task: RunningTask | null) => void;
  updateRunningTask: (
    kind: keyof WorkbenchState['runningTasks'],
    patch: Partial<RunningTask>,
  ) => void;
}

const FILE_DRAWER_WIDTH_KEY = 'deepviewer:fileDrawerWidth';
const SIDEBAR_WIDTH_KEY = 'deepviewer:sidebarWidth';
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
  diffLayout: 'unified',
  viewFilter: 'all',
  severityFilter: 'all',
  fileOrderMode: 'reading_order',
  fileDrawerOpen: false,
  fileDrawerWidth: loadStoredWidth(FILE_DRAWER_WIDTH_KEY, 340, 260, 760),
  sidebarCollapsed: false,
  sidebarWidth: loadStoredWidth(SIDEBAR_WIDTH_KEY, 240, 180, 480),
  activeAnchor: null,
  draftLineSelection: null,
  activeDiscussionCommentId: null,
  runningTasks: {},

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
  setActiveDiscussionCommentId: (activeDiscussionCommentId) => set({ activeDiscussionCommentId }),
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
      return { runningTasks: { ...s.runningTasks, [kind]: { ...existing, ...patch } } };
    }),
}));

/** 从 SSE 事件更新运行任务状态的工具函数 */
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
    store.setRunningTask(kind, {
      taskId: event.taskId,
      message: '任务已启动...',
      current: 0,
      total: 0,
      abortController,
    });
  } else if (event.type === 'progress') {
    store.updateRunningTask(kind, {
      message: event.message,
      ...(event.total > 0 ? { current: event.current, total: event.total } : {}),
    });
  } else if (event.type === 'tool_call') {
    store.updateRunningTask(kind, { lastToolCall: event.summary || event.tool });
  }
}
