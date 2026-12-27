'use client';

import { useState, useEffect, useRef } from 'react';
import { clsx } from 'clsx';
import { useTranslations } from 'next-intl';
import { Turnstile, type TurnstileInstance } from '@marsidev/react-turnstile';
import { AlertCircle, Loader2 } from 'lucide-react';
import {
  createLeadIdempotencyKey,
  fingerprintLeadPayload,
} from '@/lib/lead-submit-key';

const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '0x4AAAAAACppbzwvZa1GFBX5';

export type QuizSubmitPayload = {
  experience: string;
  selections: string[];
  name: string;
  contact: string;
  captcha: string;
  idempotencyKey: string;
};

export type QuizSubmitResult = {
  ok: boolean;
  id?: string;
  error?: string;
};

interface QuizModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: QuizSubmitPayload) => Promise<QuizSubmitResult>;
}

const QuizModal = ({ isOpen, onClose, onSubmit }: QuizModalProps) => {
  const t = useTranslations('Quiz');
  const turnstileRef = useRef<TurnstileInstance>(null);
  const submittingRef = useRef(false);
  const idempotencyKeyRef = useRef(createLeadIdempotencyKey());
  const payloadFingerprintRef = useRef('');
  const [step, setStep] = useState(1);
  const [formData, setFormData] = useState({
    experience: '',
    selections: [] as string[],
    name: '',
    contact: '+380',
  });
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [errors, setErrors] = useState({
    name: '',
    contact: '',
    captcha: '',
    submit: '',
  });
  const [sending, setSending] = useState(false);

  const resetForm = () => {
    setStep(1);
    setFormData({ experience: '', selections: [], name: '', contact: '+380' });
    setErrors({ name: '', contact: '', captcha: '', submit: '' });
    setCaptchaToken(null);
    setSending(false);
    submittingRef.current = false;
    payloadFingerprintRef.current = '';
    idempotencyKeyRef.current = createLeadIdempotencyKey();
    turnstileRef.current?.reset();
  };

  const handleClose = () => {
    if (submittingRef.current) return;
    resetForm();
    onClose();
  };

  const handleExperienceSelect = (key: 'new' | 'regular') => {
    setFormData((prev) => ({
      ...prev,
      experience: t(`steps.step1.options.${key}`),
      selections: [],
    }));
    setStep(2);
  };

  const toggleSelection = (option: string) => {
    setFormData((prev) => {
      const isSelected = prev.selections.includes(option);
      return {
        ...prev,
        selections: isSelected
          ? prev.selections.filter((item) => item !== option)
          : [...prev.selections, option],
      };
    });
  };

  const validateForm = () => {
    let isValid = true;
    const newErrors = { name: '', contact: '', captcha: '', submit: '' };

    if (formData.name.trim().length < 2) {
      newErrors.name = t('errors.name');
      isValid = false;
    }

    const cleanContact = formData.contact.replace(/[\s\-\(\)]/g, '');

    if (cleanContact.startsWith('@')) {
      if (cleanContact.length < 4) {
        newErrors.contact = t('errors.telegram');
        isValid = false;
      }
    } else {
      const phoneRegex = /^\+380\d{9}$/;
      if (!phoneRegex.test(cleanContact)) {
        newErrors.contact = t('errors.contact');
        isValid = false;
      }
    }

    if (!captchaToken) {
      newErrors.captcha = t('errors.captcha');
      isValid = false;
    }

    setErrors(newErrors);
    return isValid;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || sending) return;
    if (!(validateForm() && captchaToken)) return;

    const cleanContact = formData.contact.replace(/[\s\-\(\)]/g, '');
    const payload = {
      experience: formData.experience,
      selections: formData.selections,
      name: formData.name,
      contact: cleanContact,
      type: 'Квіз',
    };
    const fingerprint = fingerprintLeadPayload(payload);
    if (
      payloadFingerprintRef.current &&
      payloadFingerprintRef.current !== fingerprint
    ) {
      idempotencyKeyRef.current = createLeadIdempotencyKey();
    }
    payloadFingerprintRef.current = fingerprint;

    submittingRef.current = true;
    setSending(true);
    setErrors((prev) => ({ ...prev, submit: '' }));

    try {
      const result = await onSubmit({
        ...formData,
        contact: cleanContact,
        captcha: captchaToken,
        idempotencyKey: idempotencyKeyRef.current,
      });

      if (!result.ok || !result.id) {
        setErrors((prev) => ({
          ...prev,
          submit: result.error || t('errors.server'),
        }));
        setCaptchaToken(null);
        turnstileRef.current?.reset();
        return;
      }

      resetForm();
      onClose();
    } catch (error) {
      console.error('Quiz submit error:', error);
      setErrors((prev) => ({ ...prev, submit: t('errors.network') }));
      setCaptchaToken(null);
      turnstileRef.current?.reset();
    } finally {
      submittingRef.current = false;
      setSending(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (submittingRef.current) return;
        setStep(1);
        setFormData({
          experience: '',
          selections: [],
          name: '',
          contact: '+380',
        });
        setErrors({ name: '', contact: '', captcha: '', submit: '' });
        setCaptchaToken(null);
        payloadFingerprintRef.current = '';
        idempotencyKeyRef.current = createLeadIdempotencyKey();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const experienceKey =
    formData.experience === t('steps.step1.options.new') ? 'new' : 'regular';
  const options = t.raw(`steps.step2.options.${experienceKey}`) as string[];

  return (
    <div
      className="fixed inset-0 z-[3000] flex items-center justify-center p-4 bg-brand-hero/75 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quiz-modal-title"
    >
      <div className="relative w-full max-w-md glass rounded-[28px] shadow-2xl overflow-hidden max-h-[90vh] overflow-y-auto">
        <div className="w-full h-px bg-brand-line">
          <div
            className="h-0.5 bg-brand-bronze transition-all duration-500 ease-out"
            style={{ width: `${(step / 3) * 100}%` }}
          />
        </div>

        <button
          type="button"
          aria-label="Close modal"
          onClick={handleClose}
          className="absolute top-4 right-4 p-2 text-brand-soft hover:text-brand-ink z-10"
        >
          <svg
            className="w-6 h-6"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>

        <div className="p-8">
          {step === 1 && (
            <div className="flex flex-col gap-6">
              <h3
                id="quiz-modal-title"
                className="font-cormorant text-3xl text-brand-ink text-center mb-2 font-light"
              >
                {t('steps.step1.title')}
              </h3>
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={() => handleExperienceSelect('new')}
                  className="w-full py-4 px-6 text-left border border-brand-line rounded-2xl font-poppins text-[14px] text-brand-ink hover:border-brand-bronze hover:bg-brand-bronze/5 transition-colors"
                >
                  {t('steps.step1.options.new')}
                </button>
                <button
                  type="button"
                  onClick={() => handleExperienceSelect('regular')}
                  className="w-full py-4 px-6 text-left border border-brand-line rounded-2xl font-poppins text-[14px] text-brand-ink hover:border-brand-bronze hover:bg-brand-bronze/5 transition-colors"
                >
                  {t('steps.step1.options.regular')}
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-col gap-6">
              <div className="text-center mb-2">
                <h3 className="font-cormorant text-3xl text-brand-ink mb-1 font-light">
                  {experienceKey === 'new'
                    ? t('steps.step2.titleNew')
                    : t('steps.step2.titleRegular')}
                </h3>
                <p className="font-poppins text-[11px] text-brand-soft uppercase tracking-[0.15em]">
                  {t('steps.step2.hint')}
                </p>
              </div>

              <div className="flex flex-col gap-3">
                {options.map((option) => {
                  const isSelected = formData.selections.includes(option);
                  return (
                    <button
                      type="button"
                      key={option}
                      onClick={() => toggleSelection(option)}
                      className={clsx(
                        'w-full py-3 px-6 text-left border rounded-2xl font-poppins text-[14px] transition-all flex items-center justify-between',
                        isSelected
                          ? 'border-brand-bronze bg-brand-bronze/8 font-medium'
                          : 'border-brand-line hover:bg-brand-bronze/5',
                      )}
                    >
                      {option}
                      <div
                        className={clsx(
                          'w-5 h-5 rounded flex items-center justify-center border',
                          isSelected
                            ? 'bg-brand-bronze border-brand-bronze'
                            : 'border-brand-line',
                        )}
                      >
                        {isSelected && (
                          <svg
                            className="w-3.5 h-3.5 text-white"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={3}
                          >
                            <path d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-col gap-2 mt-2">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  disabled={formData.selections.length === 0}
                  className="btn-primary w-full disabled:opacity-30"
                >
                  {t('buttons.next')}
                </button>
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="text-[12px] font-poppins text-brand-bronze mt-2"
                >
                  {t('buttons.back')}
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="flex flex-col gap-4">
              <h3 className="font-cormorant text-3xl text-brand-ink text-center mb-1 font-light">
                {t('steps.step3.title')}
              </h3>
              <div className="bg-brand-bronze/8 p-4 rounded-2xl text-center mb-2 border border-brand-line">
                <p className="font-poppins text-[13px] text-brand-muted">
                  {t.rich('steps.step3.description', {
                    span: (chunks) => (
                      <span className="font-medium text-brand-bronze">
                        {chunks}
                      </span>
                    ),
                  })}
                </p>
              </div>

              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                <div>
                  <label htmlFor="quiz-name" className="sr-only">
                    {t('placeholders.name')}
                  </label>
                  <input
                    id="quiz-name"
                    type="text"
                    name="name"
                    autoComplete="name"
                    disabled={sending}
                    placeholder={t('placeholders.name')}
                    value={formData.name}
                    onChange={(e) =>
                      setFormData({ ...formData, name: e.target.value })
                    }
                    className={clsx(
                      'w-full py-3 px-5 border rounded-2xl outline-none bg-white/70 disabled:opacity-50',
                      errors.name
                        ? 'border-red-400'
                        : 'border-brand-line focus:border-brand-bronze',
                    )}
                  />
                  {errors.name && (
                    <p className="text-red-500 text-[11px] mt-1 pl-2">
                      {errors.name}
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="quiz-contact" className="sr-only">
                    {t('placeholders.contact')}
                  </label>
                  <input
                    id="quiz-contact"
                    type="tel"
                    name="phone"
                    autoComplete="tel"
                    disabled={sending}
                    placeholder={t('placeholders.contact')}
                    value={formData.contact}
                    onChange={(e) =>
                      setFormData({ ...formData, contact: e.target.value })
                    }
                    className={clsx(
                      'w-full py-3 px-5 border rounded-2xl outline-none bg-white/70 disabled:opacity-50',
                      errors.contact
                        ? 'border-red-400'
                        : 'border-brand-line focus:border-brand-bronze',
                    )}
                  />
                  {errors.contact && (
                    <p className="text-red-500 text-[11px] mt-1 pl-2">
                      {errors.contact}
                    </p>
                  )}
                </div>

                <div className="flex justify-center min-h-[65px]">
                  <Turnstile
                    ref={turnstileRef}
                    siteKey={TURNSTILE_SITE_KEY}
                    onSuccess={(token) => {
                      setCaptchaToken(token);
                      setErrors((prev) => ({ ...prev, captcha: '' }));
                    }}
                    onError={() => {
                      setCaptchaToken(null);
                      setErrors((prev) => ({
                        ...prev,
                        captcha: t('errors.captcha'),
                      }));
                    }}
                    onExpire={() => setCaptchaToken(null)}
                    options={{
                      theme: 'light',
                      retry: 'auto',
                      refreshExpired: 'auto',
                    }}
                  />
                </div>
                {errors.captcha && (
                  <p className="text-red-500 text-[11px] text-center">
                    {errors.captcha}
                  </p>
                )}
                {errors.submit && (
                  <div className="flex items-center justify-center gap-2 text-red-500 text-sm font-medium bg-red-50/80 p-3 rounded-xl">
                    <AlertCircle size={16} />
                    <span>{errors.submit}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={!captchaToken || sending}
                  className="btn-primary w-full mt-2 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {sending ? (
                    <>
                      <Loader2 className="animate-spin w-4 h-4" />
                      {t('buttons.sending')}
                    </>
                  ) : (
                    t('buttons.submit')
                  )}
                </button>
              </form>

              <button
                type="button"
                onClick={() => setStep(2)}
                disabled={sending}
                className="text-[12px] font-poppins text-brand-bronze mt-2 text-center disabled:opacity-50"
              >
                {t('buttons.back')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default QuizModal;
