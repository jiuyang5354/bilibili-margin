/**
 * 刷视频（v1.1）：在首页内挂载的全屏竖滑推荐流——复用推荐流（网页推荐 / App 推荐），
 * 每条视频直接播放 MP4 直链；右侧互动栏（关注、点赞、投币、收藏、分享、更多），
 * 右侧滑出面板（评论 / TA 的作品 / 相关推荐），底部播放控制（暂停、进度、连播、清屏、倍速、静音、全屏）。
 * 交互：滚轮 / ↑↓ / PageUp PageDown / j k / 触摸滚动，Esc 逐层退出（清屏 → 面板 → 关闭）。
 */
import { csrf, nav } from '../api/http';
import { appRecommended } from '../api/appfeed';
import { RecommendationFeed, type Video } from '../api/feed';
import { invalidateFollowStatus } from '../api/follow-status';
import {
  cachedView, coinExp, createFolder, dynReplies, dynReply, dynReplyLike, dynSubReplies, follow, spaceVideos,
  swipeCoin, swipeDislike, swipeFavDeal, swipeFavFolders, swipeLike, swipePlayUrls, swipeRelation,
  type Reply, type SwipeFavFolder, type SwipeView,
} from '../api/swipe';
import { positiveId } from '../../shared/json';
import type { Settings } from '../../shared/settings';
import { fmtAgo, fmtCount, fmtDuration, h, icon, ICONS } from '../dom';
import { openBili } from '../navigation';
import { uiReducedMotion as reducedMotion } from '../motion';
import { toast } from './controls';
import { containModalFocus } from './modal-focus';
import css from './swipe.css?inline';

/* eslint-disable @typescript-eslint/no-explicit-any */

const PAD = (n: number) => String(n).padStart(2, '0');
const clock = (s: number): string => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const total = Math.floor(s), hh = Math.floor(total / 3600), mm = Math.floor((total % 3600) / 60), ss = total % 60;
  return hh ? `${hh}:${PAD(mm)}:${PAD(ss)}` : `${PAD(mm)}:${PAD(ss)}`;
};
const dayLabel = (ts: number, fallback?: string): string => {
  if (!ts) return fallback || '';
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return fallback || '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
};
const errText = (err: unknown, fallback: string): string => {
  const text = err instanceof Error ? err.message : String(err || '');
  return text && !/failed to fetch|networkerror|load failed/i.test(text) ? text : fallback;
};
/** B 站图片裁剪后缀：{size}w_{size}h_1c.webp（1c = 居中裁剪，写错数字会 404 导致头像不显示） */
const faceSrc = (url: string, size = 96): string => (url ? `${url.replace(/^http:\/\//i, 'https://')}@${size}w_${size}h_1c.webp` : '');
const videoUrl = (bvid: string): string => `https://www.bilibili.com/video/${bvid}`;
const copyText = async (text: string): Promise<boolean> => {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const area = h('textarea', { style: 'position:fixed;left:-9999px;top:0;opacity:0' });
      area.value = text; document.body.append(area); area.select();
      const ok = document.execCommand('copy'); area.remove(); return ok;
    } catch { return false; }
  }
};

const PAUSE_ICON = '<path d="M8 5v14M16 5v14"/>';
const VOLUME_ICON = '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 9a4 4 0 0 1 0 6"/>';
const MUTE_ICON = '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16 9l5 6M21 9l-5 6"/>';
const FULLSCREEN_ICON = '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>';
const SOUND_ICON = '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 9a4 4 0 0 1 0 6"/>';

type PanelTab = 'comments' | 'works' | 'related';
const TABS: [PanelTab, string][] = [['comments', '评论'], ['works', 'TA的作品'], ['related', '相关推荐']];
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

interface Slide {
  i: number;
  item: Video;
  el: HTMLElement;
  video: HTMLVideoElement;
  backdrop: HTMLElement;
  face: HTMLImageElement;
  followBtn: HTMLButtonElement;
  nameEl: HTMLButtonElement;
  dateEl: HTMLElement;
  titleEl: HTMLElement;
  descEl: HTMLElement;
  statsEl: HTMLElement;
  likeBtn: HTMLButtonElement; likeN: HTMLElement;
  coinBtn: HTMLButtonElement; coinN: HTMLElement;
  favBtn: HTMLButtonElement; favN: HTMLElement;
  commentBtn: HTMLButtonElement; commentN: HTMLElement;
  shareBtn: HTMLButtonElement; shareN: HTMLElement;
  moreBtn: HTMLButtonElement;
  menu: HTMLElement;
  big: HTMLButtonElement;
  status: HTMLElement;
  statusText: HTMLElement;
  retryBtn: HTMLButtonElement;
  view: SwipeView | null;
  viewLoaded: boolean;
  liked: boolean; coined: boolean; favored: boolean; followed: boolean;
  counts: { like: number; coin: number; fav: number; share: number; reply: number };
  urls: string[];
  urlIndex: number;
  token: number;
  busy: boolean;
  failed: boolean;
}

export interface SwipeApi {
  el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function mountSwipe(app: HTMLElement, settings: () => Settings): SwipeApi {
  const feed = new SwipeFeed(app, settings);
  app.append(feed.el);
  const dispose = () => feed.dispose();
  document.addEventListener('margin:page-dispose', dispose, { once: true });
  addEventListener('pagehide', (event) => { if (event.persisted) feed.close(); else dispose(); });
  return {
    el: feed.el,
    open: () => { void feed.open(); },
    close: () => feed.close(),
    isOpen: () => feed.isOpen(),
    dispose,
  };
}

class SwipeFeed {
  readonly el: HTMLElement;
  private main: HTMLElement;
  private stage: HTMLElement;
  private track: HTMLElement;
  private endEl: HTMLElement;
  private endText: HTMLElement;
  private endRetry: HTMLButtonElement;
  private panel: HTMLElement;
  private panelBody: HTMLElement;
  private panelTabBtns: HTMLButtonElement[] = [];
  private countEl: HTMLElement;
  private playBtn: HTMLButtonElement; private playIcons: HTMLElement[] = [];
  private timeEl: HTMLElement;
  private progressEl: HTMLElement; private progressFill: HTMLElement;
  private autoBtn: HTMLButtonElement;
  private cleanBtn: HTMLButtonElement;
  private speedBtn: HTMLButtonElement;
  private muteBtn: HTMLButtonElement; private muteIcons: HTMLElement[] = [];
  private soundHint: HTMLButtonElement;
  private cleanExit: HTMLButtonElement;

  private openFlag = false;
  private panelOpen = false;
  private panelTab: PanelTab = 'comments';
  private clean = false;
  private autoNext = true;
  private speed = 1;
  private muted = false;
  private soundHintOn = false;

  private items: Video[] = [];
  private slides: Slide[] = [];
  private seen = new Set<string>();
  private cur = -1;
  private loading = false;
  private done = false;
  private loadError = '';
  private gen = 0;
  private abort = new AbortController();
  private rec = new RecommendationFeed();
  private appIdx: number | string = 0;

  /** 轨道位置（浮点数，单位为「条」）：动画、滚轮跟手预览、拖拽都改它，再统一渲染成 translate3d */
  private pos = 0;
  private animFrame = 0;
  private wheelAccum = 0;
  private wheelTimer = 0;
  private wheelQuietUntil = 0;
  private suppressClickUntil = 0;
  private modal: HTMLElement | null = null;
  private modalReturn: HTMLElement | null = null;
  private panelSeq = 0;
  private replyTarget: { root: string; parent: string; name: string } | null = null;
  private replyChip: HTMLElement | null = null;
  private releaseFocus: (() => void) | null = null;
  private styleEl: HTMLStyleElement;
  private resizeObserver!: ResizeObserver;

  constructor(private app: HTMLElement, private settings: () => Settings) {
    this.styleEl = h('style', {}, css);
    this.track = h('div', { class: 'sw-track' });
    this.stage = h('div', { class: 'sw-stage', tabindex: -1 }, this.track);
    this.endText = h('span', { class: 'sw-end-text' }, '正在加载推荐…');
    this.endRetry = h('button', { class: 'sw-end-retry', type: 'button', hidden: true, onclick: () => this.retryLoad() }, '重试');
    this.endEl = h('div', { class: 'sw-end' }, h('div', { class: 'sw-end-inner' }, this.endText, this.endRetry));
    this.track.append(this.endEl);

    this.countEl = h('span', { class: 'sw-count' }, '0 / 0');
    const top = h('div', { class: 'sw-top' },
      h('div', { class: 'sw-brand' }, h('span', { class: 'sw-brand-dot', 'aria-hidden': 'true' }), '刷视频', this.countEl),
      h('div', { class: 'sw-top-acts' },
        this.soundHint = h('button', { class: 'sw-sound', type: 'button', hidden: true, title: '开启声音', onclick: () => { this.soundHintOn = false; this.setMuted(false); } }, icon(SOUND_ICON), '点击开启声音'),
        h('button', { class: 'sw-top-btn sw-close', type: 'button', title: '关闭刷视频（Esc）', 'aria-label': '关闭刷视频', onclick: () => this.close() }, icon(ICONS.close)),
      ),
    );

    // 底部控制条
    this.playBtn = h('button', { class: 'sw-ctl sw-play-btn', type: 'button', title: '播放 / 暂停（空格）', 'aria-label': '播放 / 暂停', onclick: () => { const s = this.slides[this.cur]; if (s) this.togglePlay(s); } }) as HTMLButtonElement;
    const playOn = h('span', {}, icon(ICONS.play)); const playOff = h('span', {}, icon(PAUSE_ICON));
    this.playBtn.append(playOn, playOff); this.playIcons = [playOn, playOff];
    this.timeEl = h('span', { class: 'sw-time' }, '00:00 / 00:00');
    this.progressFill = h('div', { class: 'sw-progress-fill' });
    this.progressEl = h('div', { class: 'sw-progress', role: 'slider', 'aria-label': '播放进度', tabindex: 0 }, this.progressFill);
    this.autoBtn = h('button', { class: 'sw-toggle sw-auto', type: 'button', title: '播完自动播放下一条', 'aria-pressed': 'true', onclick: () => { this.autoNext = !this.autoNext; this.syncControls(); } }, '连播') as HTMLButtonElement;
    this.cleanBtn = h('button', { class: 'sw-toggle sw-clean-btn', type: 'button', title: '隐藏界面（C）', 'aria-pressed': 'false', onclick: () => this.setClean(!this.clean) }, '清屏') as HTMLButtonElement;
    this.speedBtn = h('button', { class: 'sw-toggle sw-speed-btn', type: 'button', title: '切换倍速', onclick: () => this.cycleSpeed() }, '倍速 1x') as HTMLButtonElement;
    this.muteBtn = h('button', { class: 'sw-ctl sw-mute-btn', type: 'button', title: '静音 / 声音（M）', 'aria-label': '静音 / 声音', onclick: () => this.setMuted(!this.muted) }) as HTMLButtonElement;
    const volOn = h('span', {}, icon(VOLUME_ICON)); const volOff = h('span', {}, icon(MUTE_ICON));
    this.muteBtn.append(volOn, volOff); this.muteIcons = [volOn, volOff];
    const bottom = h('div', { class: 'sw-bottom' }, this.progressEl,
      h('div', { class: 'sw-bar' }, this.playBtn, this.timeEl, h('span', { class: 'sw-flex' }), this.autoBtn, this.cleanBtn, this.speedBtn, this.muteBtn,
        h('button', { class: 'sw-ctl sw-fs-btn', type: 'button', title: '全屏', 'aria-label': '全屏', onclick: () => void this.toggleFullscreen() }, icon(FULLSCREEN_ICON)),
      ),
    );

    this.cleanExit = h('button', { class: 'sw-clean-exit', type: 'button', hidden: true, onclick: () => this.setClean(false) }, '退出清屏');

    const arrows = h('div', { class: 'sw-side' },
      h('button', { class: 'sw-arrow up', type: 'button', title: '上一条（↑）', 'aria-label': '上一条', onclick: () => this.go(this.cur - 1) }, icon(ICONS.chevronDown)),
      h('button', { class: 'sw-arrow down', type: 'button', title: '下一条（↓）', 'aria-label': '下一条', onclick: () => this.go(this.cur + 1) }, icon(ICONS.chevronDown)),
    );

    this.main = h('div', { class: 'sw-main' }, this.stage, top, arrows, bottom, this.cleanExit);

    // 右侧面板
    const tabBar = h('div', { class: 'sw-panel-tabs', role: 'tablist' });
    for (const [id, label] of TABS) {
      const b = h('button', { class: 'sw-ptab', role: 'tab', type: 'button', 'aria-selected': 'false', onclick: () => this.setTab(id) }, label) as HTMLButtonElement;
      b.dataset.tab = id;
      this.panelTabBtns.push(b); tabBar.append(b);
    }
    this.panelBody = h('div', { class: 'sw-panel-body' });
    this.panel = h('aside', { class: 'sw-panel', role: 'dialog', 'aria-label': '视频详情', tabindex: -1 },
      h('header', { class: 'sw-panel-head' }, tabBar, h('button', { class: 'sw-panel-close', type: 'button', title: '关闭面板', 'aria-label': '关闭面板', onclick: () => this.closePanel() }, icon(ICONS.close))),
      this.panelBody,
    );

    this.el = h('div', { class: 'sw-overlay', hidden: true, tabindex: -1, 'data-open': 'false', 'data-panel': 'closed', 'data-clean': 'false', 'data-muted': 'false', 'data-animating': 'false' },
      this.styleEl, this.main, this.panel);
    this.el.inert = true;

    this.bind();
  }

  /* ------------------------------------------------------------------ 事件绑定 */

  private bind(): void {
    const el = this.el;
    el.addEventListener('click', (event) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.sw-more-btn, .sw-menu')) this.closeMenus();
    });
    el.addEventListener('keydown', (event) => this.onKey(event));

    // 滚轮：先跟手预览一小段（像原生滚动一样连贯），累计超过阈值就吸附到相邻一条；停止滚动则回弹
    this.stage.addEventListener('wheel', (event) => {
      if (!this.openFlag || event.ctrlKey || this.modal) return;
      const target = event.target as Element | null;
      if (target?.closest?.('.sw-menu')) return;
      event.preventDefault();
      if (this.cur < 0) return;
      const H = this.stage.clientHeight || 1;
      const dy = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaMode === 2 ? event.deltaY * H : event.deltaY;
      if (Math.abs(dy) < 1) return;
      const now = performance.now();
      if (this.animFrame || now < this.wheelQuietUntil) return;
      if (this.wheelAccum && Math.sign(this.wheelAccum) !== Math.sign(dy)) this.wheelAccum = 0;
      this.wheelAccum += dy;
      clearTimeout(this.wheelTimer);
      const threshold = Math.max(36, Math.min(100, H * 0.08));
      if (Math.abs(this.wheelAccum) >= threshold) {
        const dir = this.wheelAccum > 0 ? 1 : -1;
        this.wheelAccum = 0;
        if (this.cur + dir < 0) this.animateTo(this.cur);
        else this.go(this.cur + dir);
        return;
      }
      this.pos = this.cur + Math.max(-0.32, Math.min(0.32, this.wheelAccum / H));
      this.applyPos();
      this.wheelTimer = window.setTimeout(() => {
        this.wheelTimer = 0;
        if (this.animFrame || !this.wheelAccum || !this.openFlag) return;
        this.wheelAccum = 0;
        if (this.cur >= 0) this.animateTo(this.cur);
      }, 140);
    }, { passive: false });

    // 拖拽 / 触摸：指针拖动轨道，松手按位移与速度吸附上一条或下一条
    let drag: { id: number; y: number; base: number; moved: boolean; lastY: number; lastT: number; v: number } | null = null;
    this.stage.addEventListener('pointerdown', (event) => {
      if (!this.openFlag || this.modal || event.button !== 0 || this.cur < 0 || this.animFrame) return;
      const target = event.target as Element | null;
      if (target?.closest?.('button, a, input, textarea, select, .sw-menu, .sw-info, .sw-progress, .sw-panel')) return;
      drag = { id: event.pointerId, y: event.clientY, base: this.cur, moved: false, lastY: event.clientY, lastT: performance.now(), v: 0 };
    });
    this.stage.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id || !this.openFlag) return;
      const dy = event.clientY - drag.y;
      if (!drag.moved) {
        if (Math.abs(dy) < 8) return;
        drag.moved = true;
        drag.base = this.cur;
        this.wheelAccum = 0; clearTimeout(this.wheelTimer);
        this.stage.classList.add('dragging');
        try { this.stage.setPointerCapture(event.pointerId); } catch { /* 忽略 */ }
      }
      const H = this.stage.clientHeight || 1;
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastT);
      drag.v = (event.clientY - drag.lastY) / dt;
      drag.lastY = event.clientY; drag.lastT = now;
      this.pos = drag.base - dy / H;
      this.applyPos();
    });
    const finishSlideDrag = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const d = drag; drag = null;
      if (!d.moved) return;
      this.stage.classList.remove('dragging');
      this.suppressClickUntil = performance.now() + 90;
      try { this.stage.releasePointerCapture(event.pointerId); } catch { /* 已释放 */ }
      const H = this.stage.clientHeight || 1;
      const dy = event.clientY - d.y;
      const threshold = H * 0.16;
      let dir = 0;
      if (dy < -threshold || d.v < -0.45) dir = 1;
      else if (dy > threshold || d.v > 0.45) dir = -1;
      const next = this.cur + dir;
      if (dir && next >= 0) this.go(next);
      else this.animateTo(this.cur);
    };
    this.stage.addEventListener('pointerup', finishSlideDrag);
    this.stage.addEventListener('pointercancel', finishSlideDrag);

    // 拖拽进度条
    let dragging = false;
    const seek = (clientX: number) => {
      const s = this.slides[this.cur];
      const vid = s?.video;
      if (!vid || !Number.isFinite(vid.duration) || vid.duration <= 0) return;
      const rect = this.progressEl.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      vid.currentTime = ratio * vid.duration;
      this.syncTime();
    };
    this.progressEl.addEventListener('pointerdown', (event) => {
      dragging = true; this.progressEl.setPointerCapture(event.pointerId); seek(event.clientX);
    });
    this.progressEl.addEventListener('pointermove', (event) => { if (dragging) seek(event.clientX); });
    const endDrag = (event: PointerEvent) => { if (dragging) { dragging = false; try { this.progressEl.releasePointerCapture(event.pointerId); } catch { /* 已释放 */ } } };
    this.progressEl.addEventListener('pointerup', endDrag);
    this.progressEl.addEventListener('pointercancel', endDrag);
    this.progressEl.addEventListener('keydown', (event) => {
      const s = this.slides[this.cur]; const vid = s?.video;
      if (!vid || !Number.isFinite(vid.duration)) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault(); event.stopPropagation();
        vid.currentTime = Math.min(vid.duration, Math.max(0, vid.currentTime + (event.key === 'ArrowRight' ? 5 : -5)));
      }
    });

    // 窗口尺寸变化：位移用百分比，重绘一次即可
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.openFlag) return;
      this.applyPos();
    });
    this.resizeObserver.observe(this.stage);
  }

  /** 面板重渲染、移除当前条之后焦点可能掉回 body：在捕获阶段兜底，层内按键仍由 el 上的 onKey 处理 */
  private onDocKey = (event: KeyboardEvent): void => {
    if (!this.openFlag || event.composedPath().includes(this.el)) return;
    this.onKey(event);
  };

  private onKey(event: KeyboardEvent): void {
    if (!this.openFlag) return;
    const target = event.composedPath()[0] as HTMLElement | null;
    const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (typing) {
      if (event.key === 'Escape') { event.stopPropagation(); target.blur(); }
      return;
    }
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    // 弹窗打开时只响应 Esc（关闭弹窗），不翻页、不清屏
    if (this.modal) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.closeModal(); }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'j' || event.key === 'J') {
      event.preventDefault(); this.go(this.cur + 1);
    } else if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'k' || event.key === 'K') {
      event.preventDefault(); this.go(this.cur - 1);
    } else if (event.key === ' ') {
      event.preventDefault(); const s = this.slides[this.cur]; if (s) this.togglePlay(s);
    } else if (event.key === 'Escape') {
      if (document.fullscreenElement) return;
      event.preventDefault(); event.stopPropagation();
      if (this.clean) this.setClean(false);
      else if (this.panelOpen) this.closePanel();
      else this.close();
    } else if (event.key === 'm' || event.key === 'M') {
      this.setMuted(!this.muted);
    } else if (event.key === 'c' || event.key === 'C') {
      this.setClean(!this.clean);
    }
  }

  /* ------------------------------------------------------------------ 打开 / 关闭 */

  async open(): Promise<void> {
    if (this.openFlag) return;
    this.openFlag = true;
    this.el.hidden = false;
    this.el.inert = false;
    this.el.dataset.open = 'true';
    this.app.classList.add('swiped');
    this.releaseFocus = containModalFocus(this.el, this.el, () => this.close());
    document.addEventListener('keydown', this.onDocKey, true);
    this.el.focus({ preventScroll: true });
    this.syncControls();
    if (!this.items.length && !this.loading) await this.loadMore();
    if (!this.openFlag) return;
    if (!this.items.length) { this.updateEnd(); return; }
    const target = this.cur >= 0 && this.cur < this.items.length ? this.cur : 0;
    this.cancelAnim();
    clearTimeout(this.wheelTimer); this.wheelTimer = 0; this.wheelAccum = 0; this.wheelQuietUntil = 0;
    this.pos = target; this.applyPos();
    this.go(target, true);
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.gen++;
    clearTimeout(this.wheelTimer); this.wheelTimer = 0; this.wheelAccum = 0;
    this.cancelAnim();
    // 所有条目的视频都要停：不只是当前条（预取/正在激活的下一条、以及异步取完播放地址的请求也可能在关闭后才开始播）
    for (const s of this.slides) { try { s.video.pause(); } catch { /* 忽略 */ } }
    this.stage.classList.remove('dragging');
    this.closeModal();
    this.closeMenus();
    this.setPanel(false);
    this.setClean(false);
    this.el.dataset.open = 'false';
    this.el.hidden = true;
    this.el.inert = true;
    document.removeEventListener('keydown', this.onDocKey, true);
    this.app.classList.remove('swiped');
    this.releaseFocus?.(); this.releaseFocus = null;
  }

  isOpen(): boolean { return this.openFlag; }

  dispose(): void {
    this.close();
    this.abort.abort();
    this.cancelAnim();
    this.resizeObserver.disconnect();
    for (const s of this.slides) { try { s.video.pause(); s.video.removeAttribute('src'); s.video.load(); } catch { /* 忽略 */ } }
    this.el.remove();
  }

  /* ------------------------------------------------------------------ 推荐流 */

  private usesApp(): boolean { return !!this.settings().appFeed; }

  private async fetchBatch(): Promise<Video[]> {
    if (this.usesApp()) {
      const r = await appRecommended(this.appIdx);
      this.appIdx = r.next;
      return r.list;
    }
    return this.rec.load('scroll', 4, this.abort.signal);
  }

  private async loadMore(): Promise<boolean> {
    if (this.loading || this.done) return false;
    this.loading = true;
    this.loadError = '';
    this.updateEnd();
    const gen = this.gen;
    const before = this.items.length;
    let added = 0;
    try {
      for (let attempt = 0; attempt < 3 && added === 0; attempt++) {
        const batch = await this.fetchBatch();
        if (gen !== this.gen) return false;
        if (!batch.length) { this.done = true; break; }
        for (const v of batch) {
          if (!v.bvid || v.goto === 'ad' || v.ad || this.seen.has(v.bvid)) continue;
          this.seen.add(v.bvid);
          this.appendVideo(v);
          added++;
        }
      }
      if (gen !== this.gen) return false;
      this.loading = false;
      this.updateEnd();
      if (this.openFlag && added) {
        if (before === 0 && this.cur < 0) return true;
        if (before > 0) {
          // 用户已经滑到队尾的「加载」页（轨道停在 end 那一页）：新内容到了就直接滑到第一条新视频
          if (Math.round(this.pos) >= before) this.go(before);
        }
      }
      return added > 0;
    } catch (err) {
      if (gen !== this.gen) return false;
      this.loading = false;
      this.loadError = errText(err, '推荐加载失败，请稍后重试');
      this.updateEnd();
      if (before === 0) toast(this.el, this.loadError);
      return false;
    }
  }

  private retryLoad(): void {
    if (this.loading) return;
    this.loadError = '';
    void this.loadMore().then((ok) => { if (ok && this.openFlag && this.cur < 0) this.go(0, true); });
  }

  private updateEnd(): void {
    this.endRetry.hidden = !this.loadError;
    if (this.loading) this.endText.textContent = '正在加载推荐…';
    else if (this.loadError) this.endText.textContent = this.loadError;
    else if (this.done) this.endText.textContent = '没有更多推荐了';
    else this.endText.textContent = '继续上滑加载更多';
  }

  private appendVideo(v: Video): void {
    const slide = this.buildSlide(v);
    this.items.push(v);
    this.slides.push(slide);
    this.track.insertBefore(slide.el, this.endEl);
  }

  private reindex(): void {
    this.slides.forEach((s, idx) => { s.i = idx; s.el.dataset.i = String(idx); });
  }

  private ensureAhead(i: number): void {
    if (!this.done && !this.loading && i + 3 >= this.items.length) void this.loadMore();
  }

  /* ------------------------------------------------------------------ 翻页（轨道位移 + 缓动） */

  private applyPos(): void {
    this.track.style.transform = `translate3d(0, ${(-this.pos * 100).toFixed(4)}%, 0)`;
  }

  /** 缓动到某一位置（单位：条）；被新的目标打断时从当前位置接着走 */
  private animateTo(target: number, dur?: number): void {
    cancelAnimationFrame(this.animFrame);
    this.animFrame = 0;
    const start = this.pos;
    const delta = target - start;
    if (reducedMotion() || Math.abs(delta) < 0.0005) {
      this.pos = target;
      this.applyPos();
      this.onAnimEnd();
      return;
    }
    const t0 = performance.now();
    const d = Math.min(640, Math.max(300, dur ?? 420 + Math.abs(delta) * 90));
    this.el.dataset.animating = 'true';
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / d);
      const e = 1 - Math.pow(1 - t, 4);
      this.pos = start + delta * e;
      this.applyPos();
      if (t < 1) this.animFrame = requestAnimationFrame(step);
      else { this.pos = target; this.applyPos(); this.animFrame = 0; this.onAnimEnd(); }
    };
    this.animFrame = requestAnimationFrame(step);
  }

  private onAnimEnd(): void {
    this.animFrame = 0;
    this.el.dataset.animating = 'false';
    // 动画刚结束时忽略滚轮惯性余量，避免触摸板惯性一次滑过两条
    this.wheelQuietUntil = performance.now() + 160;
    this.wheelAccum = 0;
  }

  private cancelAnim(): void {
    if (this.animFrame) cancelAnimationFrame(this.animFrame);
    this.animFrame = 0;
    this.el.dataset.animating = 'false';
  }

  private go(i: number, force = false): void {
    if (i < 0) return;
    this.wheelAccum = 0;
    if (i >= this.items.length) {
      if (this.openFlag) this.animateTo(this.items.length);
      if (!this.loading && !this.done) void this.loadMore();
      return;
    }
    if (!force && i === this.cur) return;
    this.ensureAhead(i);
    this.activate(i);
    this.animateTo(i);
  }

  private activate(i: number): void {
    const slide = this.slides[i] as Slide | undefined;
    if (!slide) return;
    if (this.cur >= 0 && this.cur !== i) {
      const prev = this.slides[this.cur] as Slide | undefined;
      if (prev) {
        prev.video.pause();
        prev.el.classList.remove('active');
        prev.menu.hidden = true;
      }
    }
    this.cur = i;
    slide.el.classList.add('active');
    const item = slide.item;
    try { (this.usesApp() ? this.directRec : this.rec).expose?.(item); } catch { /* 忽略 */ }
    try { if (!this.usesApp()) this.rec.click?.(item); } catch { /* 忽略 */ }
    this.updateCounter();
    this.syncControls();
    this.loadMeta(slide);
    void this.playSlide(slide);
    void this.prefetch(i + 1);
    this.ensureAhead(i + 1);
    if (this.panelOpen && this.panelTab !== 'related') this.renderPanel();
  }
  /** App 推荐没有 RecommendationFeed 实例，这里占位让 expose/click 调用保持统一 */
  private get directRec(): { expose?: (v: Video) => void } { return {}; }

  private updateCounter(): void {
    this.countEl.textContent = this.cur >= 0 && this.items.length
      ? `${this.cur + 1} / ${this.items.length}${this.done ? '' : '+'}`
      : '0 / 0';
  }

  /* ------------------------------------------------------------------ 元数据 / 播放 */

  private loadMeta(slide: Slide): void {
    if (slide.viewLoaded) return;
    slide.viewLoaded = true;
    const bvid = slide.item.bvid;
    cachedView(bvid).then((view) => this.applyView(slide, view)).catch(() => { /* 详情失败不挡播放 */ });
    swipeRelation(bvid).then((rel) => {
      slide.liked = rel.liked; slide.coined = rel.coined; slide.favored = rel.favored; slide.followed = rel.followed;
      this.syncRail(slide);
    }).catch(() => { /* 未登录或接口失败：保持未激活状态 */ });
  }

  private applyView(slide: Slide, view: SwipeView): void {
    slide.view = view;
    if (view.title) slide.titleEl.textContent = view.title;
    if (view.author) slide.nameEl.textContent = `@${view.author}`;
    const date = dayLabel(view.pubdate, slide.item.publishText);
    if (date) slide.dateEl.textContent = date;
    if (view.desc) { slide.descEl.textContent = view.desc; slide.descEl.hidden = false; }
    const stats = [view.view ? `${fmtCount(view.view)} 播放` : '', view.danmaku ? `${fmtCount(view.danmaku)} 弹幕` : ''].filter(Boolean).join(' · ');
    if (stats) slide.statsEl.textContent = stats;
    if (slide.item.mid === 0 && view.mid) slide.item.mid = view.mid;
    if (!slide.item.aid && view.aid) slide.item.aid = view.aid;
    if (view.face) slide.face.src = faceSrc(view.face, 96);
    slide.counts.like = view.like;
    slide.counts.coin = view.coin;
    slide.counts.fav = view.favorite;
    slide.counts.share = view.share;
    slide.counts.reply = view.reply;
    this.syncRail(slide);
  }

  private syncRail(slide: Slide): void {
    slide.likeBtn.classList.toggle('on', slide.liked);
    slide.likeBtn.setAttribute('aria-pressed', String(slide.liked));
    slide.likeN.textContent = fmtCount(slide.counts.like + 0);
    slide.coinBtn.classList.toggle('on', slide.coined);
    slide.coinBtn.setAttribute('aria-pressed', String(slide.coined));
    slide.coinN.textContent = fmtCount(slide.counts.coin + 0);
    slide.favBtn.classList.toggle('on', slide.favored);
    slide.favBtn.setAttribute('aria-pressed', String(slide.favored));
    slide.favN.textContent = fmtCount(slide.counts.fav + 0);
    slide.commentN.textContent = slide.counts.reply > 0 ? fmtCount(slide.counts.reply) : '';
    slide.shareN.textContent = fmtCount(slide.counts.share + 0);
    slide.followBtn.classList.toggle('on', slide.followed);
    slide.followBtn.title = slide.followed ? '已关注' : '关注';
    slide.followBtn.setAttribute('aria-label', slide.followed ? '取消关注' : '关注');
    slide.followBtn.replaceChildren(icon(slide.followed ? ICONS.check : ICONS.plus));
  }

  private async playSlide(slide: Slide): Promise<void> {
    const token = ++slide.token;
    if (slide.failed) return;
    if (!slide.urls.length) {
      this.showStatus(slide, '正在加载视频…', false);
      try {
        let cid = slide.view?.cid || slide.item.cid || 0;
        if (!positiveId(cid)) {
          const view = await cachedView(slide.item.bvid);
          if (slide.token !== token) return;
          this.applyView(slide, view);
          cid = view.cid;
        }
        const urls = await swipePlayUrls(slide.item.bvid, cid);
        if (slide.token !== token || !this.openFlag) return;
        slide.urls = urls;
        slide.urlIndex = 0;
      } catch (err) {
        if (slide.token !== token || !this.openFlag) return;
        this.showStatus(slide, errText(err, '视频加载失败'), true);
        return;
      }
    }
    if (!this.openFlag || this.slides[this.cur] !== slide) return;
    const video = slide.video;
    if (!video.getAttribute('src')) {
      video.src = slide.urls[slide.urlIndex] || slide.urls[0];
      video.load();
    }
    video.playbackRate = this.speed;
    video.muted = this.muted;
    this.hideStatus(slide);
    try {
      await video.play();
      // 播放请求是异步的：期间可能已经关闭了刷视频或翻走了，这里兜底立刻暂停，避免关闭后声音还在播
      if (!this.openFlag || this.slides[this.cur] !== slide) video.pause();
    } catch (err) {
      if (slide.token !== token || !this.openFlag) return;
      const name = (err as { name?: string } | null)?.name;
      if (name === 'AbortError') return;
      if (name === 'NotAllowedError' && !this.muted) {
        // 浏览器拦截了有声自动播放：先静音播放，再提示用户点一下开声音
        this.muted = true;
        this.soundHintOn = true;
        video.muted = true;
        try {
          await video.play();
          if (!this.openFlag || this.slides[this.cur] !== slide) { video.pause(); return; }
          this.syncControls();
          return;
        } catch { /* 仍然失败就走大播放键 */ }
      }
      this.showBig(slide, true);
      this.syncControls();
    }
  }

  private async prefetch(i: number): Promise<void> {
    const slide = this.slides[i] as Slide | undefined;
    if (!slide || slide.urls.length || slide.failed) return;
    try {
      let cid = slide.view?.cid || slide.item.cid || 0;
      if (!positiveId(cid)) {
        const view = await cachedView(slide.item.bvid);
        this.applyView(slide, view);
        cid = view.cid;
      }
      if (slide.urls.length) return;
      slide.urls = await swipePlayUrls(slide.item.bvid, cid);
    } catch { /* 预取失败留给真正切到这一条时再试 */ }
  }

  private togglePlay(slide: Slide): void {
    const video = slide.video;
    if (slide.failed) { this.retrySlide(slide); return; }
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      void this.playSlide(slide);
    } else video.pause();
  }

  private retrySlide(slide: Slide): void {
    slide.failed = false;
    slide.urls = []; slide.urlIndex = 0;
    slide.token++;
    try { slide.video.removeAttribute('src'); slide.video.load(); } catch { /* 忽略 */ }
    void this.playSlide(slide);
  }

  private showStatus(slide: Slide, text: string, error: boolean): void {
    slide.statusText.textContent = text;
    slide.status.hidden = false;
    slide.retryBtn.hidden = !error;
    slide.status.classList.toggle('fail', error);
  }
  private hideStatus(slide: Slide): void {
    slide.status.hidden = true;
  }
  private showBig(slide: Slide, on: boolean): void {
    slide.big.hidden = !on;
  }

  private onVideoError(slide: Slide): void {
    if (!slide.urls.length || slide.failed) return;
    if (slide.urlIndex + 1 < slide.urls.length) {
      slide.urlIndex++;
      const video = slide.video;
      video.src = slide.urls[slide.urlIndex];
      video.load();
      void video.play().catch(() => { this.showBig(slide, true); });
      return;
    }
    // 线路可能过期（直链有 deadline）：清空缓存后重试一次
    slide.failed = true;
    this.showStatus(slide, '播放失败，点击重试', true);
    this.syncControls();
  }

  /* ------------------------------------------------------------------ 互动 */

  private aidOf(slide: Slide): string | number {
    return slide.view?.aid ?? slide.item.aid ?? 0;
  }
  private midOf(slide: Slide): string | number {
    return slide.view?.mid ?? slide.item.mid ?? 0;
  }

  private async toggleLike(slide: Slide): Promise<void> {
    const aid = this.aidOf(slide);
    if (!positiveId(aid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    if (slide.busy) return;
    slide.busy = true;
    try {
      await swipeLike(aid, !slide.liked);
      slide.liked = !slide.liked;
      slide.counts.like = Math.max(0, slide.counts.like + (slide.liked ? 1 : -1));
      this.syncRail(slide);
    } catch (err) { toast(this.el, errText(err, '点赞失败，请先登录')); }
    finally { slide.busy = false; }
  }

  /* -------- 弹窗（投币 / 添加到收藏夹，照 B 站原站视频页的两个弹窗） -------- */

  private openModal(node: HTMLElement): void {
    this.closeModal();
    const layer = h('div', { class: 'sw-modal-layer', onclick: (event) => { if (event.target === layer) this.closeModal(); } }, node);
    this.modal = layer;
    this.modalReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // 焦点限制在弹窗内循环
    layer.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      const items = [...node.querySelectorAll<HTMLElement>('button, input, [tabindex]')]
        .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden]') && getComputedStyle(el).visibility !== 'hidden');
      if (!items.length) { event.preventDefault(); node.focus({ preventScroll: true }); return; }
      const at = items.indexOf(event.composedPath()[0] as HTMLElement);
      const next = at < 0 ? (event.shiftKey ? items.length - 1 : 0) : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length;
      event.preventDefault(); items[next].focus({ preventScroll: true });
    });
    this.el.append(layer);
    node.focus({ preventScroll: true });
  }

  private closeModal(): void {
    if (!this.modal) return;
    this.modal.remove();
    this.modal = null;
    const back = this.modalReturn;
    this.modalReturn = null;
    if (this.openFlag && back && back.isConnected && !back.closest('[hidden]')) back.focus({ preventScroll: true });
    else if (this.openFlag) this.el.focus({ preventScroll: true });
  }

  /** 投币弹窗：给 UP 主投上 1 或 2 枚硬币（原创稿 2 枚）、同时点赞内容、经验值提示 */
  private openCoinModal(slide: Slide): void {
    const aid = this.aidOf(slide);
    if (!positiveId(aid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    if (slide.coined) { toast(this.el, '已经投过币了'); return; }
    if (slide.busy) return;
    const maxCoin = [1, 3].includes(slide.view?.copyright ?? 0) ? 2 : 1;
    let selected = maxCoin;
    let selectLike = !slide.liked;
    let exp = -1;
    let sending = false;

    const titleNum = h('b', {}, String(selected));
    const tips = h('p', { class: 'sw-coin-tips' });
    const opts: HTMLButtonElement[] = [];
    const optWrap = h('div', { class: 'sw-coin-opts' });
    const paint = () => {
      titleNum.textContent = String(selected);
      for (const b of opts) b.setAttribute('aria-pressed', String(Number(b.dataset.n) === selected));
      tips.textContent = exp < 0 ? '' : exp >= 50
        ? '今日投币+50经验成就 get ✓ 赞！'
        : `经验值+${10 * selected}（今日${Math.min(50, exp + 10 * selected)}/50）`;
    };
    for (let n = 1; n <= maxCoin; n++) {
      const b = h('button', { class: 'sw-coin-opt', type: 'button', onclick: () => { selected = n; paint(); } },
        h('span', { class: 'sw-coin-ico', 'aria-hidden': 'true' }, icon(ICONS.coin)), h('span', {}, `${n}硬币`)) as HTMLButtonElement;
      b.dataset.n = String(n);
      opts.push(b); optWrap.append(b);
    }
    const likeBox = h('input', { type: 'checkbox' }) as HTMLInputElement;
    likeBox.checked = selectLike;
    likeBox.addEventListener('change', () => { selectLike = likeBox.checked; });
    const okBtn = h('button', { class: 'sw-coin-ok', type: 'button' }, '确定') as HTMLButtonElement;
    const modal = h('div', { class: 'sw-modal sw-coin-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '投币', tabindex: -1 },
      h('button', { class: 'sw-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onclick: () => this.closeModal() }, icon(ICONS.close)),
      h('div', { class: 'sw-coin-title' }, '给UP主投上 ', titleNum, ' 枚硬币'),
      optWrap,
      slide.liked ? null : h('label', { class: 'sw-coin-like' }, likeBox, h('span', {}, '同时点赞内容')),
      okBtn, tips,
    );
    okBtn.addEventListener('click', async () => {
      if (sending) return;
      sending = true; okBtn.disabled = true; okBtn.textContent = '投币中…';
      try {
        const like = selectLike && !slide.liked;
        await swipeCoin(aid, selected, like);
        slide.coined = true;
        slide.counts.coin += selected;
        if (like) { slide.liked = true; slide.counts.like += 1; }
        this.syncRail(slide);
        this.closeModal();
        toast(this.el, '投币成功，感谢您的支持');
      } catch (err) {
        sending = false; okBtn.disabled = false; okBtn.textContent = '确定';
        toast(this.el, errText(err, '投币失败，请先登录'));
      }
    });
    this.openModal(modal);
    paint();
    void coinExp().then((v) => { exp = v; if (modal.isConnected) paint(); });
  }

  /** 收藏弹窗：勾选要加入 / 移出的收藏夹（可多选、可新建收藏夹），确定后一次提交 */
  private openFavModal(slide: Slide): void {
    const aid = this.aidOf(slide);
    if (!positiveId(aid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    if (slide.busy) return;
    let folders: SwipeFavFolder[] = [];
    let sending = false;

    const listEl = h('ul', { class: 'sw-fav-list' });
    const statusEl = h('div', { class: 'sw-fav-status' }, '正在读取收藏夹…');
    const addBtn = h('button', { class: 'sw-fav-add', type: 'button', disabled: true }, '新建收藏夹') as HTMLButtonElement;
    const input = h('input', { class: 'sw-fav-input', type: 'text', maxlength: 20, placeholder: '最多可输入20个字', 'aria-label': '收藏夹名称' }) as HTMLInputElement;
    const createBtn = h('button', { class: 'sw-fav-create', type: 'submit' }, '新建') as HTMLButtonElement;
    const createForm = h('form', { class: 'sw-fav-form', hidden: true }, input, createBtn);
    const okBtn = h('button', { class: 'sw-fav-ok', type: 'button', disabled: true }, '确定') as HTMLButtonElement;
    const countText = (f: SwipeFavFolder) => `${Math.max(0, f.count + (f.checked ? 1 : 0) - (f.favoured ? 1 : 0))}${f.isDefault ? '' : '/1000'}`;
    const canSubmit = () => folders.some((f) => f.checked !== f.favoured);
    const syncOk = () => { okBtn.disabled = sending || !canSubmit(); };
    const rowEl = (f: SwipeFavFolder) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.checked = f.checked;
      box.disabled = f.full && !f.favoured;
      const count = h('span', { class: 'sw-fav-count' }, countText(f));
      box.addEventListener('change', () => { f.checked = box.checked; count.textContent = countText(f); syncOk(); });
      return h('li', { class: 'sw-fav-row' },
        h('label', { class: 'sw-fav-label' }, box, h('i', { class: 'sw-fav-check', 'aria-hidden': 'true' }),
          h('span', { class: 'sw-fav-title', title: f.title }, f.title), f.isPrivate ? h('span', { class: 'sw-fav-private' }, '[私密]') : null),
        count);
    };
    const modal = h('div', { class: 'sw-modal sw-fav-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '添加到收藏夹', tabindex: -1 },
      h('div', { class: 'sw-fav-head' }, h('span', { class: 'sw-fav-heading' }, '添加到收藏夹'),
        h('button', { class: 'sw-modal-close', type: 'button', title: '关闭', 'aria-label': '关闭', onclick: () => this.closeModal() }, icon(ICONS.close))),
      h('div', { class: 'sw-fav-body' }, listEl, statusEl),
      h('div', { class: 'sw-fav-foot' }, addBtn, createForm),
      h('div', { class: 'sw-fav-actions' }, okBtn),
    );

    const cancelCreate = () => { createForm.hidden = true; addBtn.hidden = false; };
    addBtn.addEventListener('click', () => { addBtn.hidden = true; createForm.hidden = false; input.value = ''; input.focus(); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelCreate(); addBtn.focus(); }
    });
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) { toast(this.el, '请填写收藏夹名称'); input.focus(); return; }
      if (createBtn.disabled) return;
      createBtn.disabled = true; createBtn.textContent = '新建中…';
      try {
        const folder = await createFolder(title, false);
        const item: SwipeFavFolder = { id: folder.id, title: folder.title || title, count: 0, checked: true, favoured: false, isDefault: false, isPrivate: false, full: false };
        folders.push(item);
        statusEl.hidden = true;
        listEl.append(rowEl(item));
        cancelCreate(); syncOk();
      } catch (err) { toast(this.el, errText(err, '新建收藏夹失败')); }
      finally { createBtn.disabled = false; createBtn.textContent = '新建'; }
    });
    okBtn.addEventListener('click', async () => {
      if (sending || !canSubmit()) return;
      sending = true; syncOk(); okBtn.textContent = '提交中…';
      const addIds = folders.filter((f) => f.checked && !f.favoured).map((f) => f.id);
      const delIds = folders.filter((f) => !f.checked && f.favoured).map((f) => f.id);
      try {
        await swipeFavDeal(aid, addIds, delIds);
        const before = slide.favored;
        const after = folders.some((f) => f.checked);
        slide.favored = after;
        if (after && !before) slide.counts.fav += 1;
        else if (!after && before) slide.counts.fav = Math.max(0, slide.counts.fav - 1);
        this.syncRail(slide);
        this.closeModal();
        toast(this.el, after ? (before ? '收藏夹已更新' : '已收藏') : '已取消收藏');
      } catch (err) {
        sending = false; okBtn.textContent = '确定'; syncOk();
        toast(this.el, errText(err, '收藏失败，请先登录'));
      }
    });

    this.openModal(modal);
    void (async () => {
      try {
        const list = await swipeFavFolders(aid);
        if (!modal.isConnected) return;
        folders = list;
        statusEl.hidden = list.length > 0;
        if (!list.length) statusEl.textContent = '还没有收藏夹，可以先新建一个';
        listEl.replaceChildren(...list.map(rowEl));
        addBtn.disabled = false;
        syncOk();
      } catch (err) {
        if (!modal.isConnected) return;
        statusEl.textContent = errText(err, '收藏夹加载失败');
        statusEl.hidden = false;
      }
    })();
  }

  private async toggleFollow(slide: Slide): Promise<void> {
    const mid = this.midOf(slide);
    if (!positiveId(mid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    if (slide.busy) return;
    slide.busy = true;
    try {
      const ok = await follow(mid, !slide.followed, csrf()).catch(() => false);
      if (!ok) throw new Error('关注失败，请先登录');
      slide.followed = !slide.followed;
      invalidateFollowStatus(mid);
      this.syncRail(slide);
      toast(this.el, slide.followed ? '已关注' : '已取消关注');
    } catch (err) { toast(this.el, errText(err, '关注失败，请先登录')); }
    finally { slide.busy = false; }
  }

  private async shareLink(slide: Slide): Promise<void> {
    const ok = await copyText(videoUrl(slide.item.bvid));
    toast(this.el, ok ? '视频链接已复制' : '复制失败，请手动复制链接');
  }

  private closeMenus(): void {
    for (const s of this.slides) s.menu.hidden = true;
  }

  private async dislike(slide: Slide, reason: 1 | 4): Promise<void> {
    slide.menu.hidden = true;
    try {
      await swipeDislike(slide.item, this.usesApp(), reason);
      toast(this.el, reason === 4 ? '已减少推荐此 UP 主' : '已减少此类推荐');
      this.removeAt(slide.i);
    } catch (err) { toast(this.el, errText(err, '反馈失败，请稍后重试')); }
  }

  private removeAt(i: number): void {
    const slide = this.slides[i] as Slide | undefined;
    if (!slide) return;
    const wasCurrent = this.cur === i;
    slide.video.pause();
    slide.video.removeAttribute('src');
    try { slide.video.load(); } catch { /* 忽略 */ }
    this.cancelAnim();
    this.items.splice(i, 1);
    this.slides.splice(i, 1);
    slide.el.remove();
    this.reindex();
    if (!this.items.length) {
      this.cur = -1;
      this.pos = 0; this.applyPos();
      this.syncControls();
      this.updateCounter();
      void this.loadMore().then((ok) => { if (ok && this.openFlag) this.go(0, true); });
      return;
    }
    if (wasCurrent) {
      // 原本的下一条顶到同一个下标：轨道停在原位（不播动画），直接激活这一条
      this.cur = -1;
      const next = Math.min(i, this.items.length - 1);
      this.pos = next; this.applyPos();
      this.go(next, true);
    } else {
      if (i < this.cur) this.cur--;
      this.pos = Math.max(0, Math.round(this.pos) - (i < Math.round(this.pos) ? 1 : 0));
      this.applyPos();
    }
    if (this.panelOpen && this.panelTab !== 'related') this.renderPanel();
  }

  private jumpTo(v: Video): void {
    const index = this.items.findIndex((x) => x.bvid === v.bvid);
    if (index >= 0) { this.go(index); return; }
    const at = Math.max(0, Math.min(this.cur + 1, this.items.length));
    this.items.splice(at, 0, v);
    this.seen.add(v.bvid);
    const slide = this.buildSlide(v);
    this.slides.splice(at, 0, slide);
    const nextEl = (this.slides[at + 1] as Slide | undefined)?.el ?? this.endEl;
    this.track.insertBefore(slide.el, nextEl);
    this.reindex();
    this.updateCounter();
    this.go(at);
  }

  /* ------------------------------------------------------------------ 底部控制 */

  private setMuted(on: boolean): void {
    this.muted = on;
    if (!on) this.soundHintOn = false;
    const s = this.slides[this.cur] as Slide | undefined;
    if (s) s.video.muted = on;
    this.el.dataset.muted = String(on);
    this.syncControls();
  }

  private cycleSpeed(): void {
    const idx = SPEEDS.indexOf(this.speed);
    this.speed = SPEEDS[(idx + 1) % SPEEDS.length] ?? 1;
    for (const s of this.slides) s.video.playbackRate = this.speed;
    this.syncControls();
  }

  private setClean(on: boolean): void {
    this.clean = on;
    this.el.dataset.clean = String(on);
    this.cleanExit.hidden = !on;
    if (on) this.closeMenus();
    this.syncControls();
  }

  private async toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.el.requestFullscreen();
    } catch { toast(this.el, '当前环境不支持全屏'); }
  }

  private syncTime(): void {
    const s = this.slides[this.cur] as Slide | undefined;
    const video = s?.video;
    const dur = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (s?.view?.duration || s?.item.duration || 0);
    const now = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    this.timeEl.textContent = `${clock(now)} / ${clock(dur)}`;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (now / dur) * 100)) : 0;
    this.progressFill.style.width = `${pct}%`;
    this.progressEl.setAttribute('aria-valuemin', '0');
    this.progressEl.setAttribute('aria-valuemax', String(Math.round(dur)));
    this.progressEl.setAttribute('aria-valuenow', String(Math.round(now)));
  }

  private syncControls(): void {
    const s = this.slides[this.cur] as Slide | undefined;
    const video = s?.video;
    const paused = !video || video.paused || video.ended || !!s?.failed;
    this.playIcons[0].hidden = !paused;
    this.playIcons[1].hidden = paused;
    this.muteIcons[0].hidden = this.muted;
    this.muteIcons[1].hidden = !this.muted;
    this.autoBtn.setAttribute('aria-pressed', String(this.autoNext));
    this.cleanBtn.setAttribute('aria-pressed', String(this.clean));
    this.speedBtn.textContent = `倍速 ${this.speed}x`;
    this.soundHint.hidden = !(this.soundHintOn && this.muted);
    this.el.dataset.muted = String(this.muted);
    this.updateCounter();
    this.syncTime();
  }

  /* ------------------------------------------------------------------ 单条视频 DOM */

  private buildSlide(v: Video): Slide {
    const video = h('video', { class: 'sw-video', playsinline: true, 'webkit-playsinline': true, preload: 'none', poster: v.cover || undefined, tabindex: -1 });
    const backdrop = h('div', { class: 'sw-backdrop', 'aria-hidden': 'true' });
    if (v.cover) backdrop.style.backgroundImage = `url("${v.cover.replace(/"/g, '%22')}")`;

    const face = h('img', { class: 'sw-face', src: faceSrc(v.face, 96), alt: '', decoding: 'async' });
    const followBtn = h('button', { class: 'sw-follow', type: 'button', title: '关注', 'aria-label': '关注' }, icon(ICONS.plus)) as HTMLButtonElement;
    const nameEl = h('button', { class: 'sw-name', type: 'button', title: '查看 TA 的作品' }, `@${v.author || 'UP 主'}`) as HTMLButtonElement;
    const dateEl = h('span', { class: 'sw-date' }, dayLabel(v.pubdate, v.publishText));
    const titleEl = h('div', { class: 'sw-title' }, v.title || '');
    const descEl = h('div', { class: 'sw-desc', hidden: true });
    const statsEl = h('div', { class: 'sw-stats' }, v.views ? `${fmtCount(v.views)} 播放` : '');
    const info = h('div', { class: 'sw-info' },
      h('div', { class: 'sw-author' }, nameEl, dateEl.textContent ? h('span', { class: 'sw-dot' }, '·') : null, dateEl),
      titleEl, descEl, statsEl,
    );

    const railBtn = (cls: string, title: string, paths: string) => {
      const b = h('button', { class: `sw-act ${cls}`, type: 'button', title, 'aria-label': title }, icon(paths)) as HTMLButtonElement;
      return b;
    };
    const likeBtn = railBtn('sw-like-btn', '点赞', ICONS.like);
    const coinBtn = railBtn('sw-coin-btn', '投币', ICONS.coin);
    const favBtn = railBtn('sw-fav-btn', '收藏', ICONS.star);
    const shareBtn = railBtn('sw-share-btn', '分享', ICONS.forward);
    const commentBtn = railBtn('sw-comment-btn', '评论', ICONS.comment);
    const moreBtn = railBtn('sw-more-btn', '更多', ICONS.more);
    const likeN = h('span', { class: 'sw-act-n' });
    const coinN = h('span', { class: 'sw-act-n' });
    const favN = h('span', { class: 'sw-act-n' });
    const shareN = h('span', { class: 'sw-act-n' });
    const commentN = h('span', { class: 'sw-act-n' });
    const withN = (b: HTMLButtonElement, n: HTMLElement) => { b.append(n); return b; };

    const menuItem = (label: string, run: () => void) => h('button', { class: 'sw-menu-item', type: 'button', role: 'menuitem', onclick: (e: Event) => { e.stopPropagation(); run(); } }, label);
    const menu = h('div', { class: 'sw-menu', role: 'menu', hidden: true },
      menuItem('不感兴趣', () => void this.dislike(this.slides.find((x) => x.menu === menu) ?? this.slides[this.cur] as Slide, 1)),
      menuItem('不想看此 UP 主', () => void this.dislike(this.slides.find((x) => x.menu === menu) ?? this.slides[this.cur] as Slide, 4)),
      menuItem('在新标签页打开', () => openBili(videoUrl(v.bvid))),
      menuItem('复制视频链接', () => void this.shareLink(this.slides.find((x) => x.menu === menu) ?? this.slides[this.cur] as Slide)),
    );
    menu.addEventListener('click', (e) => e.stopPropagation());

    const rail = h('div', { class: 'sw-rail' },
      h('div', { class: 'sw-face-wrap' }, face, followBtn),
      withN(likeBtn, likeN), withN(coinBtn, coinN), withN(favBtn, favN), withN(commentBtn, commentN), withN(shareBtn, shareN), moreBtn, menu,
    );

    const big = h('button', { class: 'sw-big', type: 'button', title: '播放', 'aria-label': '播放', hidden: true }, icon(ICONS.play)) as HTMLButtonElement;
    const statusText = h('span', {});
    const retryBtn = h('button', { class: 'sw-retry', type: 'button', hidden: true }, '重试') as HTMLButtonElement;
    const status = h('div', { class: 'sw-status', hidden: true, role: 'status' }, h('span', { class: 'sw-spinner', 'aria-hidden': 'true' }), statusText, retryBtn);
    const el = h('article', { class: 'sw-slide', 'aria-label': v.title || '推荐视频' }, backdrop, video, h('div', { class: 'sw-shade', 'aria-hidden': 'true' }), info, rail, big, status);

    const slide: Slide = {
      i: this.items.length, item: v, el, video, backdrop, face, followBtn, nameEl, dateEl, titleEl, descEl, statsEl,
      likeBtn, likeN, coinBtn, coinN, favBtn, favN, commentBtn, commentN, shareBtn, shareN, moreBtn, menu, big, status, statusText, retryBtn,
      view: null, viewLoaded: false, liked: false, coined: false, favored: false, followed: false,
      counts: { like: 0, coin: 0, fav: 0, share: 0, reply: 0 },
      urls: [], urlIndex: 0, token: 0, busy: false, failed: false,
    };

    // —— 交互 ——
    el.addEventListener('click', (event) => {
      if (performance.now() < this.suppressClickUntil) return; // 拖拽松手后的那次 click 不算点击
      const target = event.target as Element | null;
      if (target?.closest?.('button, a, .sw-menu, .sw-info')) {
        if (target.closest('.sw-desc')) this.toggleDesc(slide);
        return;
      }
      this.togglePlay(slide);
    });
    likeBtn.addEventListener('click', () => void this.toggleLike(slide));
    coinBtn.addEventListener('click', () => this.openCoinModal(slide));
    favBtn.addEventListener('click', () => this.openFavModal(slide));
    followBtn.addEventListener('click', () => void this.toggleFollow(slide));
    shareBtn.addEventListener('click', () => void this.shareLink(slide));
    commentBtn.addEventListener('click', () => this.openPanel('comments', slide));
    nameEl.addEventListener('click', () => this.openPanel('works', slide));
    moreBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = menu.hidden;
      this.closeMenus();
      menu.hidden = !open;
    });
    big.addEventListener('click', () => { if (slide.failed) this.retrySlide(slide); else this.togglePlay(slide); });
    retryBtn.addEventListener('click', (event) => { event.stopPropagation(); this.retrySlide(slide); });

    video.addEventListener('playing', () => {
      slide.failed = false;
      this.hideStatus(slide);
      this.showBig(slide, false);
      if (this.slides[this.cur] === slide) this.syncControls();
    });
    video.addEventListener('pause', () => {
      if (this.slides[this.cur] === slide && !video.ended && !slide.failed) { this.showBig(slide, true); this.syncControls(); }
    });
    video.addEventListener('canplay', () => { if (!slide.failed) this.hideStatus(slide); });
    video.addEventListener('waiting', () => {
      if (this.slides[this.cur] === slide && video.readyState < 3 && !video.paused) this.showStatus(slide, '缓冲中…', false);
    });
    video.addEventListener('ended', () => {
      if (!this.openFlag || this.slides[this.cur] !== slide) return;
      this.showBig(slide, true);
      if (!this.autoNext) { this.syncControls(); return; }
      if (slide.i + 1 < this.items.length) this.go(slide.i + 1);
      else void this.loadMore().then((ok) => {
        if (ok && this.openFlag && this.slides[this.cur] === slide) this.go(slide.i + 1);
        else this.syncControls();
      });
    });
    video.addEventListener('error', () => this.onVideoError(slide));
    video.addEventListener('timeupdate', () => { if (this.slides[this.cur] === slide) this.syncTime(); });
    video.addEventListener('loadedmetadata', () => { if (this.slides[this.cur] === slide) this.syncTime(); });
    video.addEventListener('volumechange', () => { if (this.slides[this.cur] === slide) this.syncControls(); });

    this.syncRail(slide);
    return slide;
  }

  private toggleDesc(slide: Slide): void {
    slide.descEl.classList.toggle('open');
  }

  /* ------------------------------------------------------------------ 右侧面板 */

  private openPanel(tab: PanelTab, slide?: Slide): void {
    if (slide && this.slides[this.cur] !== slide) return;
    this.setPanel(true);
    this.setTab(tab);
  }

  private setPanel(on: boolean): void {
    this.panelOpen = on;
    if (!on) { this.panelSeq++; this.replyTarget = null; this.replyChip = null; }
    this.el.dataset.panel = on ? 'open' : 'closed';
  }

  private closePanel(): void { this.setPanel(false); }

  private setTab(tab: PanelTab): void {
    this.panelTab = tab;
    for (const b of this.panelTabBtns) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    this.renderPanel();
  }

  private renderPanel(): void {
    this.replyTarget = null;
    this.replyChip = null;
    const slide = this.slides[this.cur] as Slide | undefined;
    if (!slide) {
      this.panelSeq++;
      this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '还没有视频'));
      return;
    }
    if (this.panelTab === 'comments') void this.renderComments(slide);
    else if (this.panelTab === 'works') void this.renderWorks(slide);
    else void this.renderRelated();
  }

  private setReplyTarget(target: { root: string; parent: string; name: string } | null): void {
    this.replyTarget = target;
    const chip = this.replyChip;
    if (!chip) return;
    chip.hidden = !target;
    chip.replaceChildren();
    if (target) {
      chip.append(h('span', {}, `回复 @${target.name}`),
        h('button', { class: 'sw-reply-cancel', type: 'button', onclick: () => this.setReplyTarget(null) }, '取消'));
    }
  }

  private async renderComments(slide: Slide): Promise<void> {
    const seq = ++this.panelSeq;
    const oid = String(this.aidOf(slide) || '');
    if (!positiveId(oid)) {
      this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '正在读取视频信息…'));
      cachedView(slide.item.bvid).then((view) => {
        this.applyView(slide, view);
        if (seq === this.panelSeq && this.panelOpen && this.panelTab === 'comments' && this.slides[this.cur] === slide) void this.renderComments(slide);
      }).catch(() => {
        if (seq === this.panelSeq) this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '视频信息加载失败'));
      });
      return;
    }

    const logged = await nav().then((n) => n.isLogin).catch(() => false);
    if (seq !== this.panelSeq) return;

    const countEl = h('div', { class: 'sw-comments-count' }, slide.counts.reply ? `全部评论(${slide.counts.reply})` : '全部评论');
    const list = h('div', { class: 'sw-comments' });
    const moreBtn = h('button', { class: 'sw-more-btn', type: 'button', hidden: true }, '加载更多评论');
    const scroll = h('div', { class: 'sw-scroll' }, countEl, list, moreBtn);

    const input = h('input', { class: 'sw-composer-input', type: 'text', placeholder: logged ? '发一条友善的评论' : '请先登录后发表评论', maxlength: 1000, 'aria-label': '评论内容' });
    input.readOnly = !logged;
    input.addEventListener('click', () => { if (!logged) openBili('https://passport.bilibili.com/login'); });
    const send = h('button', { class: 'sw-composer-send', type: 'submit', disabled: !logged }, '发送') as HTMLButtonElement;
    const chip = h('div', { class: 'sw-reply-to', hidden: true });
    this.replyChip = chip;
    const form = h('form', { class: 'sw-composer' }, chip, h('div', { class: 'sw-composer-row' }, input, send));

    let pn = 0, loading = false;
    const loadPage = async () => {
      if (loading) return;
      loading = true;
      moreBtn.disabled = true;
      moreBtn.textContent = '加载中…';
      try {
        const res = await dynReplies(1, oid, 20, pn + 1);
        if (seq !== this.panelSeq) return;
        pn++;
        countEl.textContent = `全部评论(${res.count})`;
        // 评论接口的评论总数更准：同步回右侧互动栏的评论数
        if (pn === 1 && res.count >= 0) { slide.counts.reply = res.count; this.syncRail(slide); }
        if (!res.list.length && pn === 1) list.append(h('div', { class: 'sw-panel-empty' }, '还没有评论，来抢沙发吧'));
        for (const reply of res.list) list.append(this.replyEl(reply, oid, logged, seq));
        moreBtn.hidden = !res.more;
      } catch (err) {
        if (seq !== this.panelSeq) return;
        if (pn === 0) list.append(h('div', { class: 'sw-panel-empty' }, errText(err, '评论加载失败')));
        else toast(this.el, errText(err, '评论加载失败'));
      } finally {
        loading = false;
        moreBtn.disabled = false;
        moreBtn.textContent = '加载更多评论';
      }
    };
    moreBtn.addEventListener('click', () => void loadPage());
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!logged) { toast(this.el, '请先登录后发表评论'); return; }
      const text = input.value.trim();
      if (!text) { input.focus(); return; }
      if (send.disabled) return;
      send.disabled = true;
      send.textContent = '发送中…';
      try {
        const target = this.replyTarget ? { root: this.replyTarget.root, parent: this.replyTarget.parent } : undefined;
        const reply = await dynReply(1, oid, text, target);
        if (seq === this.panelSeq) {
          if (target) toast(this.el, '回复已发布');
          else if (reply) { list.prepend(this.replyEl(reply, oid, logged, seq)); list.querySelector('.sw-panel-empty')?.remove(); }
          input.value = '';
          this.setReplyTarget(null);
          slide.counts.reply += 1;
          countEl.textContent = `全部评论(${slide.counts.reply})`;
          this.syncRail(slide);
        }
      } catch (err) { toast(this.el, errText(err, '评论发送失败')); }
      finally { send.disabled = false; send.textContent = '发送'; }
    });

    this.panelBody.replaceChildren(scroll, form);
    void loadPage();
  }

  private replyEl(r: Reply, oid: string, logged: boolean, seq: number): HTMLElement {
    let liked = r.liked, like = r.like;
    const likeBtn = h('button', { class: 'sw-cmt-act sw-cmt-like', type: 'button', title: '点赞' });
    const paintLike = () => {
      likeBtn.classList.toggle('on', liked);
      likeBtn.setAttribute('aria-pressed', String(liked));
      likeBtn.replaceChildren(icon(ICONS.heart), h('span', {}, like > 0 ? fmtCount(like) : '赞'));
    };
    paintLike();
    likeBtn.addEventListener('click', async () => {
      if (!logged) { toast(this.el, '请先登录后点赞'); return; }
      if (likeBtn.disabled) return;
      likeBtn.disabled = true;
      const next = !liked;
      try {
        await dynReplyLike(1, oid, r.rpid, next);
        if (seq !== this.panelSeq) return;
        liked = next;
        like = Math.max(0, like + (next ? 1 : -1));
        paintLike();
      } catch (err) { toast(this.el, errText(err, '点赞失败，请先登录')); }
      finally { likeBtn.disabled = false; }
    });

    const textEl = h('div', { class: 'sw-cmt-text' });
    if (r.richText?.length) {
      for (const part of r.richText) {
        if (part.emoji) textEl.append(h('img', { class: 'sw-emoji', src: part.emoji, alt: part.text, loading: 'lazy' }));
        else textEl.append(part.text);
      }
    } else textEl.textContent = r.text;

    const replyBtn = h('button', { class: 'sw-cmt-act', type: 'button', onclick: () => {
      if (!logged) { toast(this.el, '请先登录后回复'); return; }
      this.setReplyTarget({ root: r.rpid, parent: r.rpid, name: r.name });
      this.panelBody.querySelector<HTMLInputElement>('.sw-composer-input')?.focus();
    } }, '回复');

    const main = h('div', { class: 'sw-cmt-main' },
      h('div', { class: 'sw-cmt-name' }, r.name),
      textEl,
      h('div', { class: 'sw-cmt-meta' }, [fmtAgo(r.ts), r.location].filter(Boolean).join(' · ')),
      h('div', { class: 'sw-cmt-acts' }, likeBtn, replyBtn),
    );

    if (r.rcount > 0) {
      const subs = h('div', { class: 'sw-cmt-subs', hidden: true });
      const more = h('button', { class: 'sw-cmt-expand', type: 'button' }, `展开${fmtCount(r.rcount)}条回复`);
      let collapsed = true, ended = false, pn = 0, busy = false;
      const label = () => (collapsed ? `展开${fmtCount(r.rcount)}条回复` : ended ? '收起回复' : '加载更多回复');
      more.addEventListener('click', async () => {
        if (busy) return;
        if (!collapsed && ended) { collapsed = true; subs.hidden = true; more.textContent = label(); return; }
        if (collapsed) { collapsed = false; subs.hidden = false; if (pn > 0 && ended) { more.textContent = label(); return; } }
        busy = true; more.disabled = true; more.textContent = '加载中…';
        try {
          const res = await dynSubReplies(1, oid, r.rpid, pn + 1);
          if (seq !== this.panelSeq) return;
          pn++;
          for (const sub of res.list) subs.append(this.replyEl(sub, oid, logged, seq));
          ended = !res.more;
          more.textContent = label();
        } catch {
          collapsed = true; subs.hidden = true;
          more.textContent = '加载失败，点击重试';
        } finally { busy = false; more.disabled = false; }
      });
      main.append(subs, more);
    }

    const face = r.face
      ? h('img', { class: 'sw-cmt-face', src: faceSrc(r.face, 64), alt: '', loading: 'lazy', decoding: 'async' })
      : h('span', { class: 'sw-cmt-face sw-cmt-face-blank', 'aria-hidden': 'true' }, (r.name || '?').trim().slice(0, 1));
    return h('div', { class: 'sw-cmt' }, face, main);
  }

  private videoRow(v: Video, current: boolean): HTMLButtonElement {
    const row = h('button', { class: `sw-vrow${current ? ' current' : ''}`, type: 'button' },
      h('span', { class: 'sw-vthumb' },
        v.cover ? h('img', { src: v.cover, alt: '', loading: 'lazy', decoding: 'async' }) : null,
        v.duration ? h('span', { class: 'sw-vdur' }, fmtDuration(v.duration)) : null,
      ),
      h('span', { class: 'sw-vmain' },
        h('span', { class: 'sw-vtitle' }, v.title || ''),
        h('span', { class: 'sw-vmeta' }, [v.author || '', v.views ? `${fmtCount(v.views)} 播放` : ''].filter(Boolean).join(' · ')),
      ),
    ) as HTMLButtonElement;
    row.addEventListener('click', () => {
      this.jumpTo(v);
      if (innerWidth < 760) this.closePanel();
      else if (this.panelOpen) this.renderPanel();
    });
    return row;
  }

  private async renderWorks(slide: Slide): Promise<void> {
    const seq = ++this.panelSeq;
    const mid = this.midOf(slide);
    if (!positiveId(mid)) {
      this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '正在读取 UP 主信息…'));
      cachedView(slide.item.bvid).then((view) => {
        this.applyView(slide, view);
        if (seq === this.panelSeq && this.panelOpen && this.panelTab === 'works' && this.slides[this.cur] === slide) void this.renderWorks(slide);
      }).catch(() => { if (seq === this.panelSeq) this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, 'UP 主信息加载失败')); });
      return;
    }
    this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '正在读取投稿…'));
    try {
      const res = await spaceVideos(mid, 1, 'pubdate');
      if (seq !== this.panelSeq) return;
      const list = h('div', { class: 'sw-list' });
      if (!res.list.length) list.append(h('div', { class: 'sw-panel-empty' }, 'TA 还没有公开投稿'));
      for (const v of res.list) list.append(this.videoRow(v, v.bvid === slide.item.bvid));
      this.panelBody.replaceChildren(h('div', { class: 'sw-scroll' }, h('div', { class: 'sw-comments-count' }, `TA 的作品(${res.total || res.list.length})`), list));
    } catch (err) {
      if (seq !== this.panelSeq) return;
      this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' },
        h('span', {}, errText(err, 'TA 的作品加载失败')),
        h('button', { class: 'sw-end-retry', type: 'button', onclick: () => void this.renderWorks(slide) }, '重试')));
    }
  }

  private async renderRelated(): Promise<void> {
    const seq = ++this.panelSeq;
    this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' }, '正在加载相关推荐…'));
    try {
      const batch = await this.fetchBatch();
      if (seq !== this.panelSeq) return;
      const list = h('div', { class: 'sw-list' });
      const local = new Set<string>();
      const current = this.slides[this.cur]?.item.bvid;
      for (const v of batch) {
        if (!v.bvid || v.ad || v.goto === 'ad' || local.has(v.bvid)) continue;
        local.add(v.bvid);
        list.append(this.videoRow(v, v.bvid === current));
      }
      if (!list.childElementCount) list.append(h('div', { class: 'sw-panel-empty' }, '暂时没有更多推荐了'));
      this.panelBody.replaceChildren(h('div', { class: 'sw-scroll' }, list));
    } catch (err) {
      if (seq !== this.panelSeq) return;
      this.panelBody.replaceChildren(h('div', { class: 'sw-panel-empty' },
        h('span', {}, errText(err, '相关推荐加载失败')),
        h('button', { class: 'sw-end-retry', type: 'button', onclick: () => void this.renderRelated() }, '重试')));
    }
  }
}
