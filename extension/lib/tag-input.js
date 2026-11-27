import { splitTagInput, tagKey, uniqueTagNames, compareTags } from './tags.js';

const MAX_SUGGESTIONS = 8;

// datalist の候補は action popup の外側に描かれて見えなかったり、テストで確かめられなかったりするため、候補を自前で並べる。
// 候補はフォーカスが外れても消さない。消すとダイアログの高さが変わって中央寄せがずれ、押しかけたボタンのクリックが外れる。
export class TagInput {
  constructor(root, { onChange = () => {} } = {}) {
    this.root = root;
    this.onChange = onChange;
    this.selected = [];
    this.tags = [];
    root.classList.add('tag-input');
    this.chips = document.createElement('span');
    this.chips.className = 'tag-chips';
    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.className = 'tag-text';
    this.input.placeholder = 'タグを追加（Enter かカンマで確定）';
    this.input.setAttribute('aria-label', 'タグを追加');
    this.input.autocomplete = 'off';
    this.suggest = document.createElement('div');
    this.suggest.className = 'tag-suggest';
    this.suggest.setAttribute('aria-label', 'タグの候補');
    const field = document.createElement('div');
    field.className = 'tag-field';
    field.append(this.chips, this.input);
    root.replaceChildren(field, this.suggest);

    field.addEventListener('click', (e) => {
      if (e.target === field) this.input.focus();
    });
    this.chips.addEventListener('click', (e) => {
      const button = e.target.closest('button[data-name]');
      if (button) this.remove(button.dataset.name);
    });
    // 候補を押した瞬間に入力欄のフォーカスが外れて候補が消え、押したことにならないのを防ぐ。
    this.suggest.addEventListener('mousedown', (e) => e.preventDefault());
    this.suggest.addEventListener('click', (e) => {
      const button = e.target.closest('button[data-name]');
      if (!button) return;
      this.input.value = '';
      this.add([button.dataset.name]);
      this.input.focus();
    });
    // 変換中の文字列には読点が入りうるので、確定してから区切る。
    const splitIfNeeded = () => {
      if (/[,，、]/u.test(this.input.value)) this.commitText();
      this.renderSuggestions();
    };
    this.input.addEventListener('input', (e) => {
      if (!e.isComposing) splitIfNeeded();
    });
    this.input.addEventListener('compositionend', splitIfNeeded);
    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && this.input.value.trim()) {
        // 確定しきっていない名前で Enter を押したときに、フォームごと送信してしまわないようにする。
        e.preventDefault();
        this.commitText();
      } else if (e.key === 'Backspace' && this.input.value === '' && this.selected.length > 0) {
        this.remove(this.selected[this.selected.length - 1]);
      }
    });
  }

  setAvailable(tags) {
    this.tags = [...tags].sort(compareTags);
    this.renderSuggestions();
  }

  // 保存の直前に入力欄に残っている文字も、付けるつもりのタグとして数える。
  get names() {
    return uniqueTagNames([...this.selected, ...splitTagInput(this.input.value)]);
  }

  set names(list) {
    this.selected = uniqueTagNames(list);
    this.input.value = '';
    this.renderChips();
    this.renderSuggestions();
  }

  commitText() {
    const names = splitTagInput(this.input.value);
    this.input.value = '';
    this.add(names);
  }

  add(names) {
    const next = uniqueTagNames([...this.selected, ...names]);
    if (next.length === this.selected.length) return;
    this.selected = next;
    this.renderChips();
    this.renderSuggestions();
    this.onChange(this.names);
  }

  remove(name) {
    this.selected = this.selected.filter((n) => n !== name);
    this.renderChips();
    this.renderSuggestions();
    this.onChange(this.names);
  }

  renderChips() {
    this.chips.replaceChildren(
      ...this.selected.map((name) => {
        const chip = document.createElement('span');
        chip.className = 'tag-chip';
        chip.textContent = name;
        const x = document.createElement('button');
        x.type = 'button';
        x.dataset.name = name;
        x.textContent = '×';
        x.title = `${name} を外す`;
        x.setAttribute('aria-label', `${name} を外す`);
        chip.append(x);
        return chip;
      }),
    );
  }

  renderSuggestions() {
    const chosen = new Set(this.selected.map(tagKey));
    const query = tagKey(this.input.value);
    const matches = this.tags.filter((t) => !chosen.has(t.key) && t.key.includes(query));
    // 前方一致を先に出すと、入力の続きとして選びやすい。
    matches.sort((a, b) => Number(!a.key.startsWith(query)) - Number(!b.key.startsWith(query)));
    this.suggest.replaceChildren(
      ...matches.slice(0, MAX_SUGGESTIONS).map((t) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tag-option';
        b.dataset.name = t.name;
        b.textContent = t.name;
        return b;
      }),
    );
  }
}
