export type ApprovedReview = {
  _id: string;
  name: string;
  text: string;
  createdAt: string;
  /** Preformatted on server (UTC) so SSR and client text match. */
  formattedDate: string;
  source?: string;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function strictIsoFromDate(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString();
  return ISO_DATE_RE.test(iso) ? iso : null;
}

/** Accept BSON Date or strict UTC ISO string only (no lax Date parsing). */
export function reviewDisplayDates(raw: unknown): { createdAt: string; formattedDate: string } {
  if (raw instanceof Date) {
    const createdAt = strictIsoFromDate(raw);
    if (!createdAt) return { createdAt: '', formattedDate: '' };
    return { createdAt, formattedDate: formatReviewDateUTC(createdAt) };
  }
  if (typeof raw === 'string' && ISO_DATE_RE.test(raw)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime()) || d.toISOString() !== raw) {
      return { createdAt: '', formattedDate: '' };
    }
    return { createdAt: raw, formattedDate: formatReviewDateUTC(raw) };
  }
  return { createdAt: '', formattedDate: '' };
}

export const publicReviewDates = reviewDisplayDates;

/** Deterministic UTC date for hydration-safe rendering. */
export function formatReviewDateUTC(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const iso = d.toISOString();
  if (typeof value === 'string' && value !== iso) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}.${mm}.${yyyy}`;
}