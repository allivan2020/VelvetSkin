import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovedReview } from '@/lib/review-date';

type Side = 'older' | 'newer';
type Window = {
  items: ApprovedReview[];
  // Unread reviews lie between items[gap - 1] and items[gap].
  gap: number;
  older: string | null;
  newer: string | null;
  index: number;
};

async function readPage(cursor: string | null, reverse: boolean) {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  if (reverse) {
    params.set('reverse', '1');
    if (!cursor) params.set('limit', '1');
  }
  const response = await fetch('/api/reviews?' + params, { cache: 'no-store' });
  if (!response.ok) throw new Error('Review request failed');
  const items: ApprovedReview[] = await response.json();
  if (!Array.isArray(items) || items.some((item) =>
    !item || typeof item._id !== 'string' || typeof item.text !== 'string' ||
    typeof item.name !== 'string')) throw new Error('Invalid review page');
  return { items, cursor: response.headers.get('X-Next-Cursor') };
}

function step(view: Window, delta: number) {
  return (view.index + delta + view.items.length) % view.items.length;
}

export function useReviewPages(initial: ApprovedReview[], cursor: string | null, failed: boolean) {
  const [view, setView] = useState<Window>({
    items: initial, gap: initial.length, older: cursor, newer: null, index: 0,
  });
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>(failed ? 'error' : 'ready');
  const [failure, setFailure] = useState<Side | null>(null);
  const fetching = useRef<Side | 'initial' | null>(null);
  const waiting = useRef<Side | null>(null);

  const loadReviews = async () => {
    if (fetching.current) return;
    fetching.current = 'initial';
    setLoadState('loading');
    try {
      const page = await readPage(null, false);
      setView({ items: page.items, gap: page.items.length, older: page.cursor, newer: null, index: 0 });
      setLoadState('ready');
    } catch {
      setLoadState('error');
    } finally {
      fetching.current = null;
    }
  };

  const fetchMore = useCallback(async (side: Side) => {
    if (fetching.current || !view.older) return;
    fetching.current = side;
    const reverse = side === 'newer';
    try {
      const page = await readPage(view[side], reverse);
      const advance = waiting.current === side;
      if (advance) waiting.current = null;
      setView((prev) => {
        const ids = new Set(prev.items.map(item => item._id));
        const extra: ApprovedReview[] = [];
        for (const item of page.items) {
          if (ids.has(item._id)) break;
          extra.push(item);
        }
        const complete = !page.cursor || extra.length !== page.items.length;
        const items = [...prev.items.slice(0, prev.gap),
          ...(reverse ? extra.reverse() : extra), ...prev.items.slice(prev.gap)];
        const next = {
          ...prev, items, [side]: page.cursor,
          gap: prev.gap + (reverse ? 0 : extra.length),
          index: prev.index + (prev.index >= prev.gap ? extra.length : 0),
        };
        if (complete) next.older = null;
        if (advance) next.index = step(next, reverse ? -1 : 1);
        return next;
      });
      setFailure(null);
    } catch {
      setFailure(side);
    } finally {
      fetching.current = null;
    }
  }, [view]);

  // The left neighbor at the start is the very last published review.
  // Read just that one when the carousel enters the viewport.
  useEffect(() => {
    const section = document.getElementById('reviews');
    if (!section || !view.older || view.newer || failure || view.index !== 0) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer.disconnect();
        void fetchMore('newer');
      }
    });
    observer.observe(section);
    return () => observer.disconnect();
  }, [view, fetchMore, failure]);

  useEffect(() => {
    if (!view.older || failure) return;
    const distance = view.gap - view.index;
    if (waiting.current) void fetchMore(waiting.current);
    else if (distance > 0 && distance <= 3) void fetchMore('older');
    else if (distance <= 0 && distance >= -2) void fetchMore('newer');
  }, [view, fetchMore, failure]);

  function move(delta: 1 | -1) {
    const side = delta === 1 ? 'older' : 'newer';
    const atEdge = delta === 1 ? view.index === view.gap - 1 : view.index === view.gap % view.items.length;
    if (view.older && atEdge) {
      waiting.current = side;
      void fetchMore(side);
      return;
    }
    waiting.current = null;
    setView(prev => ({ ...prev, index: step(prev, delta) }));
  }

  return {
    reviews: view.items, activeIndex: view.index, loadReviews, loadState,
    nextReview: () => move(1), prevReview: () => move(-1),
    retryPage: failure ? () => void fetchMore(failure) : null,
    gap: view.older ? view.gap : null,
  };
}
