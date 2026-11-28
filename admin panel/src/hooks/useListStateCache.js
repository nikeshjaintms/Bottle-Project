import { useEffect, useLayoutEffect, useRef } from 'react';

const listStateCache = new Map();

const getActiveUserId = () => {
  try {
    const raw = localStorage.getItem('user');
    return raw ? String(JSON.parse(raw)?._id || '') : '';
  } catch {
    return '';
  }
};

export function getSavedListState(key) {
  if (!key) return null;
  const entry = listStateCache.get(key);
  if (!entry) return null;
  if (entry.userId && entry.userId !== getActiveUserId()) {
    listStateCache.delete(key);
    return null;
  }
  return entry;
}

export function saveListState(key, state) {
  if (!key) return;
  listStateCache.set(key, state ? { ...state, userId: getActiveUserId() } : null);
}

export function clearListState(key) {
  if (!key) return;
  listStateCache.delete(key);
}

export function useListScrollPersistence({
  cacheKey,
  tableSelector = '.table-responsive',
  savedState,
  getSnapshot,
  deps = []
}) {
  const scrollRef = useRef({
    windowX: savedState?.windowX || 0,
    windowY: savedState?.windowY || 0,
    tableScrollLeft: savedState?.tableScrollLeft || 0,
    tableScrollTop: savedState?.tableScrollTop || 0
  });
  const snapshotRef = useRef(getSnapshot);
  snapshotRef.current = getSnapshot;
  const restoredForKeyRef = useRef('');

  useEffect(() => {
    const onWinScroll = () => {
      scrollRef.current.windowX = window.scrollX;
      scrollRef.current.windowY = window.scrollY;
    };
    const onTableScroll = (e) => {
      const target = e.target;
      if (target && target.matches && target.matches(tableSelector)) {
        scrollRef.current.tableScrollLeft = target.scrollLeft;
        scrollRef.current.tableScrollTop = target.scrollTop;
      }
    };
    window.addEventListener('scroll', onWinScroll, { passive: true });
    document.addEventListener('scroll', onTableScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('scroll', onWinScroll);
      document.removeEventListener('scroll', onTableScroll, { capture: true });
    };
  }, [tableSelector]);

  useLayoutEffect(() => {
    if (!savedState || restoredForKeyRef.current === cacheKey) return;
    const el = document.querySelector(tableSelector);
    if (!el && !savedState.windowY && !savedState.windowX) return;
    restoredForKeyRef.current = cacheKey;
    const apply = () => {
      const box = document.querySelector(tableSelector);
      if (box) {
        box.scrollLeft = savedState.tableScrollLeft || 0;
        box.scrollTop = savedState.tableScrollTop || 0;
      }
      window.scrollTo(savedState.scrollX || savedState.windowX || 0, savedState.scrollY || savedState.windowY || 0);
    };
    apply();
    requestAnimationFrame(apply);
    setTimeout(apply, 60);
  }, [cacheKey, tableSelector, ...deps]);

  useEffect(() => {
    return () => {
      const box = document.querySelector(tableSelector);
      const snap = typeof snapshotRef.current === 'function' ? snapshotRef.current() : {};
      saveListState(cacheKey, {
        ...snap,
        windowX: scrollRef.current.windowX,
        windowY: scrollRef.current.windowY,
        tableScrollLeft: box ? box.scrollLeft : scrollRef.current.tableScrollLeft,
        tableScrollTop: box ? box.scrollTop : scrollRef.current.tableScrollTop
      });
    };
  }, [cacheKey, tableSelector]);

  const resetScroll = () => {
    scrollRef.current = { windowX: 0, windowY: 0, tableScrollLeft: 0, tableScrollTop: 0 };
    const box = document.querySelector(tableSelector);
    if (box) {
      box.scrollLeft = 0;
      box.scrollTop = 0;
    }
    window.scrollTo(0, 0);
  };

  return { scrollRef, resetScroll };
}
