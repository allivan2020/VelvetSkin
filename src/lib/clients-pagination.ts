import mongoose from 'mongoose';

export const CLIENTS_PAGE_DEFAULT = 30;
export const CLIENTS_PAGE_MAX = 100;
export const CLIENTS_SEARCH_MAX = 100;
export const CLIENTS_UPCOMING_LIMIT = 5;

export type ClientsSort = 'newest' | 'upcoming';
export type ClientsNewestKind = 'date' | 'string' | 'undated';
export type ClientsUpcomingKind = 'booked' | 'unbooked';
export type ClientsCursorKind = ClientsNewestKind | ClientsUpcomingKind;

export type ClientsCursor = {
  sort: ClientsSort;
  q: string;
  kind: ClientsCursorKind;
  updatedAt: Date | null;
  updatedAtRaw: string | null;
  appointment: string | null;
  appointmentTime: string | null;
  id: string;
};

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CURSOR_KEYS = new Set(['s', 'q', 'k', 't', 'tm', 'id']);

export function parseClientsLimit(raw: string | null): number | null {
  if (raw == null || raw === '') return CLIENTS_PAGE_DEFAULT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > CLIENTS_PAGE_MAX) {
    return null;
  }
  return value;
}

export function parseClientsSort(raw: string | null): ClientsSort | null {
  if (raw == null || raw === '') return 'newest';
  if (raw === 'newest' || raw === 'upcoming') return raw;
  return null;
}

export function parseClientsSearch(raw: string | null): string | null {
  if (raw == null) return '';
  const value = raw.trim();
  if (value.length > CLIENTS_SEARCH_MAX) return null;
  return value;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function phoneSearchDigits(value: string): string {
  return value.replace(/\D/g, '');
}

/** Phone queries may contain digits and common phone punctuation only. */
export function isPhoneSearchQuery(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('@')) return false;
  if (!/^\+?[\d\s\-().]+$/.test(trimmed)) return false;
  return phoneSearchDigits(trimmed).length > 0;
}

export function phoneFlexibleRegex(digits: string): string {
  return digits
    .split('')
    .map((digit) => escapeRegex(digit))
    .join('[\\s\\-().]*');
}

/**
 * Accepted leads keep their contact in Client.phone, so that field may hold
 * a Telegram handle: @name, a t.me link, or a bare username.
 */
const TELEGRAM_CONTACT_PATTERN =
  '^\\s*@|(?:^|[/\\s.])(?:t|telegram)\\.me/|^\\s*[a-z0-9_]*[a-z_][a-z0-9_]*\\s*$';

function telegramContactRegex() {
  return { $regex: TELEGRAM_CONTACT_PATTERN, $options: 'i' };
}

export function clientsSearchFilter(q: string): Record<string, unknown> {
  if (!q) return {};
  const pattern = escapeRegex(q);
  const rx = { $regex: pattern, $options: 'i' };
  const phoneQuery = isPhoneSearchQuery(q);
  const trimmed = q.trim();
  const telegramQuery = trimmed.startsWith('@');
  const clauses: Record<string, unknown>[] = [{ name: rx }, { source: rx }];
  if (phoneQuery) {
    clauses.push({
      $and: [
        { phone: { $not: telegramContactRegex() } },
        { phone: { $regex: phoneFlexibleRegex(phoneSearchDigits(q)) } },
      ],
    });
    return { $or: clauses };
  }
  clauses.push({ phone: rx }, { telegram: rx });
  if (telegramQuery) {
    const handle = trimmed.slice(1).trim();
    if (handle) {
      const handleRx = { $regex: escapeRegex(handle), $options: 'i' };
      clauses.push(
        { telegram: handleRx },
        {
          $and: [{ phone: telegramContactRegex() }, { phone: handleRx }],
        },
      );
    }
  }
  return { $or: clauses };
}

export function appointmentTimeOrDefault(value: unknown): string {
  return typeof value === 'string' && value ? value : '10:00';
}

export function hasBookedAppointment(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

function parseIsoDate(value: string): Date | null {
  if (!ISO_DATE_RE.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.toISOString() !== value) return null;
  return parsed;
}

function decodeBase64UrlStrict(raw: string): string | null {
  if (!raw || raw.length > 1024 || !BASE64URL_RE.test(raw)) return null;
  try {
    const decoded = Buffer.from(raw, 'base64url');
    if (decoded.toString('base64url') !== raw) return null;
    return decoded.toString('utf8');
  } catch {
    return null;
  }
}

export function encodeClientsCursor(input: {
  sort: ClientsSort;
  q: string;
  doc: {
    _id: unknown;
    updatedAt?: unknown;
    nextAppointment?: unknown;
    nextAppointmentTime?: unknown;
  };
}): string {
  const id = String(input.doc._id);
  if (input.sort === 'upcoming') {
    if (hasBookedAppointment(input.doc.nextAppointment)) {
      return Buffer.from(
        JSON.stringify({
          s: 'upcoming',
          q: input.q,
          k: 'booked',
          t: String(input.doc.nextAppointment),
          tm: appointmentTimeOrDefault(input.doc.nextAppointmentTime),
          id,
        }),
        'utf8',
      ).toString('base64url');
    }
    return Buffer.from(
      JSON.stringify({
        s: 'upcoming',
        q: input.q,
        k: 'unbooked',
        t: null,
        id,
      }),
      'utf8',
    ).toString('base64url');
  }

  let payload: Record<string, unknown>;
  if (
    input.doc.updatedAt instanceof Date &&
    !Number.isNaN(input.doc.updatedAt.getTime())
  ) {
    payload = {
      s: 'newest',
      q: input.q,
      k: 'date',
      t: input.doc.updatedAt.toISOString(),
      id,
    };
  } else if (typeof input.doc.updatedAt === 'string') {
    payload = {
      s: 'newest',
      q: input.q,
      k: 'string',
      t: input.doc.updatedAt,
      id,
    };
  } else {
    payload = { s: 'newest', q: input.q, k: 'undated', t: null, id };
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeClientsCursor(raw: string): ClientsCursor | null {
  const text = decodeBase64UrlStrict(raw);
  if (text == null) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const keys = Object.keys(parsed);
    if (keys.some((key) => !CURSOR_KEYS.has(key))) return null;
    if (parsed.s !== 'newest' && parsed.s !== 'upcoming') return null;
    if (typeof parsed.q !== 'string' || parsed.q.length > CLIENTS_SEARCH_MAX) {
      return null;
    }
    if (typeof parsed.id !== 'string' || !OBJECT_ID_RE.test(parsed.id)) {
      return null;
    }
    if (typeof parsed.k !== 'string') return null;

    if (parsed.s === 'newest') {
      if (parsed.tm !== undefined) return null;
      if (parsed.k === 'date') {
        if (typeof parsed.t !== 'string') return null;
        const updatedAt = parseIsoDate(parsed.t);
        if (!updatedAt) return null;
        return {
          sort: 'newest',
          q: parsed.q,
          kind: 'date',
          updatedAt,
          updatedAtRaw: parsed.t,
          appointment: null,
          appointmentTime: null,
          id: parsed.id,
        };
      }
      if (parsed.k === 'string') {
        if (typeof parsed.t !== 'string') return null;
        return {
          sort: 'newest',
          q: parsed.q,
          kind: 'string',
          updatedAt: null,
          updatedAtRaw: parsed.t,
          appointment: null,
          appointmentTime: null,
          id: parsed.id,
        };
      }
      if (parsed.k === 'undated' && parsed.t === null) {
        return {
          sort: 'newest',
          q: parsed.q,
          kind: 'undated',
          updatedAt: null,
          updatedAtRaw: null,
          appointment: null,
          appointmentTime: null,
          id: parsed.id,
        };
      }
      return null;
    }

    if (parsed.k === 'booked') {
      if (typeof parsed.t !== 'string' || !parsed.t) return null;
      if (typeof parsed.tm !== 'string' || !parsed.tm) return null;
      return {
        sort: 'upcoming',
        q: parsed.q,
        kind: 'booked',
        updatedAt: null,
        updatedAtRaw: null,
        appointment: parsed.t,
        appointmentTime: parsed.tm,
        id: parsed.id,
      };
    }
    if (parsed.k === 'unbooked' && parsed.t === null && parsed.tm === undefined) {
      return {
        sort: 'upcoming',
        q: parsed.q,
        kind: 'unbooked',
        updatedAt: null,
        updatedAtRaw: null,
        appointment: null,
        appointmentTime: null,
        id: parsed.id,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function startClientsPhase(
  sort: ClientsSort,
  cursor: ClientsCursor | null,
): ClientsCursorKind {
  if (cursor) return cursor.kind;
  return sort === 'upcoming' ? 'booked' : 'date';
}

export function nextClientsPhase(
  sort: ClientsSort,
  phase: ClientsCursorKind,
): ClientsCursorKind | null {
  if (sort === 'newest') {
    if (phase === 'date') return 'string';
    if (phase === 'string') return 'undated';
    return null;
  }
  if (phase === 'booked') return 'unbooked';
  return null;
}

function andFilters(
  ...parts: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> {
  const filters = parts.filter(
    (part): part is Record<string, unknown> =>
      Boolean(part) && Object.keys(part as Record<string, unknown>).length > 0,
  );
  if (filters.length === 0) return {};
  if (filters.length === 1) return filters[0];
  return { $and: filters };
}

export function newestPhaseFilter(
  phase: ClientsNewestKind,
  cursor: ClientsCursor | null,
): Record<string, unknown> {
  const id =
    cursor && cursor.kind === phase
      ? new mongoose.Types.ObjectId(cursor.id)
      : null;

  if (phase === 'date') {
    const typeFilter = { updatedAt: { $type: 'date' } };
    if (!cursor || cursor.kind !== 'date' || !cursor.updatedAt || !id) {
      return typeFilter;
    }
    return {
      $and: [
        typeFilter,
        {
          $or: [
            { updatedAt: { $lt: cursor.updatedAt } },
            { updatedAt: cursor.updatedAt, _id: { $lt: id } },
          ],
        },
      ],
    };
  }

  if (phase === 'string') {
    const typeFilter = { updatedAt: { $type: 'string' } };
    if (
      !cursor ||
      cursor.kind !== 'string' ||
      cursor.updatedAtRaw == null ||
      !id
    ) {
      return typeFilter;
    }
    return {
      $and: [
        typeFilter,
        {
          $or: [
            { updatedAt: { $lt: cursor.updatedAtRaw } },
            { updatedAt: cursor.updatedAtRaw, _id: { $lt: id } },
          ],
        },
      ],
    };
  }

  if (!cursor || cursor.kind !== 'undated' || !id) {
    return { updatedAt: null };
  }
  return {
    updatedAt: null,
    _id: { $lt: id },
  };
}

export const BOOKED_APPOINTMENT_FILTER = {
  nextAppointment: { $type: 'string', $gt: '' },
};

export const UNBOOKED_APPOINTMENT_FILTER = {
  $or: [
    { nextAppointment: { $exists: false } },
    { nextAppointment: null },
    { nextAppointment: '' },
  ],
};

export function upcomingBookedCursorFilter(
  cursor: ClientsCursor,
): Record<string, unknown> {
  const id = new mongoose.Types.ObjectId(cursor.id);
  const date = cursor.appointment || '';
  const time = cursor.appointmentTime || '10:00';
  return {
    $or: [
      { nextAppointment: { $gt: date } },
      {
        nextAppointment: date,
        _sortTime: { $gt: time },
      },
      {
        nextAppointment: date,
        _sortTime: time,
        _id: { $gt: id },
      },
    ],
  };
}

export function clientsPhaseMatch(input: {
  sort: ClientsSort;
  q: string;
  phase: ClientsCursorKind;
  cursor: ClientsCursor | null;
}): Record<string, unknown> {
  const search = clientsSearchFilter(input.q);
  if (input.sort === 'newest') {
    return andFilters(
      search,
      newestPhaseFilter(input.phase as ClientsNewestKind, input.cursor),
    );
  }
  if (input.phase === 'booked') {
    return andFilters(search, BOOKED_APPOINTMENT_FILTER);
  }
  const id =
    input.cursor && input.cursor.kind === 'unbooked'
      ? new mongoose.Types.ObjectId(input.cursor.id)
      : null;
  return andFilters(
    search,
    UNBOOKED_APPOINTMENT_FILTER,
    id ? { _id: { $gt: id } } : null,
  );
}

export const NEWEST_CLIENTS_SORT = { updatedAt: -1, _id: -1 } as const;
export const UNBOOKED_CLIENTS_SORT = { _id: 1 } as const;

export function bookedAppointmentSortPipeline(
  match: Record<string, unknown>,
  limit: number,
  cursor: ClientsCursor | null = null,
): Record<string, unknown>[] {
  const pipeline: Record<string, unknown>[] = [
    { $match: match },
    {
      $addFields: {
        _sortTime: {
          $cond: [
            {
              $and: [
                { $eq: [{ $type: '$nextAppointmentTime' }, 'string'] },
                { $gt: [{ $strLenCP: '$nextAppointmentTime' }, 0] },
              ],
            },
            '$nextAppointmentTime',
            '10:00',
          ],
        },
      },
    },
  ];
  if (cursor && cursor.kind === 'booked') {
    pipeline.push({ $match: upcomingBookedCursorFilter(cursor) });
  }
  pipeline.push(
    { $sort: { nextAppointment: 1, _sortTime: 1, _id: 1 } },
    { $limit: limit },
    { $project: { _sortTime: 0 } },
  );
  return pipeline;
}

export function parseCalendarRange(
  fromRaw: string | null,
  toRaw: string | null,
): { from: string; to: string } | null {
  if (!fromRaw || !toRaw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !/^\d{4}-\d{2}-\d{2}$/.test(toRaw)) {
    return null;
  }
  if (fromRaw > toRaw) return null;
  const from = Date.parse(`${fromRaw}T00:00:00.000Z`);
  const to = Date.parse(`${toRaw}T00:00:00.000Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  const days = Math.round((to - from) / 86_400_000) + 1;
  if (days < 1 || days > 31) return null;
  return { from: fromRaw, to: toRaw };
}

export const CALENDAR_APPOINTMENT_PROJECTION = {
  name: 1,
  phone: 1,
  nextAppointment: 1,
  nextAppointmentTime: 1,
  nextAppointmentService: 1,
} as const;
