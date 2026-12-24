import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_DISCUSSION_DRAWER_WIDTH,
  MAX_DISCUSSION_DRAWER_WIDTH,
  MIN_DISCUSSION_DRAWER_WIDTH,
  useWorkbenchStore,
} from '../../stores/workbench.store.js';
import { cn } from '../ui/base.js';
import { useI18n } from '../../i18n/index.js';

/** 右侧 AI 讨论抽屉左边缘拖动条（支持左右拖动调宽，双击恢复默认 460px） */
export function DiscussionDrawerResizeHandle() {
  const { tr } = useI18n();
  const width = useWorkbenchStore((s) => s.discussionDrawerWidth);
  const setWidth = useWorkbenchStore((s) => s.setDiscussionDrawerWidth);
  const [resizing, setResizing] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cleanupRef.current?.();
  }, []);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    cleanupRef.current?.();
    const startX = e.clientX;
    const startWidth = Math.min(width, Math.max(MIN_DISCUSSION_DRAWER_WIDTH, window.innerWidth - 48));
    setResizing(true);
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(
        MAX_DISCUSSION_DRAWER_WIDTH,
        Math.max(MIN_DISCUSSION_DRAWER_WIDTH, window.innerWidth - 180),
      );
      const next = Math.max(
        MIN_DISCUSSION_DRAWER_WIDTH,
        Math.min(maxWidth, startWidth + (startX - ev.clientX)),
      );
      setWidth(next);
    };

    const cleanup = () => {
      setResizing(false);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      cleanupRef.current = null;
    };
    cleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title={tr(
        'Drag to resize discussion drawer width (double-click to reset)',
        '拖动调整讨论抽屉宽度（双击恢复默认）',
      )}
      onMouseDown={startResize}
      onDoubleClick={() => setWidth(DEFAULT_DISCUSSION_DRAWER_WIDTH)}
      className={cn(
        'absolute bottom-0 left-0 top-0 z-10 w-1.5 cursor-col-resize transition-colors',
        resizing ? 'bg-[#3b62d9]' : 'hover:bg-[#3b62d9]/60',
      )}
    />
  );
}
