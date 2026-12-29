import { connection } from 'next/server';
import { getTranslations } from 'next-intl/server';
import Reviews from '@/components/sections/Reviews';
import { getApprovedReviews } from '@/lib/reviews';

export async function ReviewsFallback() {
  const t = await getTranslations('Reviews');
  return (
    <section
      id="reviews"
      className="relative py-28 md:py-36 overflow-hidden bg-brand-paper"
    >
      <div className="relative z-10 container mx-auto px-4 md:px-[5%]">
        <p className="font-poppins text-brand-bronze animate-pulse uppercase tracking-[0.25em] text-[10px] font-medium text-center">
          {t('loading')}
        </p>
      </div>
    </section>
  );
}

export default async function ReviewsSection() {
  // Keep this slot request-time so a temporary DB error is not cached as an empty list.
  await connection();

  try {
    const { reviews, nextCursor } = await getApprovedReviews();
    return <Reviews initialReviews={reviews} initialCursor={nextCursor} initialStatus="ready" />;
  } catch (error) {
    console.error('Failed to load approved reviews:', error);
    return <Reviews initialReviews={[]} initialStatus="error" />;
  }
}
