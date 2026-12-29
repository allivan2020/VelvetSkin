export class ReviewCursorAnchorMissingError extends Error {
  constructor() {
    super('Review cursor anchor deleted');
    this.name = 'ReviewCursorAnchorMissingError';
  }
}