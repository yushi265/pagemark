export function gridLayout({ width, minCardWidth = 240, gap = 16, bodyHeight = 114, thumbRatio = 9 / 16 }) {
  const usable = Math.max(minCardWidth, width);
  const columns = Math.max(1, Math.floor((usable + gap) / (minCardWidth + gap)));
  const cardWidth = Math.floor((usable - gap * (columns - 1)) / columns);
  const thumbHeight = Math.round(cardWidth * thumbRatio);
  const cardHeight = thumbHeight + bodyHeight;
  return { columns, cardWidth, cardHeight, thumbHeight, rowHeight: cardHeight + gap, gap };
}

export function visibleRange({ scrollTop, viewportHeight, rowHeight, columns, count, overscanRows = 2 }) {
  if (count === 0) return { start: 0, end: 0, firstVisible: 0, lastVisible: 0 };
  const totalRows = Math.ceil(count / columns);
  const firstRow = Math.min(totalRows - 1, Math.max(0, Math.floor(scrollTop / rowHeight)));
  const lastRow = Math.max(firstRow, Math.min(totalRows - 1, Math.floor((scrollTop + viewportHeight - 1) / rowHeight)));
  const start = Math.max(0, firstRow - overscanRows) * columns;
  const end = Math.min(count, (Math.min(totalRows - 1, lastRow + overscanRows) + 1) * columns);
  return {
    start,
    end,
    firstVisible: firstRow * columns,
    lastVisible: Math.min(count, (lastRow + 1) * columns),
  };
}

export class VirtualGrid {
  constructor(scroller, { padding = 16, createCard, updateCard, onRemove = () => {}, onVisible = () => {} }) {
    this.scroller = scroller;
    this.padding = padding;
    this.createCard = createCard;
    this.updateCard = updateCard;
    this.onRemove = onRemove;
    this.onVisible = onVisible;
    this.items = [];
    this.nodes = new Map();
    this.sizer = document.createElement('div');
    this.sizer.className = 'grid-sizer';
    scroller.append(this.sizer);
    this.layout = null;
    this.frame = 0;
    scroller.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => {
      this.layout = null;
      this.schedule();
    }).observe(scroller);
  }

  setItems(items, { resetScroll = false } = {}) {
    this.items = items;
    if (resetScroll) this.scroller.scrollTop = 0;
    this.renderNow();
  }

  refresh(id) {
    const node = this.nodes.get(id);
    const item = this.items.find((it) => it.id === id);
    if (node && item) this.updateCard(node, item, this.layout);
  }

  refreshAll() {
    for (const item of this.items) {
      const node = this.nodes.get(item.id);
      if (node) this.updateCard(node, item, this.layout);
    }
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderNow();
    });
  }

  renderNow() {
    const width = this.scroller.clientWidth - this.padding * 2;
    if (!this.layout || this.layout.width !== width) this.layout = { ...gridLayout({ width }), width };
    const L = this.layout;
    const rows = Math.ceil(this.items.length / L.columns);
    this.sizer.style.height = `${rows > 0 ? rows * L.rowHeight - L.gap + this.padding * 2 : 0}px`;
    const range = visibleRange({
      scrollTop: Math.max(0, this.scroller.scrollTop - this.padding),
      viewportHeight: this.scroller.clientHeight,
      rowHeight: L.rowHeight,
      columns: L.columns,
      count: this.items.length,
    });

    const keep = new Set();
    for (let i = range.start; i < range.end; i++) {
      const item = this.items[i];
      keep.add(item.id);
      let node = this.nodes.get(item.id);
      if (!node) {
        node = this.createCard(item);
        this.nodes.set(item.id, node);
        this.sizer.append(node);
        this.updateCard(node, item, L);
      }
      const row = Math.floor(i / L.columns);
      const col = i % L.columns;
      const x = this.padding + col * (L.cardWidth + L.gap);
      const y = this.padding + row * L.rowHeight;
      node.style.transform = `translate(${x}px, ${y}px)`;
      node.style.width = `${L.cardWidth}px`;
      node.style.height = `${L.cardHeight}px`;
      node.style.setProperty('--thumb-h', `${L.thumbHeight}px`);
    }
    for (const [id, node] of this.nodes) {
      if (!keep.has(id)) {
        node.remove();
        this.nodes.delete(id);
        this.onRemove(id);
      }
    }
    this.onVisible(this.items.slice(range.firstVisible, range.lastVisible), this.items.slice(range.start, range.end));
  }
}
