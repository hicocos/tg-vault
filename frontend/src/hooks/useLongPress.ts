import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';

interface LongPressOptions {
  threshold: number;
  onLongPress: (event: PointerEvent) => void;
  onClick: () => void;
}

export function useLongPress({ threshold, onLongPress, onClick }: LongPressOptions) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  function stopTracking() {
    clearTimeout(timer.current);
    start.current = null;
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  return {
    onPointerDown(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0) return;
      stopTracking();
      suppressClick.current = false;
      start.current = { x: event.clientX, y: event.clientY };
      timer.current = setTimeout(() => {
        suppressClick.current = true;
        onLongPress(event);
      }, threshold);
    },
    onPointerMove(event: PointerEvent) {
      if (!start.current) return;
      if (Math.abs(event.clientX - start.current.x) > 12 || Math.abs(event.clientY - start.current.y) > 12) {
        suppressClick.current = true;
        stopTracking();
      }
    },
    onPointerUp: stopTracking,
    onPointerCancel: stopTracking,
    onPointerLeave: stopTracking,
    onClick(event: MouseEvent) {
      // Activate after the native click is dispatched so its release cannot hit the next folder.
      if (event.detail === 0 || !suppressClick.current) onClick();
    },
  };
}
