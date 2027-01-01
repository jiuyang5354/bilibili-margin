import { liveCover, type LiveUp } from '../api/dyn';
import { readJson } from '../../shared/json';
import { h } from '../dom';
import type { FilterRuntime } from '../filter-runtime';

/** Only one muted player per feed. Keep the link clickable even when the player is loading. */
export function mountHomeLive(grid: HTMLElement, status: HTMLElement, rooms: LiveUp[], filter: FilterRuntime,
  enabled: () => boolean, signal: AbortSignal) {
  let timer = 0;
  let frame: HTMLIFrameElement | undefined;
  const stop = () => {
    clearTimeout(timer);
    frame?.remove();
    frame = undefined;
  };
  signal.addEventListener('abort', stop, { once: true });
  document.addEventListener('visibilitychange', stop, { signal });
  window.addEventListener('pagehide', stop, { signal });

  // The following list sometimes returns only the streamer's avatar. Fill missing
  // artwork in batches, without delaying cards or replacing an active preview.
  const targets = new Map<LiveUp, HTMLElement>();
  const requested = new Set<LiveUp>();
  const queue: { batch: LiveUp[]; retry: boolean }[] = [];
  const retries = new Set<number>();
  let loading = false;
  signal.addEventListener('abort', () => {
    for (const id of retries) clearTimeout(id);
  }, { once: true });

  async function fetchCovers(batch: LiveUp[]) {
    const query = new URLSearchParams();
    for (const room of batch) query.append('uids[]', String(room.mid));
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch('https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids?' + query, {
      credentials: 'omit', signal: AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return false;
    const body = await readJson(response);
    if (signal.aborted || body.code !== 0) return false;
    for (const room of batch) {
      const info = body.data?.[String(room.mid)];
      if (!info || ![info.room_id, info.short_id].some(id => room.url === 'https://live.bilibili.com/' + id)) continue;
      const url = liveCover(info);
      if (!url || url === room.face) continue;
      room.cover = url;
      targets.get(room)?.prepend(artwork(url));
    }
    return true;
  }

  // Repaints and retries share one worker. A successful lookup with no artwork is final.
  async function fillCovers(missing: LiveUp[], retry = false) {
    for (let offset = 0; offset < missing.length; offset += 40) {
      queue.push({ batch: missing.slice(offset, offset + 40), retry });
    }
    if (loading) return;
    loading = true;
    while (queue.length && !signal.aborted) {
      const job = queue.shift()!;
      const ok = await fetchCovers(job.batch).catch(() => false);
      if (ok || signal.aborted || job.retry) continue;
      const id = window.setTimeout(() => {
        retries.delete(id);
        void fillCovers(job.batch, true);
      }, 1000);
      retries.add(id);
    }
    loading = false;
  }

  function artwork(src: string) {
    const image = h('img', { src, alt: '', loading: 'lazy', decoding: 'async' });
    image.onerror = () => image.remove();
    return image;
  }

  function card(room: LiveUp): HTMLElement {
    const link = { href: room.url, target: '_blank' };
    const title = room.title || (room.name ? room.name + ' 的直播间' : '直播间');
    const cover = h('a', { ...link, class: 'cover', 'aria-label': title },
      room.cover && artwork(room.cover),
      h('span', { class: 'dur' }, '直播中'));
    if (!room.cover && room.mid) targets.set(room, cover);
    cover.addEventListener('pointerenter', e => {
      if (e.pointerType === 'touch' || !enabled()) return;
      stop();
      timer = window.setTimeout(() => {
        if (!enabled() || signal.aborted || !cover.isConnected || !cover.matches(':hover')) return;
        // followingLive constructs the room URL from a validated positive ID.
        const cid = room.url.split('/').pop();
        frame = h('iframe', {
          src: `https://www.bilibili.com/blackboard/live/live-activity-player.html?cid=${cid}&mute=1&danmaku=0&recommend=0&autoplay=1`,
          allow: 'autoplay', tabindex: '-1', 'aria-hidden': 'true', title: '静音直播预览',
        });
        cover.append(frame);
      }, 500);
    });
    cover.addEventListener('pointerleave', stop);
    cover.addEventListener('click', stop);
    return h('article', { class: 'card home-live' },
      h('div', { class: 'card-cover-wrap' }, cover),
      h('div', { class: 'body' }, h('a', { ...link, class: 'title', title }, title),
        h('div', { class: 'meta' }, h('span', { class: 'author' }, h('span', { class: 'author-name' }, room.name)))));
  }

  function paint() {
    stop();
    targets.clear();
    const visible = rooms.filter(r => filter.allows({ mid: r.mid, author: r.name, title: r.title }));
    grid.replaceChildren(...visible.map(card));
    const missing = [...targets.keys()].filter(room => !requested.has(room));
    missing.forEach(room => requested.add(room));
    if (missing.length) void fillCovers(missing);
    grid.style.minHeight = '';
    status.textContent = visible.length ? '' : rooms.length ? '直播间已被当前规则过滤' : '关注的 UP 主暂时没有开播';
  }
  paint();
  return { paint, stop };
}
