/** Circular offset so the active card stays at 0 and neighbors wrap. */
export function circularOffset(
  index: number,
  activeIndex: number,
  total: number,
): number {
  if (total <= 0) return 0;
  let offset = index - activeIndex;
  const half = Math.floor(total / 2);
  if (offset > half) offset -= total;
  if (offset < -half) offset += total;
  return offset;
}

export type CarouselCardMotion = {
  offset: number;
  isActive: boolean;
  isNeighbor: boolean;
  visible: boolean;
  x: string;
  scale: number;
  opacity: number;
  zIndex: number;
};

/**
 * One centered card, at most one visible neighbor on each side.
 * Far cards stay off-stage so they cannot stack or catch clicks.
 */
export function carouselCardMotion(
  index: number,
  activeIndex: number,
  total: number,
): CarouselCardMotion {
  const offset = circularOffset(index, activeIndex, total);
  const isActive = offset === 0;
  const isNeighbor = Math.abs(offset) === 1;
  const visible = total > 0 && (isActive || isNeighbor);

  let x = '0%';
  if (offset > 0) x = isNeighbor ? '105%' : '210%';
  if (offset < 0) x = isNeighbor ? '-105%' : '-210%';

  return {
    offset,
    isActive,
    isNeighbor,
    visible,
    x,
    scale: isActive ? 1 : 0.92,
    opacity: isActive ? 1 : isNeighbor ? 0.35 : 0,
    zIndex: isActive ? 10 : isNeighbor ? 5 : 0,
  };
}

export function shouldShowCarouselNav(total: number): boolean {
  return total > 1;
}

export function visibleCarouselIndexes(
  activeIndex: number,
  total: number,
): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < total; index += 1) {
    if (carouselCardMotion(index, activeIndex, total).visible) {
      indexes.push(index);
    }
  }
  return indexes;
}

export function isTextOverflowing(
  scrollHeight: number,
  clientHeight: number,
): boolean {
  return scrollHeight - clientHeight > 1;
}
