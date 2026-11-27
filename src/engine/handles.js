import { SortFailure } from './errors.js';

/**
 * A hard cap on simultaneously open file handles.
 *
 * Every run reader and run writer in the sorter must check out a handle from
 * this pool. When the merge fan-in is planned from the budget, the pool can
 * never be oversubscribed; if it is, that is an engine bug and it surfaces as
 * a named failure instead of a silent resource overrun.
 */
export class HandlePool {
  /**
   * @param {number} limit total handles the sort may use
   * @param {number} [reserved] handles the host application keeps for itself
   */
  constructor(limit, reserved = 0) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new SortFailure('plan', 'invalid-handle-budget', 'handle budget must be a positive integer');
    }
    if (!Number.isInteger(reserved) || reserved < 0 || reserved >= limit) {
      throw new SortFailure(
        'plan',
        'invalid-handle-budget',
        `reserved handles (${reserved}) must be a non-negative integer below the total (${limit})`,
      );
    }
    this.limit = limit;
    this.reserved = reserved;
    this.capacity = limit - reserved;
    this.open = 0;
    this.peak = 0;
    this.peakLabels = [];
    /** @type {Map<string, number>} */
    this.byLabel = new Map();
  }

  acquire(label) {
    if (this.open >= this.capacity) {
      throw new SortFailure(
        'merge',
        'handle-budget-exceeded',
        `attempted to open ${this.open + 1} handles but the budget allows ${this.capacity}`,
        { capacity: this.capacity, open: this.open, label },
      );
    }
    this.open += 1;
    if (this.open > this.peak) {
      this.peak = this.open;
      // Snapshot the exact checkout multiset at the moment of the new peak —
      // that is what a reader has to reason about ("what was open at the cap").
      const held = [];
      for (const [labelName, count] of this.byLabel) {
        for (let i = 0; i < count; i++) held.push(labelName);
      }
      held.push(label);
      this.peakLabels = held;
    }
    this.byLabel.set(label, (this.byLabel.get(label) ?? 0) + 1);
    return this.open;
  }

  release(label) {
    this.open -= 1;
    if (this.open < 0) this.open = 0;
    const n = (this.byLabel.get(label) ?? 0) - 1;
    if (n <= 0) this.byLabel.delete(label);
    else this.byLabel.set(label, n);
  }

  get available() {
    return this.capacity - this.open;
  }
}
