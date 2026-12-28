'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import toast, { Toaster } from 'react-hot-toast';
import ConfirmModal from './ConfirmModal';
import AcceptLeadModal from './AcceptLeadModal';
import { format } from 'date-fns';
import { generateAndDownloadICS } from '@/lib/ics';
import {
  applyLeadDeleteOutcome,
  leadDeleteOutcomeFromNetwork,
  leadDeleteOutcomeFromStatus,
  parseLeadCreatedAt,
  parseLeadStateResponseText,
  reconcileUnknownDeleteCheck,
  restoreLeadAtIndex,
} from '@/lib/leads-list-state';

type NotifyStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'unknown';

interface NotifyPartState {
  status?: NotifyStatus;
  lastKind?: string;
  nextRetryAt?: string | null;
}

interface Lead {
  _id: string;
  name: string;
  contact: string;
  phone?: string;
  experience: string;
  selections: string[] | string;
  type?: string;
  status: string;
  createdAt: string;
  aiSummary?: string;
  notify?: {
    lead?: NotifyPartState;
    agent?: NotifyPartState;
  };
  notifyResolvedAt?: string | null;
}

function notifyLabel(status?: NotifyStatus): string {
  if (status === 'sent') return 'надіслано';
  if (status === 'pending' || status === 'sending') return 'надсилається';
  if (status === 'unknown') return 'результат невідомий';
  if (status === 'failed') return 'не доставлено';
  return '';
}

function leadNotifyProblem(lead: Lead): boolean {
  if (lead.notifyResolvedAt) return false;
  const leadStatus = lead.notify?.lead?.status;
  const agentStatus = lead.notify?.agent?.status;
  if (!leadStatus && !agentStatus) return false;
  return leadStatus !== 'sent' || agentStatus !== 'sent';
}

function leadHasUnknown(lead: Lead): boolean {
  return (
    lead.notify?.lead?.status === 'unknown' ||
    lead.notify?.agent?.status === 'unknown'
  );
}

function nextRetryWaitMs(lead: Lead, now = Date.now()): number {
  const times = [lead.notify?.lead, lead.notify?.agent]
    .filter((part) => part?.status && part.status !== 'sent' && part.nextRetryAt)
    .map((part) => new Date(part!.nextRetryAt as string).getTime() - now);
  return Math.max(0, ...times, 0);
}

function formatRetryWait(waitMs: number): string {
  const totalSec = Math.max(1, Math.ceil(waitMs / 1000));
  if (totalSec < 60) {
    return `Повторна відправка буде доступна через ${totalSec} с.`;
  }
  const minutes = Math.ceil(totalSec / 60);
  return `Повторна відправка буде доступна через ${minutes} хв.`;
}

type LeadsPageResponse = {
  leads?: Lead[];
  nextCursor?: string | null;
  hasMore?: boolean;
};

function parseLeadsPage(data: unknown): {
  leads: Lead[];
  nextCursor: string | null;
  hasMore: boolean;
} {
  if (Array.isArray(data)) {
    return { leads: data as Lead[], nextCursor: null, hasMore: false };
  }
  const page = (data || {}) as LeadsPageResponse;
  return {
    leads: Array.isArray(page.leads) ? page.leads : [],
    nextCursor: page.nextCursor || null,
    hasMore: Boolean(page.hasMore && page.nextCursor),
  };
}

function mergeLeads(current: Lead[], incoming: Lead[], removed: Set<string>) {
  const seen = new Set(current.map((lead) => lead._id));
  const next = [...current];
  for (const lead of incoming) {
    if (removed.has(lead._id) || seen.has(lead._id)) continue;
    seen.add(lead._id);
    next.push(lead);
  }
  return next;
}

export default function LeadsTab() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [confirmUnknownLead, setConfirmUnknownLead] = useState<Lead | null>(
    null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);
  const loadMoreLockRef = useRef(false);
  const removedIdsRef = useRef(new Set<string>());
  const deleteCheckSeqRef = useRef(new Map<string, number>());
  const [pendingDeleteChecks, setPendingDeleteChecks] = useState<
    { lead: Lead; index: number }[]
  >([]);
  const [checkingDeleteId, setCheckingDeleteId] = useState<string | null>(null);

  const [actionModal, setActionModal] = useState<{
    isOpen: boolean;
    type: 'accept' | 'delete' | null;
    lead: Lead | null;
  }>({ isOpen: false, type: null, lead: null });

  const formatServices = (selections: string[] | string): string => {
    if (Array.isArray(selections)) {
      return selections.join(', ') || 'Не вказано';
    }
    return selections || 'Не вказано';
  };

  const fetchLeads = useCallback(async () => {
    const requestId = ++requestSeqRef.current;
    setLoadError(null);
    try {
      const res = await fetch('/api/admin/leads?limit=30');
      if (requestId !== requestSeqRef.current) return;
      if (!res.ok) {
        setLoadError('Помилка завантаження лідів');
        toast.error('Помилка завантаження лідів');
        return;
      }
      const page = parseLeadsPage(await res.json());
      if (requestId !== requestSeqRef.current) return;
      setLeads(page.leads.filter((lead) => !removedIdsRef.current.has(lead._id)));
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      setLoadMoreError(null);
    } catch {
      if (requestId !== requestSeqRef.current) return;
      setLoadError('Помилка завантаження лідів');
      toast.error('Помилка завантаження лідів');
    } finally {
      if (requestId === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const loadMoreLeads = useCallback(async () => {
    if (!hasMore || !nextCursor || loadMoreLockRef.current) return;
    loadMoreLockRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    const requestId = requestSeqRef.current;
    try {
      const res = await fetch(
        `/api/admin/leads?limit=30&cursor=${encodeURIComponent(nextCursor)}`,
      );
      if (requestId !== requestSeqRef.current) return;
      if (!res.ok) {
        setLoadMoreError('Не вдалося завантажити ще заявки');
        toast.error('Не вдалося завантажити ще заявки');
        return;
      }
      const page = parseLeadsPage(await res.json());
      if (requestId !== requestSeqRef.current) return;
      setLeads((prev) => mergeLeads(prev, page.leads, removedIdsRef.current));
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch {
      if (requestId !== requestSeqRef.current) return;
      setLoadMoreError('Не вдалося завантажити ще заявки');
      toast.error('Не вдалося завантажити ще заявки');
    } finally {
      loadMoreLockRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMore, nextCursor]);

  useEffect(() => {
    let isMounted = true;

    const initFetch = async () => {
      if (isMounted) {
        await fetchLeads();
      }
    };

    initFetch();

    return () => {
      isMounted = false;
    };
  }, [fetchLeads]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const handleAccept = async (date: string, time: string) => {
    const lead = actionModal.lead;
    if (!lead) return;

    const serviceStr = formatServices(lead.selections);
    const phoneStr = lead.contact || lead.phone || 'Не вказано';

    let data: {
      error?: string;
      alreadyAccepted?: boolean;
      appointment?: { date?: string; time?: string; service?: string };
      client?: { name?: string; phone?: string };
    } = {};
    let toasted = false;

    try {
      const res = await fetch('/api/admin/leads/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: lead._id, date, time }),
      });
      data = (await res.json().catch(() => ({}))) as typeof data;

      if (!res.ok) {
        const message =
          data.error || 'Не вдалося зберегти запис. Спробуйте ще раз.';
        toasted = true;
        toast.error(message);
        throw new Error(message);
      }
    } catch (error) {
      if (!toasted) {
        toast.error('Не вдалося зберегти запис. Спробуйте ще раз.');
      }
      throw error;
    }

    removedIdsRef.current.add(lead._id);
    deleteCheckSeqRef.current.set(
      lead._id,
      (deleteCheckSeqRef.current.get(lead._id) || 0) + 1,
    );
    setPendingDeleteChecks((prev) =>
      prev.filter((item) => item.lead._id !== lead._id),
    );
    setLeads((prev) => prev.filter((l) => l._id !== lead._id));
    setActionModal({ isOpen: false, type: null, lead: null });

    if (data.alreadyAccepted) {
      toast.success('Заявку вже було прийнято раніше');
      return;
    }

    const appointmentDate = data.appointment?.date || '';
    const appointmentTime = data.appointment?.time || '';
    if (!appointmentDate || !appointmentTime) {
      toast.success('Запис збережено в CRM');
      return;
    }

    try {
      generateAndDownloadICS(
        data.client?.name || lead.name,
        data.client?.phone || phoneStr,
        data.appointment?.service || serviceStr,
        appointmentDate,
        appointmentTime,
      );
      toast.success('Запис збережено в CRM і календар завантажено');
    } catch {
      toast.success('Запис збережено в CRM');
      toast.error('Не вдалося завантажити файл календаря');
    }
  };

  const handleResend = async (lead: Lead, confirmDuplicateRisk = false) => {
    if (resendingId) return;
    if (leadHasUnknown(lead) && !confirmDuplicateRisk) {
      setConfirmUnknownLead(lead);
      return;
    }
    const waitMs = nextRetryWaitMs(lead);
    if (waitMs > 0) {
      toast.error(formatRetryWait(waitMs));
      return;
    }
    setResendingId(lead._id);
    try {
      const res = await fetch('/api/admin/leads/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: lead._id,
          action: 'resend',
          confirmDuplicateRisk,
        }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as {
        lead?: Lead;
        retryWait?: boolean;
        retryWaitMs?: number;
      };
      if (data.retryWait) {
        toast.error(formatRetryWait(data.retryWaitMs || 1000));
        if (data.lead) {
          setLeads((prev) =>
            prev.map((item) => (item._id === lead._id ? { ...item, ...data.lead } : item)),
          );
        }
        return;
      }
      const stillProblem = data.lead ? leadNotifyProblem(data.lead) : true;
      if (stillProblem) {
        toast.error('Частина повідомлень досі не доставлена');
      } else {
        toast.success('Недоставлені повідомлення надіслано');
      }
      if (data.lead) {
        setLeads((prev) =>
          prev.map((item) => (item._id === lead._id ? { ...item, ...data.lead } : item)),
        );
      }
    } catch {
      toast.error('Не вдалося повторити відправку');
    } finally {
      setResendingId(null);
    }
  };

  const handleResolveIncident = async (lead: Lead) => {
    try {
      const res = await fetch('/api/admin/leads/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: lead._id, action: 'resolve' }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { lead?: Lead };
      toast.success('Проблему доставки закрито');
      if (data.lead) {
        setLeads((prev) =>
          prev.map((item) => (item._id === lead._id ? { ...item, ...data.lead } : item)),
        );
      } else {
        setLeads((prev) =>
          prev.map((item) =>
            item._id === lead._id
              ? { ...item, notifyResolvedAt: new Date().toISOString() }
              : item,
          ),
        );
      }
    } catch {
      toast.error('Не вдалося закрити проблему доставки');
    }
  };

  const syncUnknownDelete = useCallback(
    async (lead: Lead, index: number) => {
      const seq = (deleteCheckSeqRef.current.get(lead._id) || 0) + 1;
      deleteCheckSeqRef.current.set(lead._id, seq);
      setPendingDeleteChecks((prev) => {
        const without = prev.filter((item) => item.lead._id !== lead._id);
        return [...without, { lead, index }];
      });
      setCheckingDeleteId(lead._id);
      try {
        const res = await fetch(`/api/admin/leads?id=${lead._id}`);
        if (deleteCheckSeqRef.current.get(lead._id) !== seq) return;
        const parsed = parseLeadStateResponseText(await res.text());
        if (deleteCheckSeqRef.current.get(lead._id) !== seq) return;
        const result = reconcileUnknownDeleteCheck({
          status: res.status,
          parseError: parsed.parseError,
          body: parsed.body,
          expectedId: lead._id,
        });
        const restoredLead =
          parsed.body &&
          typeof parsed.body === 'object' &&
          !Array.isArray(parsed.body) &&
          'lead' in parsed.body
            ? ((parsed.body as { lead?: Lead }).lead as Lead | undefined)
            : undefined;
        if (result === 'restore' && restoredLead) {
          removedIdsRef.current.delete(lead._id);
          setLeads((prev) => restoreLeadAtIndex(prev, restoredLead, index));
          setPendingDeleteChecks((prev) =>
            prev.filter((item) => item.lead._id !== lead._id),
          );
          return;
        }
        if (result === 'removed') {
          setPendingDeleteChecks((prev) =>
            prev.filter((item) => item.lead._id !== lead._id),
          );
          return;
        }
        toast.error('Не вдалося перевірити стан заявки');
      } catch {
        if (deleteCheckSeqRef.current.get(lead._id) !== seq) return;
        toast.error('Не вдалося перевірити стан заявки');
      } finally {
        if (deleteCheckSeqRef.current.get(lead._id) === seq) {
          setCheckingDeleteId((current) =>
            current === lead._id ? null : current,
          );
        }
      }
    },
    [],
  );

  const handleDelete = async () => {
    const lead = actionModal.lead;
    if (!lead) return;

    const restoreIndex = leads.findIndex((item) => item._id === lead._id);
    removedIdsRef.current.add(lead._id);
    setLeads((prev) => prev.filter((l) => l._id !== lead._id));

    try {
      const res = await fetch(`/api/admin/leads?id=${lead._id}`, {
        method: 'DELETE',
      });
      const outcome = leadDeleteOutcomeFromStatus(res.status);
      if (outcome === 'removed') {
        deleteCheckSeqRef.current.set(
          lead._id,
          (deleteCheckSeqRef.current.get(lead._id) || 0) + 1,
        );
        setPendingDeleteChecks((prev) =>
          prev.filter((item) => item.lead._id !== lead._id),
        );
        if (res.ok) {
          toast.success('Видалено');
        } else if (res.status === 409) {
          toast.error('Прийняту заявку не можна видалити.');
        }
        return;
      }
      removedIdsRef.current.delete(lead._id);
      toast.error('Помилка');
      setLeads((prev) =>
        applyLeadDeleteOutcome(prev, lead, restoreIndex, 'restore'),
      );
    } catch {
      leadDeleteOutcomeFromNetwork();
      toast.error('Результат видалення невідомий');
      await syncUnknownDelete(lead, restoreIndex);
    } finally {
      setActionModal({ isOpen: false, type: null, lead: null });
    }
  };

  const closeModal = () =>
    setActionModal({ isOpen: false, type: null, lead: null });

  if (loading)
    return (
      <div className="p-10 text-gray-400 text-center animate-pulse font-medium">
        Завантаження нових заявок...
      </div>
    );

  if (loadError && leads.length === 0) {
    return (
      <div className="space-y-4">
        <Toaster position="top-right" />
        <h2 className="text-xl font-bold text-gray-800">Нові заявки</h2>
        <div className="py-10 text-center">
          <p className="text-red-600 font-medium mb-4">{loadError}</p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void fetchLeads();
            }}
            className="px-5 py-2.5 rounded-xl text-sm font-bold bg-[#c49f2d] text-white shadow-md"
          >
            Повторити завантаження
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Toaster position="top-right" />

      {/* Модалка ТОЛЬКО для удаления */}
      <ConfirmModal
        isOpen={actionModal.isOpen && actionModal.type === 'delete'}
        title="Видалити заявку"
        message={`Видалити ${actionModal.lead?.name}?`}
        confirmText="Так, видалити"
        isDanger={true}
        onCancel={closeModal}
        onConfirm={handleDelete}
      />

      <ConfirmModal
        isOpen={Boolean(confirmUnknownLead)}
        title="Повторити невідому доставку"
        message="Результат попередньої відправки невідомий. Повтор може створити дубль у Telegram. Підтвердіть, що перевірили чат і приймаєте цей ризик."
        confirmText="Так, повторити"
        isDanger={true}
        onCancel={() => setConfirmUnknownLead(null)}
        onConfirm={() => {
          const lead = confirmUnknownLead;
          setConfirmUnknownLead(null);
          if (lead) void handleResend(lead, true);
        }}
      />

      {/* Новая модалка ТОЛЬКО для принятия */}
      {/* Атрибут key заставляет React пересобрать компонент при смене лида, сбрасывая state */}
      <AcceptLeadModal
        key={actionModal.lead?._id || 'empty-modal'}
        isOpen={actionModal.isOpen && actionModal.type === 'accept'}
        lead={actionModal.lead}
        onClose={closeModal}
        onConfirm={handleAccept}
      />

      <h2 className="text-xl font-bold text-gray-800">Нові заявки</h2>

      {pendingDeleteChecks.length > 0 ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm font-medium text-amber-900">
            Результат видалення невідомий. Перевіряємо актуальний стан заявки.
          </p>
          <button
            type="button"
            onClick={() => {
              for (const item of pendingDeleteChecks) {
                void syncUnknownDelete(item.lead, item.index);
              }
            }}
            disabled={Boolean(checkingDeleteId)}
            className="mt-2 px-4 py-2 rounded-xl text-sm font-bold border border-[#e4d9cb] bg-white text-[#856142] disabled:opacity-60"
          >
            {checkingDeleteId ? 'Перевірка...' : 'Повторити перевірку'}
          </button>
        </div>
      ) : null}

      {leads.length === 0 && pendingDeleteChecks.length === 0 ? (
        <p className="text-gray-500 italic py-10 text-center">
          Наразі нових заявок немає.
        </p>
      ) : leads.length === 0 ? null : (
        <div className="grid md:grid-cols-2 gap-4">
          {leads.map((lead) => {
            const createdAt = parseLeadCreatedAt(lead.createdAt);
            return (
            <div
              key={lead._id}
              className="p-5 border rounded-2xl bg-white shadow-sm border-gray-100 flex flex-col justify-between hover:border-blue-200 transition-all duration-300"
            >
              <div>
                <div className="flex justify-between items-start mb-3">
                  <div>
                    <h3 className="font-bold text-lg text-gray-900 leading-tight">
                      {lead.name}
                    </h3>
                    <span className="text-[10px] bg-blue-50 text-blue-600 px-2 py-0.5 rounded-full uppercase font-bold mt-1 inline-block border border-blue-100">
                      {lead.type || 'Новий лід'}
                    </span>
                  </div>
                  <span className="text-[11px] text-gray-400 font-medium">
                    {createdAt ? format(createdAt, 'dd.MM.yyyy, HH:mm') : ''}
                  </span>
                </div>

                <div className="mb-4 space-y-1.5">
                  <p className="text-sm text-gray-700 flex items-center gap-2">
                    <span className="opacity-50 text-xs">📞</span>
                    <span className="font-semibold text-gray-900">
                      {lead.contact || lead.phone}
                    </span>
                  </p>
                  <p className="text-sm text-gray-700 flex items-start gap-2">
                    <span className="opacity-50 text-xs mt-0.5">🛠</span>
                    <span>
                      Послуга:{' '}
                      <span className="font-medium text-gray-900">
                        {formatServices(lead.selections)}
                      </span>
                    </span>
                  </p>
                  {lead.experience && lead.experience !== 'Не вказано' && (
                    <p className="text-sm text-gray-700 flex items-center gap-2">
                      <span className="opacity-50 text-xs">🗓</span>
                      <span>
                        Досвід:{' '}
                        <span className="font-medium text-gray-900">
                          {lead.experience}
                        </span>
                      </span>
                    </p>
                  )}
                </div>

                {leadNotifyProblem(lead) && (
                  <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
                    <p className="text-[11px] font-bold uppercase tracking-wide text-amber-800">
                      Telegram
                    </p>
                    <p className="text-xs text-amber-900 mt-1">
                      Заявка: {notifyLabel(lead.notify?.lead?.status) || '—'}
                      {' · '}
                      Асистент: {notifyLabel(lead.notify?.agent?.status) || '—'}
                    </p>
                    {lead.notify?.lead?.status === 'unknown' ||
                    lead.notify?.agent?.status === 'unknown' ? (
                      <p className="text-[11px] text-amber-800 mt-1">
                        Перевірте Telegram перед повторною відправкою.
                      </p>
                    ) : null}
                    {nextRetryWaitMs(lead, nowMs) > 0 ? (
                      <p className="text-[11px] text-amber-800 mt-1">
                        {formatRetryWait(nextRetryWaitMs(lead, nowMs))}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap gap-3">
                      <button
                        type="button"
                        onClick={() => handleResend(lead)}
                        disabled={
                          resendingId === lead._id ||
                          nextRetryWaitMs(lead, nowMs) > 0
                        }
                        className="text-xs font-bold text-amber-900 underline disabled:opacity-60"
                      >
                        {resendingId === lead._id
                          ? 'Надсилання...'
                          : 'Повторити недоставлене'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolveIncident(lead)}
                        className="text-xs font-bold text-amber-900 underline"
                      >
                        Закрити без повторної відправки
                      </button>
                    </div>
                  </div>
                )}

                {/* БЛОК ІІ-Аналітики */}
                {lead.aiSummary && (
                  <div className="mt-4 mb-5 p-4 rounded-xl bg-gradient-to-br from-amber-50 to-orange-50 border border-amber-100/50 relative overflow-hidden group">
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-sm">🪄</span>
                      <h4 className="text-[10px] font-black uppercase tracking-widest text-amber-800/80">
                        AI Рекомендація
                      </h4>
                    </div>
                    <p className="text-xs text-gray-800 leading-relaxed italic font-medium">
                      {lead.aiSummary}
                    </p>
                    <div className="absolute -right-1 -bottom-1 text-2xl opacity-5 group-hover:scale-110 transition-transform duration-500">
                      ✨
                    </div>
                  </div>
                )}
              </div>

              <div className="flex gap-2 pt-3 border-t border-gray-50 mt-auto">
                <button
                  onClick={() =>
                    setActionModal({ isOpen: true, type: 'accept', lead })
                  }
                  className="flex-1 bg-green-500 text-white py-2.5 rounded-xl text-sm font-bold hover:bg-green-600 transition-all active:scale-95 shadow-sm shadow-green-200"
                >
                  Прийняти
                </button>
                <button
                  onClick={() =>
                    setActionModal({ isOpen: true, type: 'delete', lead })
                  }
                  className="px-4 py-2.5 bg-red-50 text-red-500 rounded-xl text-sm font-bold hover:bg-red-100 transition-all active:scale-95"
                >
                  Відхилити
                </button>
              </div>
            </div>
            );
          })}
        </div>
      )}

      {loadMoreError ? (
        <div className="pt-2 text-center">
          <p className="text-sm text-red-600 mb-3">{loadMoreError}</p>
          <button
            type="button"
            onClick={() => {
              void loadMoreLeads();
            }}
            disabled={loadingMore}
            className="px-5 py-2.5 rounded-xl text-sm font-bold border border-[#e4d9cb] bg-white text-[#856142] disabled:opacity-60"
          >
            Повторити завантаження
          </button>
        </div>
      ) : null}

      {hasMore && !loadMoreError ? (
        <div className="pt-2 text-center">
          <button
            type="button"
            onClick={() => {
              void loadMoreLeads();
            }}
            disabled={loadingMore}
            className="px-5 py-2.5 rounded-xl text-sm font-bold border border-[#e4d9cb] bg-white text-[#856142] hover:bg-[#f7f3ee] disabled:opacity-60"
          >
            {loadingMore ? 'Завантаження...' : 'Завантажити ще'}
          </button>
        </div>
      ) : null}

      {loadingMore && !hasMore ? (
        <p className="pt-2 text-center text-sm text-gray-400">Завантаження...</p>
      ) : null}
    </div>
  );
}
