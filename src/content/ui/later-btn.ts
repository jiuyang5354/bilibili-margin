/** One page-local queue for the cover, context menu and Watch Later lists. */
import type { BiliId } from '../../shared/json';
import { csrf } from '../api/http';
import { addWatchLater, removeWatchLater, watchLater } from '../api/search';
import { h, icon, ICONS } from '../dom';

const buttons = new Map<string, Set<WeakRef<HTMLButtonElement>>>();
const pending = new Set<string>();
let queue = new Set<string>();
let reading: ReturnType<typeof watchLater> | undefined;
let lastRead = 0, listening = false;

function render(bvid: string, message?: string, error = false) {
  const refs = buttons.get(bvid);
  if (!refs) return;
  const added = queue.has(bvid), busy = pending.has(bvid);
  for (const ref of refs) {
    const button = ref.deref();
    if (!button) { refs.delete(ref); continue; }
    const state = busy ? 'busy' : added ? 'ok' : '';
    if (!message && button.dataset.state === state) continue;
    button.dataset.state = state;
    if (busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    if (button.getAttribute('aria-pressed') !== String(added)) {
      button.setAttribute('aria-pressed', String(added));
      button.replaceChildren(icon(added ? ICONS.check : ICONS.later));
    }
    button.title = error && message ? message : added ? '取消稍后再看' : '加入稍后再看';
    button.setAttribute('aria-label', button.title);
    button.classList.toggle('err', error);
    delete button.dataset.feedback;
    if (message && button.isConnected) {
      button.dataset.feedback = message;
      setTimeout(() => {
        if (button.dataset.feedback !== message) return;
        delete button.dataset.feedback;
        button.classList.remove('err');
      }, 1800);
    }
  }
  if (!refs.size) buttons.delete(bvid);
}

export function readLater(fresh = false) {
  if (!fresh && reading) return reading;
  const request = watchLater().then(list => {
    if (reading === request) {
      queue = new Set(list?.map(item => item.bvid) ?? []);
      for (const id of buttons.keys()) render(id);
    }
    return list;
  }).finally(() => { if (reading === request) reading = undefined; });
  reading = request;
  return request;
}

function refresh() {
  if (document.hidden || !buttons.size) return;
  lastRead = Date.now();
  if (!csrf()) {
    reading = undefined;
    queue.clear();
    for (const id of buttons.keys()) render(id);
    return;
  }
  void readLater().catch(() => { /* A transient read error must not clear confirmed marks. */ });
}

export const inLater = (id: string) => queue.has(id);
export const laterBusy = (id: string) => pending.has(id);

export async function changeLater(bvid: string, aid: BiliId | undefined, remove: boolean) {
  if (pending.has(bvid)) return { ok: false, msg: '正在处理' };
  pending.add(bvid);
  render(bvid);
  let result = { ok: false, msg: remove ? '取消失败，点击重试' : '加入失败，点击重试' };
  try {
    if (remove) {
      if (!await removeWatchLater(aid || bvid)) return result;
    } else {
      const response = await addWatchLater(bvid);
      if (!response.ok) {
        result = response;
        return result;
      }
    }
    // Never confirm a write from a list request that started before the acknowledgement.
    result.msg = '队列未确认，请重试';
    const list = await readLater(true);
    if (list && list.some(item => item.bvid === bvid) !== remove) {
      result = { ok: true, msg: remove ? '已移出稍后再看' : '已加入稍后再看' };
    }
  } catch { /* Preserve the last confirmed state and allow an explicit retry. */ }
  finally {
    pending.delete(bvid);
    render(bvid, result.msg, !result.ok);
  }
  return result;
}

export function laterButton(bvid: string, aid?: BiliId): HTMLElement {
  const button = h('button', { class: 'card-later', type: 'button', 'aria-pressed': 'false' }, icon(ICONS.later)) as HTMLButtonElement;
  if (!buttons.has(bvid)) buttons.set(bvid, new Set());
  buttons.get(bvid)!.add(new WeakRef(button));
  render(bvid);
  if (!listening) {
    listening = true;
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
  }
  if (Date.now() - lastRead > 60000) refresh();
  button.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    void changeLater(bvid, aid, inLater(bvid));
  });
  return button;
}
