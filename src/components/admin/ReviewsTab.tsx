'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import toast, { Toaster } from 'react-hot-toast'; // ДОДАНО
import ConfirmModal from './ConfirmModal'; // Шлях до твого компонента

interface Review {
  _id: string;
  name: string;
  text: string;
  isApproved: boolean;
  createdAt: string;
}

function isReview(value: unknown): value is Review {
  const item = value as Partial<Review> | null;
  return !!item && typeof item._id === 'string' && typeof item.name === 'string' &&
    typeof item.text === 'string' && typeof item.isApproved === 'boolean';
}

export default function ReviewsTab() {
  const [reviews, setReviews] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true);

  // ДОДАНО: Стан для модалки видалення
  const [deleteModal, setDeleteModal] = useState<{
    isOpen: boolean;
    reviewId: string | null;
  }>({
    isOpen: false,
    reviewId: null,
  });

  const [cursor, setCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const pageLock = useRef(false);
  const mutations = useRef(new Set<string>());
  const removed = useRef(new Set<string>());
  type Action = 'delete' | boolean;
  const [pending, setPending] = useState<Record<string, Action>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  const fetchReviews = useCallback(async (after: string | null) => {
    if (pageLock.current) return;
    pageLock.current = true;
    setLoadError(false);
    if (after) setLoadingMore(true);
    else setLoading(true);
    try {
      const res = await fetch('/api/admin/reviews' + (after ? '?cursor=' + after : ''), { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const page: Review[] = await res.json();
      if (!Array.isArray(page) || !page.every(isReview)) throw new Error();
      setReviews((prev) => {
        const ids = new Set(prev.map(r => r._id));
        const result = [...prev];
        for (const review of page) {
          if (!removed.current.has(review._id) && !ids.has(review._id)) {
            ids.add(review._id);
            result.push(review);
          }
        }
        return result;
      });
      setCursor(res.headers.get('X-Next-Cursor'));
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
      setLoadingMore(false);
      pageLock.current = false;
    }
  }, []);

  useEffect(() => { void fetchReviews(null); }, [fetchReviews]);

  // One operation per review. Retry only the read if a write was ambiguous.
  const change = async (id: string, action: Action, checkOnly = false) => {
    if (mutations.current.has(id) || removed.current.has(id)) return;
    mutations.current.add(id);
    setBusy(prev => ({ ...prev, [id]: true }));
    const byId = '/api/admin/reviews?id=' + id;
    try {
      let confirmed = false;
      let actual: boolean | null = null;
      if (!checkOnly) {
        try {
          const res = action === 'delete'
            ? await fetch(byId, { method: 'DELETE' })
            : await fetch('/api/admin/reviews', {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id, isApproved: action }),
              });
          if (res.ok) {
            const body = await res.json();
            confirmed = action === 'delete'
              ? body?.deletedId === id
              : body?._id === id && body.isApproved === action;
            if (confirmed && action !== 'delete') actual = action;
          }
        } catch { /* Reconcile below without repeating the mutation. */ }
      }
      if (!confirmed) {
        const res = await fetch(byId, { cache: 'no-store' });
        if (res.status !== 404) {
          if (res.status !== 200) throw new Error();
          const body = await res.json();
          if (!isReview(body?.review) || body.review._id !== id) throw new Error();
          actual = body.review.isApproved;
        }
      }
      if (actual === null) {
        removed.current.add(id);
        setReviews(prev => prev.filter(r => r._id !== id));
      } else {
        const isApproved = actual;
        setReviews(prev => prev.map(r => r._id === id ? { ...r, isApproved } : r));
      }
      setPending(prev => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (actual !== (action === 'delete' ? null : action)) {
        toast.error(actual === null ? 'Відгук не знайдено' : 'Зміни не збереглися');
      } else {
        toast.success(actual === null ? 'Відгук видалено' : actual ? 'Відгук схвалено' : 'Відгук приховано');
      }
    } catch {
      setPending(prev => ({ ...prev, [id]: action }));
    } finally {
      mutations.current.delete(id);
      setBusy(prev => ({ ...prev, [id]: false }));
    }
  };

  if (loading)
    return (
      <div className="p-4 text-gray-500 animate-pulse">Завантаження...</div>
    );

  return (
    <div className="space-y-4">
      {/* ДОДАНО: Компонент для відображення тостів */}
      <Toaster position="top-right" toastOptions={{ duration: 3000 }} />

      {/* ДОДАНО: Наша нова модалка */}
      <ConfirmModal
        isOpen={deleteModal.isOpen}
        title="Видалення відгуку"
        message="Ви впевнені, що хочете видалити цей відгук? Цю дію неможливо скасувати."
        onCancel={() => setDeleteModal({ isOpen: false, reviewId: null })}
        onConfirm={() => { if (deleteModal.reviewId) void change(deleteModal.reviewId, 'delete'); }}
      />

      <h2 className="text-xl font-bold text-gray-800">Керування відгуками</h2>

      {reviews.length === 0 && !loadError && !cursor ? (
        <p className="text-gray-500 italic">Відгуків поки немає.</p>
      ) : (
        <div className="grid gap-4">
          {reviews.map((review) => (
            <div
              key={review._id}
              className={`p-5 rounded-2xl border transition-all ${
                review.isApproved
                  ? 'bg-white border-gray-100'
                  : 'bg-amber-50 border-amber-200'
              }`}
            >
              <div className="flex flex-col md:flex-row justify-between gap-4">
                <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="font-bold text-gray-900">
                      {review.name}
                    </span>
                    {!review.isApproved && (
                      <span className="text-[10px] bg-amber-200 text-amber-800 px-2 py-0.5 rounded-full uppercase font-bold">
                        Очікує
                      </span>
                    )}
                  </div>
                  <p className="text-gray-600 text-sm leading-relaxed">
                    {review.text}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    disabled={busy[review._id] || review._id in pending}
                    onClick={() => void change(review._id, !review.isApproved)}
                    className={`px-4 py-2 rounded-xl text-xs font-bold transition-all ${
                      review.isApproved
                        ? 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                        : 'bg-green-600 text-white hover:bg-green-700 shadow-sm'
                    }`}
                  >
                    {review.isApproved ? 'Приховати' : 'Схвалити'}
                  </button>
                  <button
                    disabled={busy[review._id] || review._id in pending}
                    onClick={() =>
                      setDeleteModal({ isOpen: true, reviewId: review._id })
                    }
                    className="p-2 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-xl transition-all"
                  >
                    Видалити
                  </button>
                </div>
              </div>
              {review._id in pending && (
                <div role="alert" className="text-sm mt-2">
                  Стан відгуку невідомий.{' '}
                  <button disabled={busy[review._id]} className="underline"
                    onClick={() => void change(review._id, pending[review._id], true)}>
                    Повторити перевірку
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {loadError && <p role="alert">Не вдалося завантажити відгуки.</p>}
      {(cursor || loadError) && (
        <button type="button" className="rounded-xl border py-3 px-5 text-sm font-bold"
          disabled={loadingMore} onClick={() => void fetchReviews(cursor)}>
          {loadingMore ? 'Завантаження...' : loadError ? 'Повторити завантаження' : 'Завантажити ще'}
        </button>
      )}
    </div>
  );
}
