export type ApprovedReview = {
  _id: string;
  name: string;
  text: string;
  createdAt: string;
  /** Preformatted on server (UTC) so SSR and client text match. */
  formattedDate: string;
  source?: string;
};

/** Public API: only ISO dates and parseable strings get a displayed date. */
export function publicReviewDates(raw: unknown): { createdAt: string; formattedDate: string } {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const createdAt = raw.toISOString();
    return { createdAt, formattedDate: formatReviewDateUTC(createdAt) };
  }
  if (typeof raw === 'string') {
    const formattedDate = formatReviewDateUTC(raw);
    return { createdAt: raw, formattedDate };
  }
  return { createdAt: '', formattedDate: '' };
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
