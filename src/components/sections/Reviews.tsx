'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Turnstile, type TurnstileInstance } from '@marsidev/react-turnstile';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import {
  formatReviewDateUTC,
  type ApprovedReview,
} from '@/lib/review-date';
import {
  carouselCardMotion,
  carouselDragEnded,
  carouselDragMoved,
  carouselDragStarted,
  carouselPointerCancelled,
  createCarouselClickGuard,
  isTextOverflowing,
  shouldIgnoreCarouselClick,
  shouldShowCarouselNav,
} from '@/lib/reviews-carousel';
import {
  canSubmitReview,
  captchalessRetryAllowed,
  createReviewIdempotencyKey,
  fingerprintReviewPayload,
  nextCaptchaErrorAfterTurnstileEvent,
  reviewModalCloseAction,
  reviewSubmitOutcome,
  shouldApplyReviewCloseTimer,
} from '@/lib/review-submit-key';

const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '0x4AAAAAACppbzwvZa1GFBX5';

function ReviewQuote({
  id,
  text,
  onOverflowChange,
}: {
  id: string;
  text: string;
  onOverflowChange: (id: string, overflowing: boolean) => void;
}) {
  const ref = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const measure = () => {
      onOverflowChange(id, isTextOverflowing(el.scrollHeight, el.clientHeight));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [id, text, onOverflowChange]);

  return (
    <p
      ref={ref}
      className="font-cormorant italic text-[19px] md:text-[21px] leading-[1.55] text-brand-ink/80 mb-4 relative z-10 line-clamp-6 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
    >
      “{text}”
    </p>
  );
}

interface ReviewType {
  _id: string;
  name: string;
  text: string;
  createdAt: string;
  formattedDate?: string;
  source?: string;
  link?: string;
}

const Reviews = ({
  initialReviews = [],
  initialStatus = 'ready',
}: {
  initialReviews?: ApprovedReview[];
  initialStatus?: 'ready' | 'error';
}) => {
  const t = useTranslations('Reviews');

  const [reviews, setReviews] = useState<ReviewType[]>(initialReviews);
  const [loadState, setLoadState] = useState<
    'loading' | 'ready' | 'error'
  >(initialStatus === 'error' ? 'error' : 'ready');
  const [activeIndex, setActiveIndex] = useState(0);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [fullReview, setFullReview] = useState<ReviewType | null>(null);
  const [overflowById, setOverflowById] = useState<Record<string, boolean>>({});
  const clickGuardRef = useRef(createCarouselClickGuard());
  const prevOffsetRef = useRef<Record<string, number>>({});
  const fullReviewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const fullReviewCloseRef = useRef<HTMLButtonElement | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [formData, setFormData] = useState({ name: '', text: '' });
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const turnstileRef = useRef<TurnstileInstance>(null);
  const submittingRef = useRef(false);
  const idempotencyKeyRef = useRef(createReviewIdempotencyKey());
  const payloadFingerprintRef = useRef('');
  const captchalessFingerprintRef = useRef('');
  const allowCaptchalessRetryRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modalSessionRef = useRef(0);
  const [allowCaptchalessRetry, setAllowCaptchalessRetry] = useState(false);

  const loadReviews = async () => {
    setLoadState('loading');
    try {
      const response = await fetch('/api/reviews', { cache: 'no-store' });
      if (!response.ok) {
        setLoadState('error');
        return;
      }
      const data = await response.json();
      if (!Array.isArray(data)) {
        setLoadState('error');
        return;
      }
      setReviews(
        (data as ReviewType[]).map((review) => ({
          ...review,
          formattedDate:
            review.formattedDate || formatReviewDateUTC(review.createdAt),
        })),
      );
      setActiveIndex(0);
      setLoadState('ready');
    } catch (error) {
      console.error('Error loading reviews', error);
      setLoadState('error');
    }
  };

  const clearCloseTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const finishSuccessfulSession = useCallback(() => {
    clearCloseTimer();
    modalSessionRef.current += 1;
    setIsSubmitted(false);
    setFormData({ name: '', text: '' });
    setSubmitError(null);
    setCaptchaError(null);
    setCaptchaToken(null);
    turnstileRef.current?.reset();
    idempotencyKeyRef.current = createReviewIdempotencyKey();
    payloadFingerprintRef.current = '';
    captchalessFingerprintRef.current = '';
    allowCaptchalessRetryRef.current = false;
    setAllowCaptchalessRetry(false);
  }, []);

  const closeModal = useCallback(() => {
    const action = reviewModalCloseAction({
      isSending: submittingRef.current || isSending,
      isSubmitted,
    });
    if (action === 'block') return;
    if (action === 'reset-success') {
      finishSuccessfulSession();
    } else {
      clearCloseTimer();
    }
    setIsModalOpen(false);
  }, [finishSuccessfulSession, isSending, isSubmitted]);

  const openModal = () => {
    modalSessionRef.current += 1;
    clearCloseTimer();
    if (isSubmitted) {
      finishSuccessfulSession();
    }
    setIsModalOpen(true);
  };

  const syncCaptchalessRetry = (name: string, text: string) => {
    const currentFingerprint = fingerprintReviewPayload({ name, text });
    const allowed = captchalessRetryAllowed({
      allowCaptchalessRetry: allowCaptchalessRetryRef.current,
      retryFingerprint: captchalessFingerprintRef.current,
      currentFingerprint,
    });
    if (allowCaptchalessRetryRef.current && !allowed) {
      allowCaptchalessRetryRef.current = false;
      setAllowCaptchalessRetry(false);
    } else if (
      !allowCaptchalessRetryRef.current &&
      captchalessFingerprintRef.current &&
      captchalessFingerprintRef.current === currentFingerprint
    ) {
      allowCaptchalessRetryRef.current = true;
      setAllowCaptchalessRetry(true);
    }
  };

  useEffect(() => {
    if (!isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isModalOpen, closeModal]);

  const markOverflow = useCallback((id: string, overflowing: boolean) => {
    setOverflowById((prev) =>
      prev[id] === overflowing ? prev : { ...prev, [id]: overflowing },
    );
  }, []);

  const closeFullReview = useCallback(() => {
    setFullReview(null);
    queueMicrotask(() => fullReviewTriggerRef.current?.focus());
  }, []);

  const openFullReview = (
    review: ReviewType,
    trigger: HTMLButtonElement,
  ) => {
    if (shouldIgnoreCarouselClick(clickGuardRef.current)) return;
    fullReviewTriggerRef.current = trigger;
    setFullReview(review);
  };

  useEffect(() => {
    if (!fullReview) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    fullReviewCloseRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeFullReview();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fullReview, closeFullReview]);

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    const nextOffsets: Record<string, number> = {};
    reviews.forEach((review, index) => {
      nextOffsets[review._id] = carouselCardMotion(
        index,
        activeIndex,
        reviews.length,
      ).offset;
    });
    prevOffsetRef.current = nextOffsets;
  }, [activeIndex, reviews]);

  const nextReview = () => {
    if (reviews.length > 0)
      setActiveIndex((prev) => (prev + 1) % reviews.length);
  };
  const prevReview = () => {
    if (reviews.length > 0)
      setActiveIndex((prev) => (prev - 1 + reviews.length) % reviews.length);
  };

  const resetCaptcha = () => {
    setCaptchaToken(null);
    turnstileRef.current?.reset();
  };

  const messageForStatus = (
    status: number,
    code?: string,
  ): string => {
    if (status === 400) return t('modal.errors.invalid');
    if (status === 403) return t('modal.errors.captcha');
    if (status === 409 && code === 'REVIEW_IN_PROGRESS') {
      return t('modal.errors.inProgress');
    }
    if (status === 409) return t('modal.errors.conflict');
    if (status === 429) return t('modal.errors.rateLimit');
    if (status === 503) return t('modal.errors.unavailable');
    return t('modal.errors.server');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSending) return;

    const name = formData.name.trim();
    const text = formData.text.trim();
    if (!name || name.length > 100) {
      setSubmitError(t('modal.errors.name'));
      return;
    }
    if (text.length < 3 || text.length > 2000) {
      setSubmitError(t('modal.errors.text'));
      return;
    }
    const fingerprint = fingerprintReviewPayload({ name, text });
    const retryWithoutCaptcha = captchalessRetryAllowed({
      allowCaptchalessRetry: allowCaptchalessRetryRef.current,
      retryFingerprint: captchalessFingerprintRef.current,
      currentFingerprint: fingerprint,
    });
    if (
      !canSubmitReview({
        captchaToken,
        allowCaptchalessRetry: retryWithoutCaptcha,
      })
    ) {
      setCaptchaError(t('modal.errors.captcha'));
      return;
    }

    if (
      payloadFingerprintRef.current &&
      payloadFingerprintRef.current !== fingerprint
    ) {
      idempotencyKeyRef.current = createReviewIdempotencyKey();
      allowCaptchalessRetryRef.current = false;
      captchalessFingerprintRef.current = '';
      setAllowCaptchalessRetry(false);
    }
    payloadFingerprintRef.current = fingerprint;

    submittingRef.current = true;
    setIsSending(true);
    setSubmitError(null);
    setCaptchaError(null);
    try {
      const response = await fetch('/api/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          text,
          captcha: captchaToken || undefined,
          idempotencyKey: idempotencyKeyRef.current,
        }),
      });

      let data: unknown = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      const code =
        data && typeof data === 'object' && 'code' in data
          ? String((data as { code?: unknown }).code || '')
          : '';
      const outcome = reviewSubmitOutcome({
        status: response.status,
        body: data,
        code,
      });
      if (!outcome.successId) {
        setSubmitError(
          outcome.uncertain
            ? t('modal.errors.server')
            : messageForStatus(response.status, code),
        );
        allowCaptchalessRetryRef.current = outcome.allowCaptchalessRetry;
        captchalessFingerprintRef.current = outcome.allowCaptchalessRetry
          ? fingerprint
          : '';
        setAllowCaptchalessRetry(outcome.allowCaptchalessRetry);
        resetCaptcha();
        return;
      }

      allowCaptchalessRetryRef.current = false;
      captchalessFingerprintRef.current = '';
      setAllowCaptchalessRetry(false);
      idempotencyKeyRef.current = createReviewIdempotencyKey();
      payloadFingerprintRef.current = '';
      setIsSubmitted(true);
      const session = modalSessionRef.current;
      clearCloseTimer();
      closeTimerRef.current = setTimeout(() => {
        if (!shouldApplyReviewCloseTimer(session, modalSessionRef.current)) {
          return;
        }
        closeTimerRef.current = null;
        finishSuccessfulSession();
        setIsModalOpen(false);
      }, 3000);
    } catch (error) {
      console.error('Submit error', error);
      setSubmitError(t('modal.errors.network'));
      allowCaptchalessRetryRef.current = true;
      captchalessFingerprintRef.current = fingerprint;
      setAllowCaptchalessRetry(true);
      resetCaptcha();
    } finally {
      submittingRef.current = false;
      setIsSending(false);
    }
  };

  return (
    <section
      id="reviews"
      className="relative py-28 md:py-36 overflow-hidden bg-brand-paper"
    >
      <div className="relative z-10 container mx-auto px-4 md:px-[5%]">
        <header className="text-center mb-16 md:mb-20">
          <p className="section-eyebrow">{t('subtitle')}</p>
          <h2 className="section-title">
            {t.rich('title', {
              span: (chunks) => (
                <span className="section-title-accent">{chunks}</span>
              ),
            })}
          </h2>
        </header>

        <div className="relative h-[460px] w-full max-w-5xl mx-auto flex justify-center items-center touch-pan-y mb-10">
          {loadState === 'loading' ? (
            <div className="flex items-center justify-center w-full h-full">
              <p className="font-poppins text-brand-bronze animate-pulse uppercase tracking-[0.25em] text-[10px] font-medium">
                {t('loading')}
              </p>
            </div>
          ) : loadState === 'error' ? (
            <div className="text-center">
              <p className="font-cormorant text-2xl text-brand-muted italic mb-4">
                {t('errorTitle')}
              </p>
              <button
                type="button"
                onClick={() => {
                  void loadReviews();
                }}
                className="glass px-9 py-3.5 font-poppins text-[11px] uppercase tracking-[0.22em] text-brand-ink font-medium rounded-full hover:bg-white/80 transition-all"
              >
                {t('retry')}
              </button>
            </div>
          ) : reviews.length === 0 ? (
            <div className="text-center">
              <p className="font-cormorant text-2xl text-brand-muted italic mb-4">
                {t('emptyTitle')}
              </p>
              <p className="font-poppins text-brand-muted text-[10px] uppercase tracking-[0.2em] font-medium">
                {t('emptySubtitle')}
              </p>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {reviews.map((review, index) => {
                const card = carouselCardMotion(
                  index,
                  activeIndex,
                  reviews.length,
                );
                const previousOffset = prevOffsetRef.current[review._id];
                const wrapped =
                  previousOffset !== undefined &&
                  Math.abs(card.offset - previousOffset) > 1;
                const formattedDate =
                  review.formattedDate ||
                  formatReviewDateUTC(review.createdAt);
                const showReadFull =
                  card.isActive && Boolean(overflowById[review._id]);

                return (
                  <div
                    key={review._id}
                    className="absolute inset-0 flex items-center justify-center"
                    style={{
                      zIndex: card.zIndex,
                      pointerEvents: 'none',
                    }}
                  >
                  <motion.div
                    initial={false}
                    animate={{
                      x: card.x,
                      scale: card.scale,
                      opacity: card.opacity,
                    }}
                    transition={{
                      duration: wrapped ? 0 : 0.55,
                      ease: [0.32, 0.72, 0, 1],
                    }}
                    drag={card.visible ? 'x' : false}
                    dragConstraints={{ left: 0, right: 0 }}
                    onDragStart={() => {
                      carouselDragStarted(clickGuardRef.current);
                    }}
                    onDrag={(_, info) => {
                      carouselDragMoved(clickGuardRef.current, info.offset.x);
                    }}
                    onDragEnd={(_, { offset: dragOffset }) => {
                      carouselDragEnded(clickGuardRef.current);
                      if (dragOffset.x < -50) nextReview();
                      else if (dragOffset.x > 50) prevReview();
                    }}
                    onPointerCancel={() => {
                      carouselPointerCancelled(clickGuardRef.current);
                    }}
                    aria-hidden={!card.visible}
                    style={{ pointerEvents: card.visible ? 'auto' : 'none' }}
                    className={`relative w-full max-w-[340px] md:max-w-[400px] p-8 md:p-10 rounded-[28px] glass ${
                      card.isActive
                        ? 'cursor-grab active:cursor-grabbing'
                        : card.isNeighbor
                          ? 'cursor-pointer'
                          : 'pointer-events-none'
                    }`}
                    onClick={() => {
                      if (shouldIgnoreCarouselClick(clickGuardRef.current)) {
                        return;
                      }
                      if (card.offset === 1) nextReview();
                      if (card.offset === -1) prevReview();
                    }}
                  >
                    <ReviewQuote
                      id={review._id}
                      text={review.text}
                      onOverflowChange={markOverflow}
                    />

                    {showReadFull ? (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openFullReview(review, event.currentTarget);
                        }}
                        className="mb-5 font-poppins text-[11px] tracking-[0.08em] text-brand-bronze hover:text-brand-ink transition-colors"
                      >
                        {t('readFull')}
                      </button>
                    ) : (
                      <div className="mb-5 h-[18px]" aria-hidden="true" />
                    )}

                    <div className="flex items-end justify-between border-t border-brand-line pt-5">
                      <div>
                        <h3 className="font-poppins text-[11px] uppercase tracking-[0.18em] text-brand-ink font-medium">
                          {review.name}
                        </h3>
                        <span className="text-brand-bronze text-[10px] font-medium block mt-1.5">
                          {formattedDate}
                        </span>
                      </div>
                      <div className="text-[10px] uppercase tracking-[0.12em] font-medium text-right">
                        {review.link && review.link !== '#' ? (
                          <Link
                            href={review.link}
                            target="_blank"
                            className="inline-flex items-center min-h-11 text-brand-bronze hover:text-brand-ink transition-colors"
                          >
                            {review.source || t('sourceDefault')} ↗
                          </Link>
                        ) : (
                          <span className="inline-flex items-center min-h-11 text-brand-muted">
                            {review.source || t('sourceDefault')}
                          </span>
                        )}
                      </div>
                    </div>
                  </motion.div>
                  </div>
                );
              })}
            </AnimatePresence>
          )}
        </div>

        {shouldShowCarouselNav(reviews.length) && (
          <div className="flex justify-center items-center gap-10 md:gap-14 mb-14 relative z-20">
            <button
              type="button"
              onClick={prevReview}
              aria-label={t('prevAria')}
              className="group flex items-center gap-4 text-brand-bronze"
            >
              <div className="w-10 h-px bg-brand-bronze/30 group-hover:w-14 group-hover:bg-brand-bronze transition-all" />
              <span className="text-[10px] uppercase tracking-[0.25em] font-medium hidden md:block">
                {t('prev')}
              </span>
            </button>
            <div className="flex gap-2.5">
              {reviews.map((_, i) => (
                <div
                  key={i}
                  className={`w-1.5 h-1.5 rounded-full transition-all ${i === activeIndex ? 'bg-brand-bronze scale-125' : 'bg-brand-bronze/25'}`}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={nextReview}
              aria-label={t('nextAria')}
              className="group flex items-center gap-4 text-brand-bronze"
            >
              <span className="text-[10px] uppercase tracking-[0.25em] font-medium hidden md:block">
                {t('next')}
              </span>
              <div className="w-10 h-px bg-brand-bronze/30 group-hover:w-14 group-hover:bg-brand-bronze transition-all" />
            </button>
          </div>
        )}

        <div className="text-center mt-6">
          <button
            type="button"
            onClick={openModal}
            className="glass px-9 py-3.5 font-poppins text-[11px] uppercase tracking-[0.22em] text-brand-ink font-medium rounded-full hover:bg-white/80 transition-all"
          >
            {t('ctaButton')}
          </button>
        </div>
      </div>

      <AnimatePresence>
        {fullReview && (
          <div
            className="fixed inset-0 z-[110] flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="full-review-title"
            aria-label={t('fullReviewAria')}
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closeFullReview}
              className="absolute inset-0 bg-brand-ink/50 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.97 }}
              className="relative w-full max-w-lg max-h-[min(90vh,720px)] overflow-hidden p-8 md:p-10 rounded-[28px] glass shadow-2xl"
            >
              <button
                ref={fullReviewCloseRef}
                type="button"
                onClick={closeFullReview}
                aria-label={t('closeAria')}
                className="absolute top-4 right-4 z-10 min-h-11 min-w-11 text-brand-ink/40 hover:text-brand-ink p-2"
              >
                ✕
              </button>

              <div className="max-h-[min(calc(90vh-4rem),640px)] overflow-y-auto overflow-x-hidden">
                <p
                  id="full-review-title"
                  className="font-cormorant italic text-[21px] md:text-[24px] leading-[1.6] text-brand-ink/85 mb-8 pr-8 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                >
                  “{fullReview.text}”
                </p>

                <div className="flex items-end justify-between border-t border-brand-line pt-5 gap-4">
                  <div className="min-w-0">
                    <h3 className="font-poppins text-[11px] uppercase tracking-[0.18em] text-brand-ink font-medium break-words">
                      {fullReview.name}
                    </h3>
                    <span className="text-brand-bronze text-[10px] font-medium block mt-1.5">
                      {fullReview.formattedDate ||
                        formatReviewDateUTC(fullReview.createdAt)}
                    </span>
                  </div>
                  <div className="text-[10px] uppercase tracking-[0.12em] font-medium text-right shrink-0">
                    {fullReview.link && fullReview.link !== '#' ? (
                      <Link
                        href={fullReview.link}
                        target="_blank"
                        className="inline-flex items-center min-h-11 text-brand-bronze hover:text-brand-ink transition-colors"
                      >
                        {fullReview.source || t('sourceDefault')} ↗
                      </Link>
                    ) : (
                      <span className="inline-flex items-center min-h-11 text-brand-muted">
                        {fullReview.source || t('sourceDefault')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isModalOpen && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="review-modal-title"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closeModal}
              className="absolute inset-0 bg-brand-ink/50 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.97 }}
              className="relative w-full max-w-lg p-8 md:p-10 rounded-[28px] glass shadow-2xl"
            >
              <button
                type="button"
                onClick={closeModal}
                aria-label={t('closeAria')}
                className="absolute top-6 right-6 text-brand-ink/40 hover:text-brand-ink p-2"
              >
                ✕
              </button>

              {isSubmitted ? (
                <div className="text-center py-10">
                  <h3 className="font-cormorant text-[36px] text-brand-bronze mb-2 font-light">
                    {t('modal.successTitle')}
                  </h3>
                  <p className="font-poppins text-[12px] text-brand-muted">
                    {t('modal.successText')}
                  </p>
                </div>
              ) : (
                <>
                  <h3
                    id="review-modal-title"
                    className="font-cormorant text-[36px] text-brand-ink mb-6 text-center font-light"
                  >
                    {t('modal.title')}
                  </h3>
                  <form onSubmit={handleSubmit} className="flex flex-col gap-5">
                    <div>
                      <label htmlFor="review-name" className="sr-only">
                        {t('modal.namePlaceholder')}
                      </label>
                      <input
                        id="review-name"
                        type="text"
                        required
                        placeholder={t('modal.namePlaceholder')}
                        value={formData.name}
                        disabled={isSending}
                        onChange={(e) => {
                          const name = e.target.value;
                          setFormData({ ...formData, name });
                          syncCaptchalessRetry(name, formData.text);
                        }}
                        className="w-full px-5 py-4 rounded-2xl bg-white/70 border border-brand-line focus:border-brand-bronze outline-none text-[13px]"
                      />
                    </div>
                    <div>
                      <label htmlFor="review-text" className="sr-only">
                        {t('modal.textPlaceholder')}
                      </label>
                      <textarea
                        id="review-text"
                        required
                        placeholder={t('modal.textPlaceholder')}
                        rows={4}
                        value={formData.text}
                        disabled={isSending}
                        onChange={(e) => {
                          const text = e.target.value;
                          setFormData({ ...formData, text });
                          syncCaptchalessRetry(formData.name, text);
                        }}
                        className="w-full px-5 py-4 rounded-2xl bg-white/70 border border-brand-line focus:border-brand-bronze outline-none text-[13px] resize-none"
                      />
                    </div>
                    <div className="flex justify-center min-h-[65px]">
                      <Turnstile
                        ref={turnstileRef}
                        siteKey={TURNSTILE_SITE_KEY}
                        onSuccess={(token) => {
                          setCaptchaToken(token);
                          setCaptchaError(
                            nextCaptchaErrorAfterTurnstileEvent(
                              'success',
                              t('modal.errors.captcha'),
                            ),
                          );
                        }}
                        onError={() => {
                          setCaptchaToken(null);
                          setCaptchaError(
                            nextCaptchaErrorAfterTurnstileEvent(
                              'error',
                              t('modal.errors.captcha'),
                            ),
                          );
                        }}
                        onExpire={() => {
                          setCaptchaToken(null);
                          setCaptchaError(
                            nextCaptchaErrorAfterTurnstileEvent(
                              'expire',
                              t('modal.errors.captcha'),
                            ),
                          );
                        }}
                        options={{
                          theme: 'light',
                          retry: 'auto',
                          refreshExpired: 'auto',
                        }}
                      />
                    </div>
                    {submitError && (
                      <p
                        role="alert"
                        data-error="submit"
                        className="text-center text-sm text-red-600 bg-red-50/80 rounded-xl px-3 py-2"
                      >
                        {submitError}
                      </p>
                    )}
                    {captchaError && (
                      <p
                        role="alert"
                        data-error="captcha"
                        className="text-center text-sm text-red-600 bg-red-50/80 rounded-xl px-3 py-2"
                      >
                        {captchaError}
                      </p>
                    )}
                    <button
                      type="submit"
                      disabled={
                        isSending ||
                        !canSubmitReview({
                          captchaToken,
                          allowCaptchalessRetry,
                        })
                      }
                      className="btn-primary mt-2 w-full disabled:opacity-50"
                    >
                      {isSending ? t('modal.sending') : t('modal.send')}
                    </button>
                  </form>
                </>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </section>
  );
};

export default Reviews;
