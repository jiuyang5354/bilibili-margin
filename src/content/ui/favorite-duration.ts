import { h } from '../dom';

/** Local to one open folder. Never scan the account or alter the server's playlist. */
export function favoriteDuration(list: HTMLElement, changed: () => void) {
  const field = (label: string) => h('input', {
    type: 'number', min: '0', step: 'any', placeholder: label,
    'aria-label': label + '时长（分钟）',
  }) as HTMLInputElement;
  const low = field('最短'), high = field('最长');
  const hint = h('output', { 'aria-live': 'polite' });
  const clear = h('button', { type: 'button', class: 'ghost small', onclick: () => {
    low.value = high.value = ''; update(); low.focus();
  } }, '清除');
  const fields = h('div', { class: 'fav-duration-fields', hidden: true },
    low, '至', high, '分钟', clear, hint);
  const toggle = h('button', { class: 'ghost small', type: 'button', 'aria-expanded': 'false', onclick: () => {
    fields.hidden = !fields.hidden;
    toggle.setAttribute('aria-expanded', String(!fields.hidden));
    if (!fields.hidden) low.focus();
  } }, '时长');
  const el = h('div', { class: 'fav-duration' }, toggle, fields);
  let min = 0, max = Infinity, active = false;
  const apply = (card: HTMLElement, seconds: number) => {
    card.toggleAttribute('data-duration-hidden', active && !(seconds > 0 && seconds >= min && seconds <= max));
  };
  const durations = new WeakMap<HTMLElement, number>();
  function update() {
    const a = low.valueAsNumber * 60 || 0;
    const b = high.value ? high.valueAsNumber * 60 : Infinity;
    if (!low.validity.valid || !high.validity.valid || a > b) {
      hint.textContent = a > b ? '最短不能大于最长' : '请输入非负时长';
      return;
    }
    min = a; max = b; active = !!(low.value || high.value);
    toggle.setAttribute('aria-pressed', String(active));
    toggle.textContent = active ? `${low.value || '0'}–${high.value || '∞'} 分钟` : '时长';
    hint.textContent = active ? '仅筛选已加载视频' : '';
    for (const card of list.children) {
      const duration = durations.get(card as HTMLElement);
      if (duration !== undefined) apply(card as HTMLElement, duration);
    }
    changed();
  }
  low.oninput = high.oninput = update;
  return {
    el, get active() { return active; },
    track(card: HTMLElement, seconds: number) {
      durations.set(card, seconds);
      apply(card, seconds);
    },
    lock(value: boolean) { low.disabled = high.disabled = (clear as HTMLButtonElement).disabled = value; },
  };
}
