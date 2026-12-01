// Fixed-row-height virtual list with element pooling: only the rows in view
// exist in the DOM, so 100k-channel playlists scroll smoothly.

export type RowRenderer<T> = (el: HTMLElement | undefined, item: T, index: number) => HTMLElement;

export class VirtualList<T> {
  readonly root: HTMLElement;
  private readonly inner: HTMLDivElement;
  private readonly rowH: number;
  private readonly render: RowRenderer<T>;
  private readonly rows = new Map<number, HTMLElement>();
  private readonly pool: HTMLElement[] = [];
  private items: T[] = [];
  private frame = 0;

  constructor(root: HTMLElement, rowH: number, render: RowRenderer<T>) {
    this.root = root;
    this.rowH = rowH;
    this.render = render;
    this.inner = document.createElement('div');
    this.inner.className = 'vlist-inner';
    root.append(this.inner);
    root.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.schedule()).observe(root);
  }

  get length(): number { return this.items.length; }

  setItems(items: T[], resetScroll = true): void {
    this.items = items;
    this.inner.style.height = `${items.length * this.rowH}px`;
    for (const [i, el] of this.rows) { this.rows.delete(i); el.remove(); this.pool.push(el); }
    if (resetScroll) this.root.scrollTop = 0;
    this.draw();
  }

  /** Re-render visible rows in place (selection / favorite / playing changed). */
  refresh(): void {
    for (const [i, el] of this.rows) this.render(el, this.items[i], i);
  }

  scrollIntoView(i: number, center = false): void {
    const top = this.root.scrollTop, h = this.root.clientHeight, y = i * this.rowH;
    if (center) this.root.scrollTop = y - h / 2 + this.rowH / 2;
    else if (y < top) this.root.scrollTop = y;
    else if (y + this.rowH > top + h) this.root.scrollTop = y + this.rowH - h;
    this.draw();
  }

  private schedule(): void {
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
  }

  private draw(): void {
    const top = this.root.scrollTop, h = this.root.clientHeight || 800;
    const start = Math.max(0, Math.floor(top / this.rowH) - 8);
    const end = Math.min(this.items.length, Math.ceil((top + h) / this.rowH) + 8);
    for (const [i, el] of this.rows) {
      if (i < start || i >= end) { this.rows.delete(i); el.remove(); this.pool.push(el); }
    }
    for (let i = start; i < end; i++) {
      if (this.rows.has(i)) continue;
      const el = this.render(this.pool.pop(), this.items[i], i);
      el.style.transform = `translateY(${i * this.rowH}px)`;
      el.dataset.index = String(i);
      this.rows.set(i, el);
      this.inner.append(el);
    }
  }
}
