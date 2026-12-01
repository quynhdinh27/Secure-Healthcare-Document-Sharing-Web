import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const EPS = 0.5;

function boxesClose(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= EPS
    && Math.abs(a.y - b.y) <= EPS
    && Math.abs(a.w - b.w) <= EPS
    && Math.abs(a.h - b.h) <= EPS
  );
}

export function useSlidingTabIndicator({ activeKey, enabled = true, deps = [] }) {
  const listRef = useRef(null);
  const indRef = useRef(null);
  const itemRefs = useRef(new Map());
  const prevTargetRef = useRef(null);
  const rafRef = useRef([0, 0]);
  const animTimerRef = useRef(0);
  const isAnimatingRef = useRef(false);
  const [ind, setInd] = useState({
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    sx: 1,
    sy: 1,
    jump: true,
    ready: false,
  });

  const setItemRef = useCallback((key) => (el) => {
    if (el) itemRefs.current.set(key, el);
    else itemRefs.current.delete(key);
  }, []);

  const readBox = useCallback((el, list) => {
    const listRect = list.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    return {
      x: elRect.left - listRect.left - list.clientLeft,
      y: elRect.top - listRect.top - list.clientTop,
      w: elRect.width,
      h: elRect.height,
    };
  }, []);

  const clearAnimFlags = useCallback(() => {
    window.clearTimeout(animTimerRef.current);
    animTimerRef.current = 0;
    isAnimatingRef.current = false;
  }, []);

  const measure = useCallback((animate = false) => {
    if (!enabled) return;

    const list = listRef.current;
    const btn = itemRefs.current.get(activeKey);
    if (!list || !btn) return;

    const next = readBox(btn, list);
    if (next.w <= 0 || next.h <= 0) return;

    // Do not cancel or snap an in-flight slide if ResizeObserver/resize/fonts fires with unchanged target geometry
    if (!animate && isAnimatingRef.current && boxesClose(next, prevTargetRef.current)) {
      return;
    }

    cancelAnimationFrame(rafRef.current[0]);
    cancelAnimationFrame(rafRef.current[1]);

    // Capture the live rendered mid-flight indicator box before interrupting it
    let start = prevTargetRef.current;
    const indEl = indRef.current;
    if (animate && indEl && prevTargetRef.current) {
      const live = readBox(indEl, list);
      if (live.w > 0 && live.h > 0) {
        start = live;
      }
    }

    prevTargetRef.current = next;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const changed = start && !boxesClose(start, next);

    if (animate && start && !reduced && changed) {
      clearAnimFlags();
      isAnimatingRef.current = true;
      setInd({
        x: start.x,
        y: start.y,
        w: next.w,
        h: next.h,
        sx: start.w / next.w,
        sy: start.h / next.h,
        jump: true,
        ready: true,
      });
      rafRef.current[0] = requestAnimationFrame(() => {
        rafRef.current[1] = requestAnimationFrame(() => {
          setInd({
            x: next.x,
            y: next.y,
            w: next.w,
            h: next.h,
            sx: 1,
            sy: 1,
            jump: false,
            ready: true,
          });
          animTimerRef.current = window.setTimeout(() => {
            isAnimatingRef.current = false;
            animTimerRef.current = 0;
          }, 320);
        });
      });
      return;
    }

    clearAnimFlags();
    setInd({
      x: next.x,
      y: next.y,
      w: next.w,
      h: next.h,
      sx: 1,
      sy: 1,
      jump: true,
      ready: true,
    });
  }, [activeKey, enabled, readBox, clearAnimFlags]);

  const measureRef = useRef(measure);
  measureRef.current = measure;

  // Clear animation flag promptly when CSS transition finishes
  useEffect(() => {
    const indEl = indRef.current;
    if (!enabled || !indEl) return undefined;
    const onEnd = (e) => {
      if (e.propertyName === 'transform') {
        clearAnimFlags();
      }
    };
    indEl.addEventListener('transitionend', onEnd);
    return () => indEl.removeEventListener('transitionend', onEnd);
  }, [enabled, clearAnimFlags]);

  // Animate smoothly on activeKey change
  useLayoutEffect(() => {
    if (!enabled) {
      prevTargetRef.current = null;
      clearAnimFlags();
      return;
    }
    measure(Boolean(prevTargetRef.current));
  }, [measure, enabled, clearAnimFlags]);

  // Snap cleanly when dynamic content deps change tab sizes
  useLayoutEffect(() => {
    if (!enabled) return;
    measureRef.current(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  // Observe both list container AND each tab button, plus window resize and fonts.ready
  useEffect(() => {
    const list = listRef.current;
    if (!enabled || !list) return undefined;

    let firstCallback = true;
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
        if (firstCallback) {
          firstCallback = false;
          return;
        }
        measureRef.current(false);
      })
      : null;

    if (ro) {
      ro.observe(list);
      for (const btn of itemRefs.current.values()) {
        ro.observe(btn);
      }
    }

    const onResize = () => measureRef.current(false);
    window.addEventListener('resize', onResize);

    let cancelled = false;
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!cancelled) measureRef.current(false);
      });
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current[0]);
      cancelAnimationFrame(rafRef.current[1]);
      clearAnimFlags();
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [enabled, clearAnimFlags]);

  return {
    listRef,
    indRef,
    setItemRef,
    ind,
  };
}
