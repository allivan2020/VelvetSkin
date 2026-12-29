import { reviewDisplayDates } from '@/lib/review-date';

type VisitLike = {
  date?: unknown;
  zones?: unknown;
  notes?: unknown;
  price?: unknown;
};

function asString(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeVisit(visit: VisitLike) {
  return {
    ...visit,
    date: asString(visit.date),
    zones: Array.isArray(visit.zones) ? visit.zones.map((zone) => String(zone)) : [],
    notes: asString(visit.notes),
    price: typeof visit.price === 'number' ? visit.price : 0,
  };
}

/** Native collection reads skip Mongoose defaults; restore the old GET shape. */
export function serializeClientForAdmin(doc: Record<string, unknown>) {
  const visits = Array.isArray(doc.visits)
    ? doc.visits.map((visit) =>
        normalizeVisit((visit || {}) as VisitLike),
      )
    : [];
  return {
    ...doc,
    telegram: asString(doc.telegram),
    source: asString(doc.source),
    visits,
    generalNotes: asString(doc.generalNotes),
    nextAppointment: asString(doc.nextAppointment),
    nextAppointmentTime: asString(doc.nextAppointmentTime),
    nextAppointmentService: asString(doc.nextAppointmentService),
  };
}

export function serializeReviewForAdmin(doc: Record<string, unknown>) {
  const dates = reviewDisplayDates(doc.createdAt);
  return {
    _id: doc._id,
    name: asString(doc.name),
    text: asString(doc.text),
    createdAt: dates.createdAt || undefined,
    formattedDate: dates.formattedDate || undefined,
    source: asString(doc.source, 'Сайт') || 'Сайт',
    isApproved: doc.isApproved === true,
  };
}

export function serializeLeadForAdmin(doc: Record<string, unknown>) {
  return {
    ...doc,
    status: asString(doc.status, 'Новий') || 'Новий',
    selections: Array.isArray(doc.selections) ? doc.selections : [],
    experience: asString(doc.experience, 'Не вказано') || 'Не вказано',
  };
}
