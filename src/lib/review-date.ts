export type ApprovedReview = {
  _id: string;
  name: string;
  text: string;
  createdAt: string;
  formattedDate: string;
  source?: string;
};

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):?(\d{2}))?$/;

function calendarValid(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= last;
}

/** Accepted storage strings for public display (strict calendar, no lax parsing). */
export function normalizeAcceptedDateString(raw: string): string | null {
  const dateOnly = raw.match(DATE_ONLY);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    if (!calendarValid(y, m, d)) return null;
    return raw;
  }
  const dt = raw.match(ISO_DATETIME);
  if (!dt) return null;
  const y = Number(dt[1]);
  const mo = Number(dt[2]);
  const d = Number(dt[3]);
  if (!calendarValid(y, mo, d)) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return raw;
}

export function reviewDisplayDates(raw: unknown): { createdAt: string; formattedDate: string } {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { createdAt: '', formattedDate: '' };
    const iso = raw.toISOString();
    return { createdAt: iso, formattedDate: formatReviewDateUTC(iso) };
  }
  if (typeof raw === 'string') {
    const accepted = normalizeAcceptedDateString(raw);
    if (!accepted) return { createdAt: '', formattedDate: '' };
    return { createdAt: accepted, formattedDate: formatReviewDateUTC(accepted) };
  }
  return { createdAt: '', formattedDate: '' };
}

/** CRM list: ISO/date-only string or null. */
export function reviewAdminCreatedAt(raw: unknown): string | null {
  const d = reviewDisplayDates(raw);
  return d.createdAt || null;
}

/** Deterministic UTC date for hydration-safe rendering. */
export function formatReviewDateUTC(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}.${mm}.${yyyy}`;
}