'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import toast, { Toaster } from 'react-hot-toast';
import ConfirmModal from './ConfirmModal';
import AddVisitModal from './AddVisitModal';
import NextAppointmentModal from './NextAppointmentModal';
import { formatSlotUk } from '@/lib/appointments';
import {
  applyReconciledClient,
  checkClientUpdates,
  clearConfirmedNoteDraft,
  clientDeleteOutcomeFromStatus,
  clientListAnchor,
  clientWriteOutcomeFromNetwork,
  interpretPatchResponse,
  mergeClientsById,
  parseClientStateResponseText,
  pickClientUpdates,
  readClientFromStateBody,
  readPatchClientBody,
  reconcileUnknownClientCheck,
  remainingClientUpdates,
  restoreClientAt,
  selectionStillCurrent,
  type ClientListAnchor,
} from '@/lib/clients-list-state';

type DeleteRestore = {
  requestId: number;
  search: string;
  sort: string;
  anchor: ClientListAnchor;
};

interface Visit {
  date: string;
  zones: string[];
  notes: string;
  price: number;
}

interface Client {
  _id: string;
  name: string;
  phone: string;
  telegram: string;
  source: string;
  visits: Visit[];
  generalNotes: string;
  nextAppointment: string;
  nextAppointmentTime?: string;
  nextAppointmentService?: string;
  updatedAt: string;
}

type ClientsPageResponse = {
  clients?: Client[];
  nextCursor?: string | null;
  hasMore?: boolean;
  total?: number;
  upcoming?: Client[];
};

function parseClientsPage(data: unknown): {
  clients: Client[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
  upcoming: Client[];
} {
  const page = (data || {}) as ClientsPageResponse;
  return {
    clients: Array.isArray(page.clients) ? page.clients : [],
    nextCursor: page.nextCursor || null,
    hasMore: Boolean(page.hasMore && page.nextCursor),
    total: typeof page.total === 'number' ? page.total : 0,
    upcoming: Array.isArray(page.upcoming) ? page.upcoming : [],
  };
}

function asClient(value: Record<string, unknown>, fallback?: Client): Client {
  return {
    _id: String(value._id || fallback?._id || ''),
    name: typeof value.name === 'string' ? value.name : fallback?.name || '',
    phone: typeof value.phone === 'string' ? value.phone : fallback?.phone || '',
    telegram:
      typeof value.telegram === 'string'
        ? value.telegram
        : fallback?.telegram || '',
    source:
      typeof value.source === 'string' ? value.source : fallback?.source || '',
    visits: Array.isArray(value.visits)
      ? (value.visits as Visit[])
      : fallback?.visits || [],
    generalNotes:
      typeof value.generalNotes === 'string'
        ? value.generalNotes
        : fallback?.generalNotes || '',
    nextAppointment:
      typeof value.nextAppointment === 'string'
        ? value.nextAppointment
        : fallback?.nextAppointment || '',
    nextAppointmentTime:
      typeof value.nextAppointmentTime === 'string'
        ? value.nextAppointmentTime
        : fallback?.nextAppointmentTime,
    nextAppointmentService:
      typeof value.nextAppointmentService === 'string'
        ? value.nextAppointmentService
        : fallback?.nextAppointmentService,
    updatedAt:
      typeof value.updatedAt === 'string'
        ? value.updatedAt
        : fallback?.updatedAt || '',
  };
}

type PendingCheck = {
  client: Client;
  kind: 'write' | 'delete';
  updates?: Partial<Client>;
  restore?: DeleteRestore;
};

type ClientOps = {
  seq: number;
  deleteSeq: number;
  fieldSeq: Map<string, number>;
  active: Set<number>;
  overlapped: Set<number>;
  pending: PendingCheck | null;
  checkToken: number;
  checking: boolean;
  resume: boolean;
};

export default function ClientsTab() {
  const [clients, setClients] = useState<Client[]>([]);
  const [upcomingSoon, setUpcomingSoon] = useState<Client[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<'newest' | 'upcoming'>('newest');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [appliedSort, setAppliedSort] = useState<'newest' | 'upcoming'>('newest');
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const requestSeqRef = useRef(0);
  const upcomingSeqRef = useRef(0);
  const loadMoreLockRef = useRef(false);
  const removedIdsRef = useRef(new Set<string>());
  const opsRef = useRef(new Map<string, ClientOps>());
  const searchRef = useRef(search);
  const sortRef = useRef(sortBy);
  const [pendingChecks, setPendingChecks] = useState<PendingCheck[]>([]);
  const [busyChecks, setBusyChecks] = useState<string[]>([]);

  searchRef.current = search;
  sortRef.current = sortBy;

  const [deleteModal, setDeleteModal] = useState<{
    isOpen: boolean;
    clientId: string | null;
    clientName: string;
  }>({
    isOpen: false,
    clientId: null,
    clientName: '',
  });

  const [visitModal, setVisitModal] = useState<{
    isOpen: boolean;
    client: Client | null;
  }>({
    isOpen: false,
    client: null,
  });

  const [appointmentModal, setAppointmentModal] = useState<{
    isOpen: boolean;
    client: Client | null;
  }>({
    isOpen: false,
    client: null,
  });

  const selectionReady =
    appliedSearch === search && appliedSort === sortBy && !loadError;
  const visibleClients = selectionReady ? clients : [];
  const checking =
    pendingChecks.length > 0 &&
    pendingChecks.every((item) => busyChecks.includes(item.client._id));

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(searchInput.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const refreshUpcoming = useCallback(async () => {
    const seq = ++upcomingSeqRef.current;
    try {
      const res = await fetch('/api/clients?limit=1&sort=upcoming');
      if (seq !== upcomingSeqRef.current) return;
      if (!res.ok) return;
      const page = parseClientsPage(await res.json());
      if (seq !== upcomingSeqRef.current) return;
      setUpcomingSoon(
        page.upcoming.filter((client) => !removedIdsRef.current.has(client._id)),
      );
      if (typeof page.total === 'number') setTotal(page.total);
    } catch {
      /* keep the last known upcoming block */
    }
  }, []);

  const fetchClients = useCallback(async (opts?: { silent?: boolean }) => {
    const requestId = ++requestSeqRef.current;
    const requestSearch = search;
    const requestSort = sortBy;
    setLoadError(null);
    if (!opts?.silent) setLoading(true);
    else setListLoading(true);
    try {
      const params = new URLSearchParams({
        limit: '30',
        sort: requestSort,
      });
      if (requestSearch) params.set('q', requestSearch);
      const res = await fetch(`/api/clients?${params.toString()}`);
      if (requestId !== requestSeqRef.current) return;
      if (!res.ok) {
        setLoadError('Помилка завантаження бази');
        toast.error('Помилка завантаження бази');
        return;
      }
      const page = parseClientsPage(await res.json());
      if (
        !selectionStillCurrent({
          requestId,
          currentRequestId: requestSeqRef.current,
          search: requestSearch,
          currentSearch: searchRef.current,
          sort: requestSort,
          currentSort: sortRef.current,
        })
      ) {
        return;
      }
      setClients(
        page.clients.filter((client) => !removedIdsRef.current.has(client._id)),
      );
      setTotal(page.total);
      setUpcomingSoon(page.upcoming);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      setLoadMoreError(null);
      setAppliedSearch(requestSearch);
      setAppliedSort(requestSort);
    } catch {
      if (requestId !== requestSeqRef.current) return;
      setLoadError('Помилка завантаження бази');
      toast.error('Помилка завантаження бази');
    } finally {
      if (requestId === requestSeqRef.current) {
        setLoading(false);
        setListLoading(false);
      }
    }
  }, [search, sortBy]);

  const loadMoreClients = useCallback(async () => {
    if (!hasMore || !nextCursor || loadMoreLockRef.current) return;
    if (appliedSearch !== search || appliedSort !== sortBy) return;
    loadMoreLockRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    const requestId = requestSeqRef.current;
    const requestSearch = search;
    const requestSort = sortBy;
    try {
      const params = new URLSearchParams({
        limit: '30',
        sort: requestSort,
        cursor: nextCursor,
      });
      if (requestSearch) params.set('q', requestSearch);
      const res = await fetch(`/api/clients?${params.toString()}`);
      if (requestId !== requestSeqRef.current) return;
      if (!res.ok) {
        setLoadMoreError('Не вдалося завантажити ще клієнтів');
        toast.error('Не вдалося завантажити ще клієнтів');
        return;
      }
      const page = parseClientsPage(await res.json());
      if (
        !selectionStillCurrent({
          requestId,
          currentRequestId: requestSeqRef.current,
          search: requestSearch,
          currentSearch: searchRef.current,
          sort: requestSort,
          currentSort: sortRef.current,
        })
      ) {
        return;
      }
      setClients((prev) =>
        mergeClientsById(prev, page.clients, removedIdsRef.current),
      );
      setTotal(page.total);
      setUpcomingSoon(page.upcoming);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch {
      if (requestId !== requestSeqRef.current) return;
      setLoadMoreError('Не вдалося завантажити ще клієнтів');
      toast.error('Не вдалося завантажити ще клієнтів');
    } finally {
      loadMoreLockRef.current = false;
      setLoadingMore(false);
    }
  }, [appliedSearch, appliedSort, hasMore, nextCursor, search, sortBy]);

  const didLoadRef = useRef(false);
  useEffect(() => {
    setNextCursor(null);
    setHasMore(false);
    void fetchClients({ silent: didLoadRef.current });
    didLoadRef.current = true;
  }, [fetchClients]);

  const applyServerClient = useCallback(
    (serverClient: Client, allowInsert: boolean) => {
      setClients((prev) => applyReconciledClient(prev, serverClient, allowInsert));
    },
    [],
  );

  const restoreDeletedClient = useCallback(
    (client: Client, restore: DeleteRestore | undefined) => {
      if (!restore) return;
      const isCurrent = () =>
        selectionStillCurrent({
          requestId: restore.requestId,
          currentRequestId: requestSeqRef.current,
          search: restore.search,
          currentSearch: searchRef.current,
          sort: restore.sort,
          currentSort: sortRef.current,
        });
      if (!isCurrent()) return;
      setClients((prev) => {
        if (!isCurrent() || removedIdsRef.current.has(client._id)) return prev;
        return restoreClientAt(prev, client, restore.anchor);
      });
    },
    [],
  );

  const opsFor = useCallback((id: string): ClientOps => {
    let ops = opsRef.current.get(id);
    if (!ops) {
      ops = {
        seq: 0,
        deleteSeq: 0,
        fieldSeq: new Map(),
        active: new Set(),
        overlapped: new Set(),
        pending: null,
        checkToken: 0,
        checking: false,
        resume: false,
      };
      opsRef.current.set(id, ops);
    }
    return ops;
  }, []);

  const publishChecks = useCallback(() => {
    const pending: PendingCheck[] = [];
    const busy: string[] = [];
    for (const [id, ops] of opsRef.current) {
      if (!ops.pending) continue;
      pending.push(ops.pending);
      if (ops.checking || (ops.resume && ops.active.size > 0)) busy.push(id);
    }
    setPendingChecks(pending);
    setBusyChecks(busy);
  }, []);

  const setPending = useCallback(
    (id: string, pending: PendingCheck | null) => {
      const ops = opsFor(id);
      ops.pending = pending;
      if (!pending) {
        ops.checkToken += 1;
        ops.checking = false;
        ops.resume = false;
      }
      publishChecks();
    },
    [opsFor, publishChecks],
  );

  /** Starts a write and invalidates any reconciliation read for this client. */
  const beginWrite = (id: string) => {
    const ops = opsFor(id);
    const seq = ++ops.seq;
    if (ops.active.size > 0) {
      for (const other of ops.active) ops.overlapped.add(other);
      ops.overlapped.add(seq);
    }
    ops.active.add(seq);
    ops.checkToken += 1;
    if (ops.checking) {
      ops.checking = false;
      ops.resume = true;
    }
    publishChecks();
    return { ops, seq };
  };

  const runCheck = useCallback(
    async (id: string) => {
      const ops = opsFor(id);
      const pending = ops.pending;
      if (!pending || ops.checking) return;
      if (ops.active.size > 0) {
        ops.resume = true;
        publishChecks();
        return;
      }
      const { client, kind, updates, restore } = pending;
      const token = ++ops.checkToken;
      ops.checking = true;
      ops.resume = false;
      publishChecks();
      const isStale = () => ops.checkToken !== token;
      const requestId = requestSeqRef.current;
      const requestSearch = searchRef.current;
      const requestSort = sortRef.current;
      try {
        const res = await fetch(`/api/clients?id=${client._id}`);
        if (isStale()) return;
        const parsed = parseClientStateResponseText(await res.text());
        if (isStale()) return;
        const result = reconcileUnknownClientCheck({
          status: res.status,
          parseError: parsed.parseError,
          body: parsed.body,
          expectedId: client._id,
        });
        const selectionCurrent = selectionStillCurrent({
          requestId,
          currentRequestId: requestSeqRef.current,
          search: requestSearch,
          currentSearch: searchRef.current,
          sort: requestSort,
          currentSort: sortRef.current,
        });
        if (result === 'removed') {
          removedIdsRef.current.add(client._id);
          if (selectionCurrent) {
            setClients((prev) => prev.filter((item) => item._id !== client._id));
            setTotal((prev) => Math.max(0, prev - 1));
          }
          setUpcomingSoon((prev) =>
            prev.filter((item) => item._id !== client._id),
          );
          setPending(id, null);
          void refreshUpcoming();
          return;
        }
        if (result === 'present') {
          const raw = readClientFromStateBody(parsed.body, client._id);
          const check =
            raw && kind === 'write' && updates
              ? checkClientUpdates(raw, updates as Record<string, unknown>)
              : null;
          if (check === 'incomplete') {
            toast.error('Не вдалося перевірити стан клієнта');
            return;
          }
          const serverClient = raw ? asClient(raw, client) : null;
          if (serverClient) {
            removedIdsRef.current.delete(client._id);
            if (kind === 'delete') {
              restoreDeletedClient(serverClient, restore);
            } else if (selectionCurrent) {
              applyServerClient(serverClient, false);
            }
            if (check === 'mismatch') {
              toast.error('Зміни не збереглися');
              setPending(id, null);
              void refreshUpcoming();
              return;
            }
            if (check === 'persisted') {
              if (selectionCurrent) {
                setNoteDrafts((prev) =>
                  clearConfirmedNoteDraft(
                    prev,
                    client._id,
                    updates as Record<string, unknown>,
                  ),
                );
              }
              toast.success('Оновлено!');
            }
          }
          setPending(id, null);
          void refreshUpcoming();
          return;
        }
        toast.error('Не вдалося перевірити стан клієнта');
      } catch {
        if (isStale()) return;
        toast.error('Не вдалося перевірити стан клієнта');
      } finally {
        if (!isStale()) {
          ops.checking = false;
          publishChecks();
        }
      }
    },
    [applyServerClient, opsFor, publishChecks, refreshUpcoming, restoreDeletedClient, setPending],
  );

  const endWrite = async (id: string, seq: number) => {
    const ops = opsFor(id);
    if (!ops.active.delete(seq)) return;
    ops.overlapped.delete(seq);
    if (ops.active.size === 0 && ops.resume && ops.pending) {
      await runCheck(id);
      return;
    }
    publishChecks();
  };

  const applyClientFields = (id: string, source: Client, fields: string[]) => {
    const patch = pickClientUpdates(source, fields);
    setClients((prev) =>
      prev.map((item) => (item._id === id ? { ...item, ...patch } : item)),
    );
  };

  const updateClient = async (
    id: string,
    updates: Partial<Client>,
    previous?: Client,
  ) => {
    const current = previous || clients.find((item) => item._id === id);
    const { ops, seq } = beginWrite(id);
    const deleteSeq = ops.deleteSeq;
    const fields = Object.keys(updates);
    for (const field of fields) ops.fieldSeq.set(field, seq);
    const ownedFields = () =>
      ops.deleteSeq !== deleteSeq
        ? []
        : fields.filter((field) => ops.fieldSeq.get(field) === seq);
    const requestId = requestSeqRef.current;
    const requestSearch = searchRef.current;
    const requestSort = sortRef.current;

    const markUnknown = (owned: string[]) => {
      clientWriteOutcomeFromNetwork();
      toast.error('Результат збереження невідомий');
      if (!current) return;
      const earlier =
        ops.pending?.kind === 'write' ? ops.pending.updates || {} : {};
      ops.resume = true;
      setPending(id, {
        client: ops.pending?.client || current,
        kind: 'write',
        updates: { ...earlier, ...pickClientUpdates(updates, owned) },
      });
    };

    try {
      const res = await fetch('/api/clients', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...updates }),
      });
      if (ownedFields().length === 0) return;
      const parsed = parseClientStateResponseText(await res.text());
      const owned = ownedFields();
      if (owned.length === 0) return;
      const ownUpdates = pickClientUpdates(updates, owned);
      const overlapped = ops.overlapped.has(seq);
      const outcome = interpretPatchResponse({
        status: res.status,
        parseError: parsed.parseError,
        body: parsed.body,
        expectedId: id,
        updates: ownUpdates as Record<string, unknown>,
      });
      const selectionCurrent = selectionStillCurrent({
        requestId,
        currentRequestId: requestSeqRef.current,
        search: requestSearch,
        currentSearch: searchRef.current,
        sort: requestSort,
        currentSort: sortRef.current,
      });
      if (outcome === 'saved') {
        const raw = readPatchClientBody(parsed.body, id);
        if (raw && selectionCurrent) {
          const saved = asClient(raw, current);
          if (overlapped) applyClientFields(id, saved, owned);
          else applyServerClient(saved, false);
        }
        if (raw && selectionCurrent) {
          setNoteDrafts((prev) =>
            clearConfirmedNoteDraft(prev, id, ownUpdates as Record<string, unknown>),
          );
        }
        if (ops.pending?.kind === 'write') {
          const rest = remainingClientUpdates(ops.pending.updates || {}, ownUpdates);
          setPending(
            id,
            rest
              ? {
                  ...ops.pending,
                  client: raw ? asClient(raw, ops.pending.client) : ops.pending.client,
                  updates: rest,
                }
              : null,
          );
        }
        toast.success('Оновлено!');
        void refreshUpcoming();
        return;
      }
      if (outcome === 'unknown') {
        markUnknown(owned);
        return;
      }
      if (outcome === 'removed') {
        removedIdsRef.current.add(id);
        setPending(id, null);
        if (selectionCurrent) {
          setClients((prev) => prev.filter((item) => item._id !== id));
        }
        setUpcomingSoon((prev) => prev.filter((item) => item._id !== id));
        toast.error('Клієнта не знайдено');
        void refreshUpcoming();
        return;
      }
      toast.error('Помилка оновлення');
      if (current && selectionCurrent) {
        if (overlapped) applyClientFields(id, current, owned);
        else applyServerClient(current, false);
      }
      void refreshUpcoming();
    } catch {
      const owned = ownedFields();
      if (owned.length === 0) return;
      markUnknown(owned);
    } finally {
      await endWrite(id, seq);
    }
  };

  const confirmDeleteClient = async () => {
    if (!deleteModal.clientId) return;
    const clientId = deleteModal.clientId;
    const current = clients.find((item) => item._id === clientId);
    const { ops, seq } = beginWrite(clientId);
    ops.deleteSeq = seq;
    const requestId = requestSeqRef.current;
    const requestSearch = searchRef.current;
    const requestSort = sortRef.current;
    const anchor = clientListAnchor(clients, clientId);
    const restore: DeleteRestore | undefined = anchor
      ? { requestId, search: requestSearch, sort: requestSort, anchor }
      : undefined;
    removedIdsRef.current.add(clientId);
    setClients((prev) => prev.filter((item) => item._id !== clientId));
    setUpcomingSoon((prev) => prev.filter((item) => item._id !== clientId));
    try {
      const res = await fetch(`/api/clients?id=${clientId}`, {
        method: 'DELETE',
      });
      if (ops.deleteSeq !== seq) return;
      const outcome = clientDeleteOutcomeFromStatus(res.status);
      if (outcome === 'removed') {
        setPending(clientId, null);
        toast.success('Клієнта видалено');
        setTotal((prev) => Math.max(0, prev - 1));
        void refreshUpcoming();
        return;
      }
      removedIdsRef.current.delete(clientId);
      if (current) restoreDeletedClient(current, restore);
      toast.error('Помилка при видаленні');
      void refreshUpcoming();
    } catch {
      if (ops.deleteSeq !== seq) return;
      clientWriteOutcomeFromNetwork();
      toast.error('Результат видалення невідомий');
      if (current) {
        ops.resume = true;
        setPending(clientId, { client: current, kind: 'delete', restore });
      }
    } finally {
      await endWrite(clientId, seq);
      setDeleteModal({ isOpen: false, clientId: null, clientName: '' });
    }
  };

  const handleSaveVisit = (visitData: Visit) => {
    if (!visitModal.client) return;
    const previous = visitModal.client;
    const visits = [...previous.visits, visitData];
    setClients((prev) =>
      prev.map((c) => (c._id === previous._id ? { ...c, visits } : c)),
    );
    void updateClient(previous._id, { visits }, previous);
  };

  const handleSaveAppointment = (date: string, time: string) => {
    if (!appointmentModal.client) return;
    const previous = appointmentModal.client;
    setClients((prev) =>
      prev.map((c) =>
        c._id === previous._id
          ? {
              ...c,
              nextAppointment: date,
              nextAppointmentTime: time,
            }
          : c,
      ),
    );
    void updateClient(
      previous._id,
      {
        nextAppointment: date,
        nextAppointmentTime: time,
      },
      previous,
    );
    setAppointmentModal({ isOpen: false, client: null });
  };

  if (loading)
    return (
      <div className="p-4 text-gray-500 animate-pulse">
        Завантаження бази...
      </div>
    );

  if (loadError && clients.length === 0 && !search && appliedSearch === '') {
    return (
      <div className="space-y-4">
        <Toaster position="top-right" />
        <h2 className="text-xl font-bold text-gray-800">База клієнтів</h2>
        <div className="py-10 text-center">
          <p className="text-red-600 font-medium mb-4">{loadError}</p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void fetchClients();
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

      <ConfirmModal
        isOpen={deleteModal.isOpen}
        title="Видалення клієнта"
        message={`Ви точно хочете видалити клієнта ${deleteModal.clientName} та всю історію візитів назавжди?`}
        onCancel={() =>
          setDeleteModal({ isOpen: false, clientId: null, clientName: '' })
        }
        onConfirm={confirmDeleteClient}
      />

      <AddVisitModal
        isOpen={visitModal.isOpen}
        onClose={() => setVisitModal({ isOpen: false, client: null })}
        onSave={handleSaveVisit}
      />

      <NextAppointmentModal
        isOpen={appointmentModal.isOpen}
        client={appointmentModal.client}
        onClose={() => setAppointmentModal({ isOpen: false, client: null })}
        onSave={handleSaveAppointment}
      />

      <div className="flex flex-col gap-4">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <h2 className="text-xl font-bold text-gray-800">
            База клієнтів ({total})
          </h2>

          <div className="bg-[#f3efe8] p-1 rounded-xl inline-flex text-sm">
            <button
              type="button"
              onClick={() => setSortBy('newest')}
              className={`px-4 py-2 rounded-lg font-bold transition-all ${sortBy === 'newest' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-700'}`}
            >
              Останні активні
            </button>
            <button
              type="button"
              onClick={() => setSortBy('upcoming')}
              className={`px-4 py-2 rounded-lg font-bold transition-all ${sortBy === 'upcoming' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-700'}`}
            >
              Найближчі записи
            </button>
          </div>
        </div>

        <label className="block">
          <span className="sr-only">Пошук клієнта</span>
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Пошук за імʼям, телефоном, Telegram..."
            className="w-full md:max-w-md px-4 py-3 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:border-[#c49f2d] focus:ring-2 focus:ring-[#c49f2d]/15"
          />
        </label>

        {pendingChecks.length > 0 ? (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
            <p className="text-sm font-medium text-amber-900">
              Результат збереження невідомий. Перевіряємо актуальний стан клієнта.
            </p>
            <button
              type="button"
              onClick={() => {
                for (const item of pendingChecks) {
                  if (!busyChecks.includes(item.client._id)) {
                    void runCheck(item.client._id);
                  }
                }
              }}
              disabled={checking}
              className="mt-2 px-4 py-2 rounded-xl text-sm font-bold border border-[#e4d9cb] bg-white text-[#856142] disabled:opacity-60"
            >
              {checking ? 'Перевірка...' : 'Повторити перевірку'}
            </button>
          </div>
        ) : null}

        {sortBy === 'upcoming' && upcomingSoon.length > 0 && !search && (
          <div className="rounded-2xl border border-[#e8dfd2] bg-[#fbf7f1] p-4">
            <p className="text-xs font-bold uppercase tracking-widest text-[#856142] mb-3">
              Найближчі
            </p>
            <ul className="space-y-2">
              {upcomingSoon.map((c) => (
                <li
                  key={c._id}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <span className="font-semibold text-gray-900">{c.name}</span>
                  <span className="text-[#856142] font-medium">
                    {formatSlotUk(c.nextAppointment, c.nextAppointmentTime)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {loadError ? (
        <div className="py-10 text-center">
          <p className="text-red-600 font-medium mb-4">{loadError}</p>
          <button
            type="button"
            onClick={() => {
              void fetchClients({ silent: true });
            }}
            className="px-5 py-2.5 rounded-xl text-sm font-bold bg-[#c49f2d] text-white shadow-md"
          >
            Повторити завантаження
          </button>
        </div>
      ) : listLoading || !selectionReady ? (
        <p className="text-gray-500 italic">Завантаження бази...</p>
      ) : visibleClients.length === 0 && pendingChecks.length === 0 ? (
        <p className="text-gray-500 italic">
          {search
            ? 'Нікого не знайдено за цим запитом.'
            : 'База клієнтів поки порожня.'}
        </p>
      ) : visibleClients.length === 0 ? null : (
        <div className="grid gap-4">
          {visibleClients.map((client) => (
            <div
              key={client._id}
              className="p-5 border rounded-2xl bg-white shadow-sm border-gray-100 relative"
            >
              <button
                onClick={() =>
                  setDeleteModal({
                    isOpen: true,
                    clientId: client._id,
                    clientName: client.name,
                  })
                }
                className="absolute top-4 right-4 p-2 text-gray-300 hover:text-red-500 hover:bg-red-50 rounded-full transition-all"
                title="Видалити клієнта"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="18"
                  height="18"
                  fill="currentColor"
                  viewBox="0 0 16 16"
                >
                  <path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5 v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z" />
                  <path
                    fillRule="evenodd"
                    d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"
                  />
                </svg>
              </button>

              <div className="flex flex-col md:flex-row justify-between gap-4 mb-4 border-b border-gray-50 pb-4 pr-10">
                <div>
                  <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                    {client.name}
                    <span className="text-[10px] bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full uppercase font-bold tracking-wider">
                      {client.source}
                    </span>
                  </h3>
                  <p className="text-gray-600 text-sm mt-1">
                    📞 {client.phone}
                  </p>
                </div>
                <div className="md:text-right shrink-0">
                  <button
                    onClick={() =>
                      setAppointmentModal({ isOpen: true, client })
                    }
                    className={`text-sm font-bold px-4 py-2 rounded-xl transition-all shadow-sm active:scale-95 ${
                      client.nextAppointment
                        ? 'bg-amber-100 text-amber-800 hover:bg-amber-200 border border-amber-200'
                        : 'bg-white text-gray-500 hover:bg-gray-50 border border-dashed border-gray-300'
                    }`}
                  >
                    {client.nextAppointment
                      ? `🗓 ${formatSlotUk(client.nextAppointment, client.nextAppointmentTime)}`
                      : '🗓 Запланувати візит'}
                  </button>
                </div>
              </div>

              <div className="mb-5 bg-gray-50/50 p-3 rounded-xl border border-gray-100">
                <h4 className="font-bold text-xs text-gray-500 uppercase tracking-widest mb-2 flex items-center gap-2">
                  📝 Замітки про клієнта (автозбереження)
                </h4>
                <textarea
                  className="w-full p-2 text-sm bg-white border border-gray-200 focus:border-purple-300 rounded-lg transition-all outline-none resize-y"
                  placeholder="Особливості шкіри, алергії, побажання..."
                  rows={2}
                  value={noteDrafts[client._id] ?? (client.generalNotes || '')}
                  onChange={(e) => {
                    const value = e.target.value;
                    setNoteDrafts((prev) => ({ ...prev, [client._id]: value }));
                  }}
                  onBlur={(e) => {
                    if (e.target.value !== (client.generalNotes || '')) {
                      void updateClient(
                        client._id,
                        { generalNotes: e.target.value },
                        client,
                      );
                    }
                  }}
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-3">
                  <h4 className="font-bold text-sm text-gray-700">
                    Історія процедур ({client.visits?.length || 0}):
                  </h4>
                  <button
                    onClick={() => setVisitModal({ isOpen: true, client })}
                    className="text-xs bg-green-50 text-green-700 font-bold px-3 py-1.5 rounded-lg hover:bg-green-100 transition-all flex items-center gap-1 active:scale-95"
                  >
                    <span>+</span> Записати візит
                  </button>
                </div>

                {!client.visits || client.visits.length === 0 ? (
                  <p className="text-sm text-gray-400 italic">
                    Немає записів про візити
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {client.visits.map((visit, idx) => (
                      <li
                        key={idx}
                        className="text-sm bg-gray-50 p-3 rounded-xl border border-gray-100 flex flex-col md:flex-row md:items-center gap-2 md:gap-4"
                      >
                        <span className="font-bold text-gray-800 whitespace-nowrap bg-white px-2 py-1 rounded shadow-sm">
                          {visit.date}
                        </span>
                        <span className="text-gray-900 font-medium">
                          {visit.zones?.join(', ') || 'Зони не вказані'}
                        </span>
                        {visit.notes && (
                          <span className="text-gray-500 text-xs italic flex-1 md:text-center px-2">
                            {visit.notes}
                          </span>
                        )}
                        {visit.price > 0 && (
                          <span className="font-bold text-green-700 whitespace-nowrap bg-green-50 px-2 py-1 rounded ml-auto">
                            {new Intl.NumberFormat('uk-UA', {
                              style: 'currency',
                              currency: 'UAH',
                              maximumFractionDigits: 0,
                            }).format(visit.price)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {loadMoreError ? (
        <div className="pt-2 text-center">
          <p className="text-sm text-red-600 mb-3">{loadMoreError}</p>
          <button
            type="button"
            onClick={() => {
              void loadMoreClients();
            }}
            disabled={loadingMore}
            className="px-5 py-2.5 rounded-xl text-sm font-bold border border-[#e4d9cb] bg-white text-[#856142] disabled:opacity-60"
          >
            Повторити завантаження
          </button>
        </div>
      ) : null}

      {hasMore && !loadMoreError && selectionReady ? (
        <div className="pt-2 text-center">
          <button
            type="button"
            onClick={() => {
              void loadMoreClients();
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
