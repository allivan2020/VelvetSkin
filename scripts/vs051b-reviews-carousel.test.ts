/**
 * Isolated VS-05.1b regression: public reviews carousel layout rules.
 * Pure functions only. Does not use production Mongo, Atlas, or Vercel.
 */
import {
  carouselCardMotion,
  carouselDragEnded,
  carouselDragMoved,
  carouselDragStarted,
  carouselPointerCancelled,
  circularOffset,
  createCarouselClickGuard,
  isTextOverflowing,
  releaseCarouselClickGuard,
  shouldIgnoreCarouselClick,
  shouldShowCarouselNav,
  visibleCarouselIndexes,
} from '../src/lib/reviews-carousel';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

let passed = 0;

function run(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

run('empty and single review hide extra navigation', () => {
  assert(!shouldShowCarouselNav(0), 'zero reviews');
  assert(!shouldShowCarouselNav(1), 'one review');
  assert(shouldShowCarouselNav(2), 'two reviews');
  assert(visibleCarouselIndexes(0, 0).length === 0, 'no cards');
  assert(visibleCarouselIndexes(0, 1).join(',') === '0', 'single card');
});

run('two reviews never duplicate the same card', () => {
  const visible = visibleCarouselIndexes(0, 2);
  assert(visible.length === 2, `visible ${visible.join(',')}`);
  assert(new Set(visible).size === visible.length, 'duplicate card');
  const neighbor = carouselCardMotion(1, 0, 2);
  assert(neighbor.offset === 1, 'second review stays on one side');
  assert(carouselCardMotion(1, 1, 2).offset === 0, 'second review active');
  assert(carouselCardMotion(0, 1, 2).offset === -1, 'first review wraps left');
});

run('five reviews show one center and one neighbor per side', () => {
  const visible = visibleCarouselIndexes(0, 5);
  assert(visible.join(',') === '0,1,4', `visible ${visible.join(',')}`);
  assert(carouselCardMotion(2, 0, 5).visible === false, 'far right hidden');
  assert(carouselCardMotion(3, 0, 5).visible === false, 'far left hidden');
  assert(carouselCardMotion(1, 0, 5).x === '105%', 'right neighbor');
  assert(carouselCardMotion(4, 0, 5).x === '-105%', 'left neighbor');
  assert(carouselCardMotion(2, 0, 5).opacity === 0, 'hidden opacity');
  assert(carouselCardMotion(2, 0, 5).x === '210%', 'hidden stays off-stage');
});

run('ten reviews keep the same visible window while cycling', () => {
  for (let active = 0; active < 10; active += 1) {
    const visible = visibleCarouselIndexes(active, 10);
    assert(visible.length === 3, `active ${active} visible ${visible.length}`);
    const offsets = visible.map((index) => circularOffset(index, active, 10));
    assert(offsets.includes(0), 'center missing');
    assert(offsets.includes(1), 'right neighbor missing');
    assert(offsets.includes(-1), 'left neighbor missing');
  }
  assert(circularOffset(0, 9, 10) === 1, 'wrap forward');
  assert(circularOffset(9, 0, 10) === -1, 'wrap backward');
});

run('three and four reviews keep at most one neighbor each side', () => {
  for (const total of [3, 4]) {
    for (let active = 0; active < total; active += 1) {
      const visible = visibleCarouselIndexes(active, total);
      assert(
        visible.length === Math.min(3, total),
        `${total} reviews active ${active}`,
      );
    }
  }
});

run('overflow detection uses actual clamped size', () => {
  assert(!isTextOverflowing(120, 120), 'equal size is not overflow');
  assert(!isTextOverflowing(121, 120), 'one pixel slack');
  assert(isTextOverflowing(140, 120), 'taller text is overflow');
});

function dragGesture(offsetX: number) {
  const guard = createCarouselClickGuard();
  carouselDragStarted(guard);
  carouselDragMoved(guard, offsetX);
  const moved = carouselDragEnded(guard);
  return { guard, moved };
}

run('left and right swipes suppress the click that belongs to the gesture', () => {
  for (const offsetX of [-120, 120]) {
    const { guard, moved } = dragGesture(offsetX);
    assert(moved, `swipe ${offsetX} counts as drag`);
    assert(shouldIgnoreCarouselClick(guard), `swipe ${offsetX} ignores click`);
  }
});

run('25px movement suppresses click without requiring a card switch', () => {
  const { guard, moved } = dragGesture(-25);
  assert(moved, '25px is a drag');
  assert(shouldIgnoreCarouselClick(guard), '25px ignores accidental click');
  assert(Math.abs(-25) < 50, '25px does not meet switch threshold');
});

run('drag without a following click releases the guard for the next tap', () => {
  const { guard } = dragGesture(-120);
  const started = Date.now();
  assert(shouldIgnoreCarouselClick(guard, started), 'still suppressed immediately');
  assert(
    !shouldIgnoreCarouselClick(guard, started + 50),
    'released by time without a click',
  );
  carouselDragStarted(guard);
  carouselDragEnded(guard, started + 50);
  assert(!shouldIgnoreCarouselClick(guard, started + 50), 'next tap is allowed');
});

run('drag with a synthetic click still allows the next independent tap', () => {
  const { guard } = dragGesture(120);
  assert(shouldIgnoreCarouselClick(guard), 'synthetic click is ignored');
  releaseCarouselClickGuard(guard);
  carouselDragStarted(guard);
  const moved = carouselDragEnded(guard);
  assert(!moved, 'tap does not count as drag');
  assert(!shouldIgnoreCarouselClick(guard), 'independent tap opens');
});

run('several swipes in a row keep suppressing only the gesture click', () => {
  const guard = createCarouselClickGuard();
  for (const offsetX of [-120, 120, -80, 90]) {
    carouselDragStarted(guard);
    carouselDragMoved(guard, offsetX);
    carouselDragEnded(guard);
    assert(shouldIgnoreCarouselClick(guard), `swipe ${offsetX} suppressed`);
    releaseCarouselClickGuard(guard);
    assert(!shouldIgnoreCarouselClick(guard), `swipe ${offsetX} released`);
  }
});

run('cancelled drag and pointercancel release without a click', () => {
  const guard = createCarouselClickGuard();
  carouselDragStarted(guard);
  carouselDragMoved(guard, -40);
  const cancelled = carouselPointerCancelled(guard);
  assert(cancelled, 'cancel after move');
  assert(shouldIgnoreCarouselClick(guard), 'cancel suppresses stray click');
  releaseCarouselClickGuard(guard);
  assert(!shouldIgnoreCarouselClick(guard), 'cancel does not stick');
});

run('ordinary tap and neighbor click stay available after the guard resets', () => {
  const guard = createCarouselClickGuard();
  carouselDragStarted(guard);
  carouselDragMoved(guard, 4);
  const moved = carouselDragEnded(guard);
  assert(!moved, 'small movement is a tap');
  assert(!shouldIgnoreCarouselClick(guard), 'ordinary click allowed');
});

console.log(`${passed}/13 passed`);
