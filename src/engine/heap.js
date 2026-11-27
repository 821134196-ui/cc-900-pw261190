/**
 * Binary min-heap ordered by the stable comparator (key, then seq).
 * A seq tie is impossible inside one sort because every input record has a
 * unique arrival index, so equal keys are always emitted in arrival order.
 */
export class MergeHeap {
  /**
   * @param {(a:any,b:any)=>number} compare
   */
  constructor(compare) {
    this.compare = compare;
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  peek() {
    return this.items[0] ?? null;
  }

  push(item) {
    const items = this.items;
    items.push(item);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.compare(items[parent], items[i]) <= 0) break;
      const tmp = items[parent];
      items[parent] = items[i];
      items[i] = tmp;
      i = parent;
    }
  }

  pop() {
    const items = this.items;
    if (items.length === 0) return null;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0) return top;
    items[0] = last;
    let i = 0;
    const n = items.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let smallest = i;
      if (l < n && this.compare(items[l], items[smallest]) < 0) smallest = l;
      if (r < n && this.compare(items[r], items[smallest]) < 0) smallest = r;
      if (smallest === i) break;
      const tmp = items[i];
      items[i] = items[smallest];
      items[smallest] = tmp;
      i = smallest;
    }
    return top;
  }
}
