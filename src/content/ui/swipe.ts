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
  cachedView, coinExp, createFolder, dynReplies, dynReply, dynReplyLike, dynSubReplies, follow,
  qnShortLabel, sendSwipeDanmaku, spaceVideos, swipeCoin, swipeDanmaku, swipeDislike, swipeFavDeal,
  swipeFavFolders, swipeLike, swipePlayInfo, swipeRelation,
  type Reply, type SwipeDanmakuItem, type SwipeFavFolder, type SwipePlayInfo, type SwipeQualityOption, type SwipeView,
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
const EXIT_FULLSCREEN_ICON = '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>';
const SOUND_ICON = '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 9a4 4 0 0 1 0 6"/>';
const DM_STORAGE_KEY = 'margin:swipe-dm';
const QN_STORAGE_KEY = 'margin:swipe-qn';
/** 参考 BiliTerminal ShortVideoDanmakuPolicy：默认 6 行不重叠，防止短视频弹幕糊成一团 */
const DM_MAX_LANES = 6;
const DM_FIXED_LANES = 3;
const DM_SCROLL_DURATION = 7.5;
const DM_FIXED_DURATION = 3.8;
const DM_MIN_GAP = 22;

const readStoredBool = (key: string, fallback: boolean): boolean => {
  try { const v = localStorage.getItem(key); return v === null ? fallback : v !== '0'; } catch { return fallback; }
};
const writeStored = (key: string, val: string): void => {
  try { localStorage.setItem(key, val); } catch { /* 忽略隐私模式写入失败 */ }
};
const readStoredQn = (): number => {
  try { const n = Number(localStorage.getItem(QN_STORAGE_KEY)); return Number.isFinite(n) && n > 0 ? n : 80; } catch { return 80; }
};

interface ActiveDm {
  item: SwipeDanmakuItem;
  lane: number;
  width: number;
  x: number;
  speed: number;
  bornAt: number;
  expireAt: number;
}

/**
 * 轻量 Canvas 弹幕层（零 DOM 回流、单合成层）：
 * - 播放暂停、弹幕关闭、层隐藏或无在飞弹幕时自动停止 rAF，零空闲消耗；
 * - 滚动弹幕严格做泳道防追尾检测（最多 6 行），固定顶部/底部最多各 3 行。
 */
class SwipeDanmakuLayer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private list: SwipeDanmakuItem[] = [];
  private cursor = 0;
  private active: ActiveDm[] = [];
  private topUntil = new Array<number>(DM_FIXED_LANES).fill(-1);
  private botUntil = new Array<number>(DM_FIXED_LANES).fill(-1);
  private laneLast: (ActiveDm | null)[] = new Array<ActiveDm | null>(DM_MAX_LANES).fill(null);
  private raf = 0;
  private lastVideoTime = -1;
  private video: HTMLVideoElement | null = null;
  private enabled = true;
  private fontSize = 18;
  private font = '600 18px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  private laneHeight = 28;
  private visible = false;

  constructor() {
    this.canvas = h('canvas', { class: 'sw-dm-canvas', 'aria-hidden': 'true' }) as HTMLCanvasElement;
    this.ctx = this.canvas.getContext('2d');
  }

  resize(width: number, height: number): void {
    const w = Math.max(0, Math.round(width));
    const hPx = Math.max(0, Math.round(height));
    if (!w || !hPx || (w === this.width && hPx === this.height)) return;
    this.width = w;
    this.height = hPx;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(hPx * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${hPx}px`;
    this.fontSize = Math.round(Math.max(16, Math.min(22, hPx * 0.028)));
    this.font = `600 ${this.fontSize}px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`;
    this.laneHeight = Math.round(this.fontSize * 1.48);
    if (this.ctx) {
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.ctx.font = this.font;
      this.ctx.textBaseline = 'top';
      this.ctx.lineJoin = 'round';
    }
    this.paint();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.canvas.hidden = !on;
    if (!on) { this.stop(); this.clear(); }
    else this.sync();
  }

  setVisible(on: boolean): void {
    this.visible = on;
    if (!on) { this.stop(); this.clear(); }
    else this.sync();
  }

  bind(video: HTMLVideoElement | null, items: SwipeDanmakuItem[]): void {
    this.stop();
    this.video = video;
    this.list = items;
    this.resetAt(video?.currentTime || 0);
    this.sync();
  }

  setItems(items: SwipeDanmakuItem[]): void {
    this.list = items;
    this.resetAt(this.video?.currentTime || 0);
    this.sync();
  }

  inject(item: SwipeDanmakuItem): void {
    let lo = 0, hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid].time <= item.time) lo = mid + 1; else hi = mid;
    }
    this.list = [...this.list.slice(0, lo), item, ...this.list.slice(lo)];
    if (this.cursor >= lo) this.cursor++;
    if (this.enabled && this.visible) {
      this.spawn(item, this.video?.currentTime ?? item.time, true);
      this.paint();
      this.sync();
    }
  }

  resetAt(time: number): void {
    this.active = [];
    this.laneLast.fill(null);
    this.topUntil.fill(-1);
    this.botUntil.fill(-1);
    this.lastVideoTime = time;
    // 二分定位到 time - 0.15s 附近
    const target = Math.max(0, time - 0.15);
    let lo = 0, hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid].time < target) lo = mid + 1; else hi = mid;
    }
    this.cursor = lo;
    this.clearCanvas();
  }

  sync(): void {
    if (!this.enabled || !this.visible || !this.video || !this.list.length) {
      this.stop();
      if (!this.enabled || !this.visible) this.clear();
      return;
    }
    if (this.video.paused || this.video.ended) {
      this.stop();
      return;
    }
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  clear(): void {
    this.active = [];
    this.laneLast.fill(null);
    this.topUntil.fill(-1);
    this.botUntil.fill(-1);
    this.clearCanvas();
  }

  private clearCanvas(): void {
    if (this.ctx && this.width && this.height) this.ctx.clearRect(0, 0, this.width, this.height);
  }

  private spawn(item: SwipeDanmakuItem, now: number, force = false): void {
    const ctx = this.ctx;
    if (!ctx || !this.width || !this.height) return;
    ctx.font = this.font;
    const w = Math.ceil(ctx.measureText(item.text).width);
    if (item.mode === 1) {
      const speed = (this.width + w) / DM_SCROLL_DURATION;
      let lane = -1;
      for (let i = 0; i < DM_MAX_LANES; i++) {
        const prev = this.laneLast[i];
        if (!prev) { lane = i; break; }
        const prevRight = prev.x + prev.width;
        if (prevRight + DM_MIN_GAP > this.width) continue;
        // 防追尾：新弹幕不能在前一条离开左边界前追上它
        const prevLeftAt = prev.expireAt;
        const catchTime = prev.speed < speed ? (this.width - prevRight) / (speed - prev.speed) : Infinity;
        if (now + catchTime < prevLeftAt) continue;
        lane = i;
        break;
      }
      if (lane < 0) {
        if (!force) return;
        lane = 0;
      }
      const dm: ActiveDm = { item, lane, width: w, x: this.width, speed, bornAt: now, expireAt: now + DM_SCROLL_DURATION };
      this.active.push(dm);
      this.laneLast[lane] = dm;
    } else {
      const pool = item.mode === 5 ? this.topUntil : this.botUntil;
      let lane = -1;
      for (let i = 0; i < DM_FIXED_LANES; i++) {
        if (pool[i] <= now) { lane = i; break; }
      }
      if (lane < 0) {
        if (!force) return;
        lane = 0;
      }
      pool[lane] = now + DM_FIXED_DURATION;
      this.active.push({
        item,
        lane,
        width: w,
        x: Math.round((this.width - w) / 2),
        speed: 0,
        bornAt: now,
        expireAt: now + DM_FIXED_DURATION,
      });
    }
  }

  private tick = (): void => {
    this.raf = 0;
    if (!this.enabled || !this.visible || !this.video) return;
    const vid = this.video;
    if (vid.paused || vid.ended) return;
    const now = vid.currentTime;
    // 检测拖动进度条 / 循环回放：时间突变超过 1.2s 或倒退，清空后重新定位游标
    if (now < this.lastVideoTime - 0.3 || now > this.lastVideoTime + 1.5) {
      this.resetAt(now);
    }
    this.lastVideoTime = now;

    // 发射当前时间点前到达的弹幕（单帧最多处理 12 条防卡顿）
    let spawned = 0;
    while (this.cursor < this.list.length && this.list[this.cursor].time <= now && spawned < 12) {
      const item = this.list[this.cursor++];
      if (now - item.time <= 1.2) { this.spawn(item, now); spawned++; }
    }

    // 更新位置并回收过期弹幕
    let write = 0;
    for (let i = 0; i < this.active.length; i++) {
      const dm = this.active[i];
      if (now >= dm.expireAt) {
        if (dm.item.mode === 1 && this.laneLast[dm.lane] === dm) this.laneLast[dm.lane] = null;
        continue;
      }
      if (dm.item.mode === 1) {
        dm.x = this.width - (now - dm.bornAt) * dm.speed;
      }
      this.active[write++] = dm;
    }
    this.active.length = write;

    this.paint();
    if (this.active.length > 0 || this.cursor < this.list.length) {
      this.raf = requestAnimationFrame(this.tick);
    }
  };

  private paint(): void {
    const ctx = this.ctx;
    if (!ctx || !this.width || !this.height) return;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!this.active.length) return;
    ctx.font = this.font;
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.68)';
    const topBase = Math.round(Math.max(58, this.height * 0.08));
    const botBase = Math.round(this.height - Math.max(150, this.height * 0.24));
    for (let i = 0; i < this.active.length; i++) {
      const dm = this.active[i];
      const y = dm.item.mode === 4
        ? botBase - dm.lane * this.laneHeight
        : topBase + dm.lane * this.laneHeight;
      if (y < 0 || y > this.height - this.fontSize) continue;
      if (dm.item.self) {
        ctx.save();
        ctx.strokeStyle = '#fb7299';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(dm.x - 4, y - 2, dm.width + 8, this.fontSize + 6);
        ctx.restore();
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.68)';
        ctx.lineWidth = 3;
      }
      ctx.strokeText(dm.item.text, dm.x, y);
      ctx.fillStyle = dm.item.color || '#ffffff';
      ctx.fillText(dm.item.text, dm.x, y);
    }
  }
}
/** 刷视频右侧互动栏与投币弹窗专用实心图标（参考 B 站原站样式，纯填充无描边，避免影响其他页面的线性图标） */
const SWIPE_LIKE_ICON = '<g fill="currentColor" stroke="none">'
  + '<rect x="2.6" y="10.2" width="3.1" height="10.3" rx="1.4"/>'
  + '<path d="M7.35 10.65a1.5 1.5 0 0 1 .44-1.06l3.48-3.52 1.18-2.25a1.48 1.48 0 0 1 2.75.2c.24.64.23 1.35-.02 1.99L14.08 9h5.02c1.42 0 2.5 1.29 2.24 2.69l-1.22 6.45A2.75 2.75 0 0 1 17.42 20.5H9.2a1.85 1.85 0 0 1-1.85-1.85v-8Z"/>'
  + '</g>';
const SWIPE_COIN_ICON = '<g fill="currentColor" stroke="none">'
  + '<path fill-rule="evenodd" d="M12 2.1a9.9 9.9 0 1 0 0 19.8 9.9 9.9 0 1 0 0-19.8Z'
  + ' M8.3 6.3h7.4a.9.9 0 0 1 0 1.8h-7.4a.9.9 0 0 1 0-1.8Z'
  + ' M6.95 16.5a.9.9 0 0 0 1.8 0v-2.2a3.25 3.25 0 0 1 2.35-3.12v5.72a.9.9 0 0 0 1.8 0v-5.72a3.25 3.25 0 0 1 2.35 3.12v2.2a.9.9 0 0 0 1.8 0v-2.2a5.05 5.05 0 0 0-10.1 0v2.2Z"/>'
  + '</g>';
const SWIPE_FAV_ICON = '<g fill="currentColor" stroke="none">'
  + '<path d="M11.24 3.50 Q12.00 2.10 12.76 3.50 L14.48 6.65 Q15.17 7.93 16.61 8.20 L20.13 8.86 Q21.70 9.15 20.61 10.30 L18.14 12.91 Q17.14 13.97 17.32 15.42 L17.79 18.97 Q18.00 20.55 16.56 19.87 L13.32 18.33 Q12.00 17.70 10.68 18.33 L7.44 19.87 Q6.00 20.55 6.21 18.97 L6.68 15.42 Q6.86 13.97 5.86 12.91 L3.39 10.30 Q2.30 9.15 3.87 8.86 L7.39 8.20 Q8.83 7.93 9.52 6.65 Z"/>'
  + '</g>';

type PanelTab = 'comments' | 'works' | 'related';
const TABS: [PanelTab, string][] = [['comments', '评论'], ['works', 'TA的作品'], ['related', '相关推荐']];
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

interface Slide {
  i: number;
  item: Video;
  el: HTMLElement;
  video: HTMLVideoElement;
  audio: HTMLAudioElement;
  mode: 'durl' | 'dash';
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
  audioUrls: string[];
  audioUrlIndex: number;
  dashFallbackTried: boolean;
  bufHold: 'none' | 'video' | 'audio';
  wantPlay: boolean;
  loadingQualities: boolean;
  quality: number;
  qualities: SwipeQualityOption[];
  dmItems: SwipeDanmakuItem[];
  dmLoaded: boolean;
  dmLoading: boolean;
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
  private dmBtn: HTMLButtonElement;
  private dmSendToggle: HTMLButtonElement;
  private dmCompose: HTMLElement;
  private dmInput: HTMLInputElement;
  private dmSendBtn: HTMLButtonElement;
  private dmLayer: SwipeDanmakuLayer;
  private qnBtn: HTMLButtonElement;
  private qnMenu: HTMLElement;
  private qnWrap: HTMLElement;
  private speedBtn: HTMLButtonElement;
  private muteBtn: HTMLButtonElement; private muteIcons: HTMLElement[] = [];
  private fsBtn: HTMLButtonElement; private fsIcons: HTMLElement[] = [];
  private soundHint: HTMLButtonElement;
  private cleanExit: HTMLButtonElement;

  private openFlag = false;
  private panelOpen = false;
  private panelTab: PanelTab = 'comments';
  private clean = false;
  private autoNext = true;
  private dmEnabled = readStoredBool(DM_STORAGE_KEY, true);
  private preferredQn = readStoredQn();
  private speed = 1;
  private muted = false;
  private soundHintOn = false;
  private isFullscreen = false;
  private stageH = 900;
  private authInfo: { isLogin: boolean; vip: boolean } = { isLogin: false, vip: false };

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
  private wheelLocked = false;
  private wheelUnlockTimer = 0;
  private wheelLastDir = 0;
  private wheelLastAbsDy = 0;
  private wheelLastAt = 0;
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
    this.dmBtn = h('button', { class: 'sw-toggle sw-dm-btn', type: 'button', title: '开关弹幕（D）', 'aria-pressed': String(this.dmEnabled), onclick: () => this.setDmEnabled(!this.dmEnabled) }, '弹幕') as HTMLButtonElement;
    this.dmSendToggle = h('button', { class: 'sw-toggle sw-dm-write-btn', type: 'button', title: '发送弹幕', 'aria-pressed': 'false', onclick: () => this.toggleDmComposer() }, '发弹幕') as HTMLButtonElement;
    this.dmInput = h('input', { class: 'sw-dm-input', type: 'text', maxlength: 100, placeholder: '发一条友善的弹幕…（Enter 发送）', 'aria-label': '发送弹幕' }) as HTMLInputElement;
    this.dmSendBtn = h('button', { class: 'sw-dm-send', type: 'submit' }, '发送') as HTMLButtonElement;
    this.dmCompose = h('form', { class: 'sw-dm-compose', hidden: true, onsubmit: (e: Event) => { e.preventDefault(); void this.submitDanmaku(); } }, this.dmInput, this.dmSendBtn);
    this.dmLayer = new SwipeDanmakuLayer();
    this.dmLayer.setEnabled(this.dmEnabled);
    this.qnBtn = h('button', { class: 'sw-toggle sw-qn-btn', type: 'button', title: '切换清晰度', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: (e: Event) => { e.stopPropagation(); this.toggleQnMenu(); } }, qnShortLabel(this.preferredQn)) as HTMLButtonElement;
    this.qnMenu = h('div', { class: 'sw-qn-menu', role: 'menu', hidden: true });
    this.qnMenu.addEventListener('click', (e) => e.stopPropagation());
    this.qnWrap = h('div', { class: 'sw-qn-wrap' }, this.qnBtn, this.qnMenu);
    this.speedBtn = h('button', { class: 'sw-toggle sw-speed-btn', type: 'button', title: '切换倍速', onclick: () => this.cycleSpeed() }, '倍速 1x') as HTMLButtonElement;
    this.muteBtn = h('button', { class: 'sw-ctl sw-mute-btn', type: 'button', title: '静音 / 声音（M）', 'aria-label': '静音 / 声音', onclick: () => this.setMuted(!this.muted) }) as HTMLButtonElement;
    const volOn = h('span', {}, icon(VOLUME_ICON)); const volOff = h('span', {}, icon(MUTE_ICON));
    this.muteBtn.append(volOn, volOff); this.muteIcons = [volOn, volOff];
    this.fsBtn = h('button', { class: 'sw-ctl sw-fs-btn', type: 'button', title: '全屏', 'aria-label': '全屏', 'aria-pressed': 'false', onclick: () => void this.toggleFullscreen() }) as HTMLButtonElement;
    const fsEnter = h('span', {}, icon(FULLSCREEN_ICON)); const fsExit = h('span', {}, icon(EXIT_FULLSCREEN_ICON)); fsExit.hidden = true;
    this.fsBtn.append(fsEnter, fsExit); this.fsIcons = [fsEnter, fsExit];
    const bottom = h('div', { class: 'sw-bottom' }, this.dmCompose, this.progressEl,
      h('div', { class: 'sw-bar' }, this.playBtn, this.timeEl, h('span', { class: 'sw-flex' }), this.dmBtn, this.dmSendToggle, this.autoBtn, this.cleanBtn, this.qnWrap, this.speedBtn, this.muteBtn, this.fsBtn),
    );

    this.cleanExit = h('button', { class: 'sw-clean-exit', type: 'button', hidden: true, onclick: () => this.setClean(false) }, '退出清屏');

    const arrows = h('div', { class: 'sw-side' },
      h('button', { class: 'sw-arrow up', type: 'button', title: '上一条（↑）', 'aria-label': '上一条', onclick: () => this.go(this.cur - 1) }, icon(ICONS.chevronDown)),
      h('button', { class: 'sw-arrow down', type: 'button', title: '下一条（↓）', 'aria-label': '下一条', onclick: () => this.go(this.cur + 1) }, icon(ICONS.chevronDown)),
    );

    this.main = h('div', { class: 'sw-main' }, this.stage, this.dmLayer.canvas, top, arrows, bottom, this.cleanExit);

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

    this.el = h('div', { class: 'sw-overlay', hidden: true, tabindex: -1, 'data-open': 'false', 'data-panel': 'closed', 'data-clean': 'false', 'data-muted': 'false', 'data-animating': 'false', 'data-fullscreen': 'false' },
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
      if (!target?.closest?.('.sw-qn-wrap')) this.closeQnMenu();
    });
    el.addEventListener('keydown', (event) => this.onKey(event));
    document.addEventListener('fullscreenchange', this.onFullscreenChange);

    // 滚轮 / 触摸板：一次手势严格只切换一条（解决微滚或触控板惯性一次连跳多条）
    this.stage.addEventListener('wheel', (event) => {
      if (!this.openFlag || event.ctrlKey || this.modal) return;
      const target = event.target as Element | null;
      if (target?.closest?.('.sw-menu, .sw-qn-menu')) return;
      event.preventDefault();
      if (this.cur < 0) return;
      const H = this.stageH || this.stage.clientHeight || 1;
      const dy = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaMode === 2 ? event.deltaY * H : event.deltaY;
      const absDy = Math.abs(dy);
      if (absDy < 1) return;
      const dir = Math.sign(dy);
      const now = performance.now();
      const gap = now - this.wheelLastAt;
      const prevAbs = this.wheelLastAbsDy;
      this.wheelLastAt = now;
      this.wheelLastAbsDy = absDy;

      // 只要还在持续收到滚动事件（含惯性尾巴），就不断延后解锁定时器，保证单次甩动不会连跳多条
      clearTimeout(this.wheelUnlockTimer);
      this.wheelUnlockTimer = window.setTimeout(() => {
        this.wheelUnlockTimer = 0;
        this.wheelLocked = false;
        this.wheelLastAbsDy = 0;
      }, 260);

      if (this.wheelLocked) {
        const reversed = dir !== this.wheelLastDir && absDy >= 12;
        const freshFlick = !this.animFrame && now >= this.wheelQuietUntil && gap > 80 && absDy > Math.max(40, prevAbs * 2.5);
        if (!reversed && !freshFlick) return;
        this.wheelLocked = false;
      }
      if (this.animFrame || now < this.wheelQuietUntil) return;
      if (this.wheelAccum && Math.sign(this.wheelAccum) !== dir) this.wheelAccum = 0;
      this.wheelAccum += dy;
      clearTimeout(this.wheelTimer);
      const threshold = Math.max(75, Math.min(98, H * 0.1));
      if (Math.abs(this.wheelAccum) >= threshold) {
        this.wheelAccum = 0;
        this.wheelLocked = true;
        this.wheelLastDir = dir;
        if (this.cur + dir < 0) this.animateTo(this.cur);
        else this.go(this.cur + dir);
        return;
      }
      this.pos = this.cur + Math.max(-0.28, Math.min(0.28, this.wheelAccum / H));
      this.applyPos();
      this.wheelTimer = window.setTimeout(() => {
        this.wheelTimer = 0;
        if (this.animFrame || !this.wheelAccum || !this.openFlag) return;
        this.wheelAccum = 0;
        if (this.cur >= 0) this.animateTo(this.cur);
      }, 150);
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
      const H = this.stageH || this.stage.clientHeight || 1;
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
      const H = this.stageH || this.stage.clientHeight || 1;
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
      if (!s || !vid || !Number.isFinite(vid.duration) || vid.duration <= 0) return;
      const rect = this.progressEl.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      this.seekSlide(s, ratio * vid.duration);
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
      if (!s || !vid || !Number.isFinite(vid.duration)) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault(); event.stopPropagation();
        this.seekSlide(s, Math.min(vid.duration, Math.max(0, vid.currentTime + (event.key === 'ArrowRight' ? 5 : -5))));
      }
    });

    // 窗口尺寸变化：缓存高度避免热路径同步布局读取，同步弹幕画布尺寸
    this.resizeObserver = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box && box.height > 0) {
        this.stageH = box.height;
        this.dmLayer.resize(box.width, box.height);
      }
      if (!this.openFlag) return;
      this.applyPos();
    });
    this.resizeObserver.observe(this.stage);
  }

  private isElFullscreen(): boolean {
    const root = this.el.getRootNode() as Document | ShadowRoot;
    const rootFs = 'fullscreenElement' in root ? root.fullscreenElement : null;
    if (rootFs === this.el) return true;
    const docFs = document.fullscreenElement;
    if (!docFs) return false;
    return docFs === this.el || (root instanceof ShadowRoot && docFs === root.host);
  }

  private onFullscreenChange = (): void => {
    this.isFullscreen = this.isElFullscreen();
    this.el.dataset.fullscreen = String(this.isFullscreen);
    this.syncControls();
  };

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
      if (!this.dmCompose.hidden) this.toggleDmComposer(false);
      else if (!this.qnMenu.hidden) this.closeQnMenu();
      else if (this.clean) this.setClean(false);
      else if (this.panelOpen) this.closePanel();
      else this.close();
    } else if (event.key === 'm' || event.key === 'M') {
      this.setMuted(!this.muted);
    } else if (event.key === 'c' || event.key === 'C') {
      this.setClean(!this.clean);
    } else if (event.key === 'd' || event.key === 'D') {
      this.setDmEnabled(!this.dmEnabled);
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
    this.dmLayer.resize(this.stage.clientWidth, this.stage.clientHeight);
    this.dmLayer.setVisible(true);
    this.stageH = this.stage.clientHeight || this.stageH;
    this.onFullscreenChange();
    this.syncControls();
    void nav().then((n) => { this.authInfo = { isLogin: !!n.isLogin, vip: Number(n.vipStatus) === 1 }; }).catch(() => { /* 忽略 */ });
    if (!this.items.length && !this.loading) await this.loadMore();
    if (!this.openFlag) return;
    if (!this.items.length) { this.updateEnd(); return; }
    const target = this.cur >= 0 && this.cur < this.items.length ? this.cur : 0;
    this.cancelAnim();
    clearTimeout(this.wheelTimer); this.wheelTimer = 0; this.wheelAccum = 0; this.wheelQuietUntil = 0;
    clearTimeout(this.wheelUnlockTimer); this.wheelUnlockTimer = 0; this.wheelLocked = false; this.wheelLastAbsDy = 0;
    this.pos = target; this.applyPos();
    this.go(target, true);
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.gen++;
    clearTimeout(this.wheelTimer); this.wheelTimer = 0; this.wheelAccum = 0;
    clearTimeout(this.wheelUnlockTimer); this.wheelUnlockTimer = 0; this.wheelLocked = false; this.wheelLastAbsDy = 0;
    this.cancelAnim();
    this.dmLayer.setVisible(false);
    this.toggleDmComposer(false);
    this.closeQnMenu();
    // 所有条目的音视频都要停：不只是当前条（预取/正在激活的下一条、以及异步取完播放地址的请求也可能在关闭后才开始播）
    for (const s of this.slides) this.pauseSlide(s);
    if (this.isElFullscreen()) { void document.exitFullscreen().catch(() => { /* 忽略 */ }); }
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
    this.dmLayer.stop();
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.resizeObserver.disconnect();
    for (const s of this.slides) this.unloadSlide(s);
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
    // 动画刚结束时留出短静默窗，配合 wheelLocked 双重防止触控板惯性连跳
    this.wheelQuietUntil = performance.now() + 200;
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
        this.pauseSlide(prev);
        prev.el.classList.remove('active');
        prev.menu.hidden = true;
      }
    }
    this.cur = i;
    slide.el.classList.add('active');
    this.syncWindow(i);
    this.closeQnMenu();
    const item = slide.item;
    try { (this.usesApp() ? this.directRec : this.rec).expose?.(item); } catch { /* 忽略 */ }
    try { if (!this.usesApp()) this.rec.click?.(item); } catch { /* 忽略 */ }
    this.updateCounter();
    this.syncControls();
    this.loadMeta(slide);
    this.dmLayer.bind(slide.video, slide.dmItems);
    void this.playSlide(slide);
    this.ensureAhead(i + 1);
    if (this.panelOpen && this.panelTab !== 'related') this.renderPanel();
  }

  /**
   * 窗口化回收（参考 BiliTerminal trimPlayedWindow）：
   * - 仅对当前 ±1 条保留毛玻璃背景（data-near="true"），大幅降低 GPU 合成开销；
   * - 对距离当前 >2 条的视频释放 src 与解码缓冲区，避免长时间刷视频内存持续上涨。
   */
  private syncWindow(cur: number): void {
    for (let idx = 0; idx < this.slides.length; idx++) {
      const s = this.slides[idx];
      const dist = Math.abs(idx - cur);
      s.el.dataset.near = dist <= 1 ? 'true' : 'false';
      if (dist > 2 && (s.video.getAttribute('src') || s.audio.getAttribute('src'))) {
        this.unloadSlide(s);
      }
    }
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

  private pauseSlide(slide: Slide): void {
    slide.wantPlay = false;
    slide.bufHold = 'none';
    try { slide.video.pause(); } catch { /* 忽略 */ }
    try { slide.audio.pause(); } catch { /* 忽略 */ }
  }

  private unloadSlide(slide: Slide): void {
    this.pauseSlide(slide);
    try { slide.video.removeAttribute('src'); slide.video.load(); } catch { /* 忽略 */ }
    try { slide.audio.removeAttribute('src'); slide.audio.load(); } catch { /* 忽略 */ }
  }

  private isDash(slide: Slide): boolean {
    return slide.mode === 'dash' && slide.audioUrls.length > 0;
  }

  private applySlideInfo(slide: Slide, info: SwipePlayInfo, preserveHigherQualities = false): void {
    slide.mode = info.mode;
    slide.urls = info.urls;
    slide.urlIndex = 0;
    slide.audioUrls = info.audioUrls;
    slide.audioUrlIndex = 0;
    slide.quality = info.quality;
    if (preserveHigherQualities && slide.qualities.some((q) => q.qn >= 80) && !info.options.some((q) => q.qn >= 80)) {
      return;
    }
    slide.qualities = info.options;
  }

  private attachSlideMedia(slide: Slide, preload: 'auto' | 'metadata'): void {
    const v = slide.video;
    const a = slide.audio;
    v.src = slide.urls[slide.urlIndex] || slide.urls[0];
    v.preload = preload;
    v.playbackRate = this.speed;
    if (this.isDash(slide)) {
      v.muted = true;
      a.src = slide.audioUrls[slide.audioUrlIndex] || slide.audioUrls[0];
      a.preload = preload;
      a.muted = this.muted;
      a.playbackRate = this.speed;
      a.load();
    } else {
      if (a.getAttribute('src')) {
        try { a.pause(); a.removeAttribute('src'); a.load(); } catch { /* 忽略 */ }
      }
      v.muted = this.muted;
    }
    v.load();
  }

  private syncSlideMute(slide: Slide): void {
    if (this.isDash(slide)) {
      slide.video.muted = true;
      slide.audio.muted = this.muted;
    } else {
      slide.video.muted = this.muted;
    }
  }

  private seekSlide(slide: Slide, time: number): void {
    slide.video.currentTime = time;
    if (this.isDash(slide) && slide.audio.getAttribute('src')) {
      try { slide.audio.currentTime = time; } catch { /* 音频未就绪时由 seeked/timeupdate 对齐 */ }
    }
  }

  /** DASH 双流漂移微调：以音频为主时钟，轻微偏差调速追赶、较大偏差直接校准视频帧（避免音频爆音） */
  private syncDashDrift(slide: Slide): void {
    if (!this.isDash(slide) || slide.video.paused || slide.audio.paused) return;
    const drift = slide.video.currentTime - slide.audio.currentTime;
    const abs = Math.abs(drift);
    if (abs > 0.35 && Number.isFinite(slide.audio.currentTime)) {
      slide.video.currentTime = slide.audio.currentTime;
      if (slide.video.playbackRate !== this.speed) slide.video.playbackRate = this.speed;
    } else if (abs > 0.08) {
      const targetRate = this.speed * (drift > 0 ? 0.96 : 1.04);
      if (Math.abs(slide.video.playbackRate - targetRate) > 0.005) slide.video.playbackRate = targetRate;
    } else if (abs < 0.04 && slide.video.playbackRate !== this.speed) {
      slide.video.playbackRate = this.speed;
    }
  }

  private async fallbackDashToDurl(slide: Slide): Promise<void> {
    if (slide.dashFallbackTried) return;
    slide.dashFallbackTried = true;
    const cid = slide.view?.cid || slide.item.cid || 0;
    if (!positiveId(cid)) return;
    const keepTime = Number.isFinite(slide.video.currentTime) ? slide.video.currentTime : 0;
    const wantPlay = slide.wantPlay || (!slide.video.paused && !slide.video.ended);
    const token = ++slide.token;
    try {
      const info = await swipePlayInfo(slide.item.bvid, cid, 64, true);
      if (slide.token !== token || !this.openFlag) return;
      this.applySlideInfo(slide, info, true);
      slide.failed = false;
      slide.bufHold = 'none';
      this.attachSlideMedia(slide, 'auto');
      const v = slide.video;
      const restore = () => {
        if (slide.token !== token) return;
        if (keepTime > 0.2 && Number.isFinite(v.duration) && keepTime < v.duration - 0.5) v.currentTime = keepTime;
        this.hideStatus(slide);
        if (wantPlay && this.openFlag && this.slides[this.cur] === slide) {
          void v.play().then(() => this.dmLayer.sync()).catch(() => this.showBig(slide, true));
        }
      };
      v.addEventListener('loadedmetadata', restore, { once: true });
      this.syncControls();
    } catch {
      if (slide.token !== token) return;
      slide.failed = true;
      this.showStatus(slide, '播放失败，点击重试', true);
      this.syncControls();
    }
  }

  private async playSlide(slide: Slide): Promise<void> {
    const token = ++slide.token;
    if (slide.failed) return;
    slide.wantPlay = true;
    slide.bufHold = 'none';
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
        const info = await swipePlayInfo(slide.item.bvid, cid, this.preferredQn);
        if (slide.token !== token || !this.openFlag) return;
        this.applySlideInfo(slide, info);
        if (this.slides[this.cur] === slide) this.syncControls();
        void this.loadDanmaku(slide, cid);
      } catch (err) {
        if (slide.token !== token || !this.openFlag) return;
        slide.wantPlay = false;
        this.showStatus(slide, errText(err, '视频加载失败'), true);
        return;
      }
    } else {
      const cid = slide.view?.cid || slide.item.cid || 0;
      if (positiveId(cid)) void this.loadDanmaku(slide, cid);
    }
    if (!this.openFlag || this.slides[this.cur] !== slide || !slide.wantPlay) return;
    const video = slide.video;
    const audio = slide.audio;
    const dash = this.isDash(slide);
    if (!video.getAttribute('src') || (dash && !audio.getAttribute('src'))) {
      this.attachSlideMedia(slide, 'auto');
    } else {
      video.playbackRate = this.speed;
      if (dash) {
        audio.playbackRate = this.speed;
        if (Math.abs(video.currentTime - audio.currentTime) > 0.2) {
          try { audio.currentTime = video.currentTime; } catch { /* 忽略 */ }
        }
      }
      this.syncSlideMute(slide);
    }
    this.hideStatus(slide);
    try {
      if (dash) {
        await Promise.all([video.play(), audio.play()]);
      } else {
        await video.play();
      }
      // 播放请求是异步的：期间可能已经关闭了刷视频或翻走了，这里兜底立刻暂停，避免关闭后声音还在播
      if (!this.openFlag || this.slides[this.cur] !== slide || !slide.wantPlay) {
        this.pauseSlide(slide);
        return;
      }
      this.dmLayer.sync();
    } catch (err) {
      if (slide.token !== token || !this.openFlag || !slide.wantPlay) return;
      const name = (err as { name?: string } | null)?.name;
      if (name === 'AbortError') return;
      if (name === 'NotAllowedError' && !this.muted) {
        // 浏览器拦截了有声自动播放：先静音播放，再提示用户点一下开声音
        this.muted = true;
        this.soundHintOn = true;
        this.syncSlideMute(slide);
        try {
          if (dash) await Promise.all([video.play(), audio.play()]);
          else await video.play();
          if (!this.openFlag || this.slides[this.cur] !== slide || !slide.wantPlay) { this.pauseSlide(slide); return; }
          this.dmLayer.sync();
          this.syncControls();
          return;
        } catch { /* 仍然失败就走大播放键 */ }
      }
      this.pauseSlide(slide);
      this.showBig(slide, true);
      this.syncControls();
    }
  }

  private async loadDanmaku(slide: Slide, cid: string | number): Promise<void> {
    if (slide.dmLoaded || slide.dmLoading || !positiveId(cid)) return;
    slide.dmLoading = true;
    try {
      const items = await swipeDanmaku(cid);
      slide.dmItems = items;
      slide.dmLoaded = true;
      if (this.openFlag && this.slides[this.cur] === slide) {
        this.dmLayer.setItems(items);
      }
    } finally {
      slide.dmLoading = false;
    }
  }

  /** 参考 BiliTerminal ShortVideoPreloadGate：只在当前条出帧后才预取并预缓冲下一条，不抢首帧带宽 */
  private async prefetch(i: number): Promise<void> {
    const slide = this.slides[i] as Slide | undefined;
    if (!slide || slide.failed || !this.openFlag) return;
    if (!slide.urls.length) {
      try {
        let cid = slide.view?.cid || slide.item.cid || 0;
        if (!positiveId(cid)) {
          const view = await cachedView(slide.item.bvid);
          this.applyView(slide, view);
          cid = view.cid;
        }
        if (slide.urls.length || !this.openFlag) return;
        const info = await swipePlayInfo(slide.item.bvid, cid, this.preferredQn);
        if (!this.openFlag) return;
        this.applySlideInfo(slide, info);
      } catch { return; }
    }
    // 预缓冲下一条音视频首段元数据，让下一次上滑秒开
    if (this.openFlag && Math.abs(i - this.cur) === 1 && !slide.video.getAttribute('src') && slide.urls[0]) {
      this.attachSlideMedia(slide, 'metadata');
    }
  }

  private togglePlay(slide: Slide): void {
    const video = slide.video;
    if (slide.failed) { this.retrySlide(slide); return; }
    if (video.paused || video.ended) {
      if (video.ended) this.seekSlide(slide, 0);
      void this.playSlide(slide);
    } else this.pauseSlide(slide);
  }

  private retrySlide(slide: Slide): void {
    slide.failed = false;
    slide.dashFallbackTried = false;
    slide.urls = []; slide.urlIndex = 0;
    slide.audioUrls = []; slide.audioUrlIndex = 0;
    slide.token++;
    this.unloadSlide(slide);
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
    if (!slide.video.getAttribute('src') || !slide.urls.length || slide.failed) return;
    if (slide.urlIndex + 1 < slide.urls.length) {
      const keep = Number.isFinite(slide.video.currentTime) ? slide.video.currentTime : 0;
      slide.urlIndex++;
      const video = slide.video;
      video.src = slide.urls[slide.urlIndex];
      video.load();
      if (keep > 0.2) video.addEventListener('loadedmetadata', () => { try { video.currentTime = keep; } catch { /* 忽略 */ } }, { once: true });
      if (slide.wantPlay) void video.play().catch(() => { this.showBig(slide, true); });
      return;
    }
    if (this.isDash(slide) && !slide.dashFallbackTried) {
      void this.fallbackDashToDurl(slide);
      return;
    }
    // 线路可能过期（直链有 deadline）：提示重试
    slide.failed = true;
    this.pauseSlide(slide);
    this.showStatus(slide, '播放失败，点击重试', true);
    this.syncControls();
  }

  private onAudioError(slide: Slide): void {
    if (!this.isDash(slide) || !slide.audio.getAttribute('src') || slide.failed) return;
    if (slide.audioUrlIndex + 1 < slide.audioUrls.length) {
      const keep = Number.isFinite(slide.video.currentTime) ? slide.video.currentTime : 0;
      slide.audioUrlIndex++;
      const audio = slide.audio;
      audio.src = slide.audioUrls[slide.audioUrlIndex];
      audio.muted = this.muted;
      audio.playbackRate = this.speed;
      audio.load();
      if (keep > 0.2) audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = keep; } catch { /* 忽略 */ } }, { once: true });
      if (slide.wantPlay && !slide.video.paused) void audio.play().catch(() => { /* 忽略 */ });
      return;
    }
    if (!slide.dashFallbackTried) void this.fallbackDashToDurl(slide);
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
        h('span', { class: 'sw-coin-ico', 'aria-hidden': 'true' }, icon(SWIPE_COIN_ICON)), h('span', {}, `${n}硬币`)) as HTMLButtonElement;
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
    this.unloadSlide(slide);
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
      this.syncWindow(this.cur);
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
    if (s) this.syncSlideMute(s);
    this.el.dataset.muted = String(on);
    this.syncControls();
  }

  private cycleSpeed(): void {
    const idx = SPEEDS.indexOf(this.speed);
    this.speed = SPEEDS[(idx + 1) % SPEEDS.length] ?? 1;
    for (const s of this.slides) {
      s.video.playbackRate = this.speed;
      s.audio.playbackRate = this.speed;
    }
    this.syncControls();
  }

  private setDmEnabled(on: boolean): void {
    this.dmEnabled = on;
    writeStored(DM_STORAGE_KEY, on ? '1' : '0');
    this.dmLayer.setEnabled(on);
    this.syncControls();
  }

  private toggleDmComposer(force?: boolean): void {
    const open = force ?? this.dmCompose.hidden;
    this.dmCompose.hidden = !open;
    this.dmSendToggle.setAttribute('aria-pressed', String(open));
    if (open) {
      this.closeQnMenu();
      this.dmInput.focus({ preventScroll: true });
    }
  }

  private async submitDanmaku(): Promise<void> {
    const slide = this.slides[this.cur] as Slide | undefined;
    if (!slide) return;
    if (!this.authInfo.isLogin) { toast(this.el, '请先登录后发送弹幕'); return; }
    const text = this.dmInput.value.trim();
    if (!text) { this.dmInput.focus(); return; }
    const cid = slide.view?.cid || slide.item.cid || 0;
    if (!positiveId(cid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    if (this.dmSendBtn.disabled) return;
    this.dmSendBtn.disabled = true;
    this.dmSendBtn.textContent = '发送中';
    try {
      const progressMs = (slide.video.currentTime || 0) * 1000;
      const item = await sendSwipeDanmaku(slide.item.bvid, cid, text, progressMs);
      slide.dmItems.push(item);
      if (!this.dmEnabled) this.setDmEnabled(true);
      this.dmLayer.inject(item);
      this.dmInput.value = '';
      this.toggleDmComposer(false);
      toast(this.el, '弹幕已发送');
    } catch (err) {
      toast(this.el, errText(err, '弹幕发送失败，请先登录'));
    } finally {
      this.dmSendBtn.disabled = false;
      this.dmSendBtn.textContent = '发送';
    }
  }

  private closeQnMenu(): void {
    this.qnMenu.hidden = true;
    this.qnBtn.setAttribute('aria-expanded', 'false');
  }

  private renderQnMenu(slide: Slide | undefined): void {
    const options: SwipeQualityOption[] = slide?.qualities?.length
      ? slide.qualities
      : [{ qn: 80, label: '1080P' }, { qn: 64, label: '720P' }, { qn: 32, label: '480P' }, { qn: 16, label: '360P' }];
    const activeQn = slide?.quality || this.preferredQn;
    this.qnMenu.replaceChildren(...options.map((opt) => {
      const needVip = opt.qn > 80 && !this.authInfo.vip;
      const needLogin = opt.qn > 64 && opt.qn <= 80 && !this.authInfo.isLogin;
      const badge = needVip ? '大会员' : needLogin ? '登录' : '';
      return h('button', {
        class: `sw-qn-item${opt.qn === activeQn ? ' active' : ''}${needVip || needLogin ? ' locked' : ''}`,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': String(opt.qn === activeQn),
        onclick: () => {
          this.closeQnMenu();
          if (needVip) { toast(this.el, '该清晰度需要大会员'); return; }
          if (needLogin) { toast(this.el, '登录后可切换更高清晰度'); return; }
          if (slide) void this.switchQuality(slide, opt.qn);
        },
      }, h('span', { class: 'sw-qn-lbl' }, opt.label), badge ? h('span', { class: 'sw-qn-badge' }, badge) : null);
    }));
  }

  private toggleQnMenu(): void {
    const open = this.qnMenu.hidden;
    if (!open) { this.closeQnMenu(); return; }
    const slide = this.slides[this.cur] as Slide | undefined;
    this.renderQnMenu(slide);
    this.qnMenu.hidden = false;
    this.qnBtn.setAttribute('aria-expanded', 'true');
    // 当前是 durl（≤720P）且尚未拿到 1080P+ 档位列表时，后台补拉一次 DASH 列表以展示真实 1080P/1080P60/4K
    if (slide && !slide.loadingQualities && !slide.qualities.some((q) => q.qn >= 80)) {
      const cid = slide.view?.cid || slide.item.cid || 0;
      if (positiveId(cid)) {
        slide.loadingQualities = true;
        void swipePlayInfo(slide.item.bvid, cid, 80).then((info) => {
          if (info.options.some((q) => q.qn >= 80)) {
            slide.qualities = info.options;
            if (!this.qnMenu.hidden && this.slides[this.cur] === slide) this.renderQnMenu(slide);
          }
        }).catch(() => { /* 忽略 */ }).finally(() => { slide.loadingQualities = false; });
      }
    }
  }

  private async switchQuality(slide: Slide, qn: number): Promise<void> {
    if (slide.quality === qn && slide.urls.length) return;
    const cid = slide.view?.cid || slide.item.cid || 0;
    if (!positiveId(cid)) { toast(this.el, '视频信息还在加载，请稍候'); return; }
    const token = ++slide.token;
    const keepTime = Number.isFinite(slide.video.currentTime) ? slide.video.currentTime : 0;
    const wasPlaying = !slide.video.paused && !slide.video.ended;
    this.preferredQn = qn;
    writeStored(QN_STORAGE_KEY, String(qn));
    this.showStatus(slide, `正在切换到 ${qnShortLabel(qn)}…`, false);
    try {
      const info = await swipePlayInfo(slide.item.bvid, cid, qn);
      if (slide.token !== token || !this.openFlag) return;
      slide.dashFallbackTried = false;
      this.applySlideInfo(slide, info, true);
      slide.failed = false;
      slide.wantPlay = wasPlaying;
      slide.bufHold = 'none';
      // 切换清晰度后清除其他未播放条目的旧分辨率缓存，确保继续下滑时按新清晰度加载
      for (let idx = 0; idx < this.slides.length; idx++) {
        const other = this.slides[idx];
        if (other === slide || other.quality === qn) continue;
        other.urls = [];
        other.urlIndex = 0;
        other.audioUrls = [];
        other.audioUrlIndex = 0;
        other.dashFallbackTried = false;
        if (Math.abs(idx - this.cur) >= 1 && (other.video.getAttribute('src') || other.audio.getAttribute('src'))) {
          this.unloadSlide(other);
        }
      }
      this.attachSlideMedia(slide, 'auto');
      const v = slide.video;
      const a = slide.audio;
      const dash = this.isDash(slide);
      const restore = () => {
        if (slide.token !== token) return;
        if (keepTime > 0.2 && Number.isFinite(v.duration) && keepTime < v.duration - 0.5) {
          this.seekSlide(slide, keepTime);
        }
        this.dmLayer.resetAt(v.currentTime || 0);
        this.hideStatus(slide);
        if (wasPlaying && this.openFlag && this.slides[this.cur] === slide) {
          const run = dash ? Promise.all([v.play(), a.play()]) : v.play();
          void run.then(() => { this.dmLayer.sync(); }).catch(() => { this.showBig(slide, true); });
        }
      };
      v.addEventListener('loadedmetadata', restore, { once: true });
      this.syncControls();
      toast(this.el, info.quality < qn ? `该视频最高支持 ${qnShortLabel(info.quality)}` : `已切换到 ${qnShortLabel(info.quality)}`);
    } catch (err) {
      if (slide.token !== token || !this.openFlag) return;
      this.hideStatus(slide);
      toast(this.el, errText(err, '清晰度切换失败'));
    }
  }

  private setClean(on: boolean): void {
    this.clean = on;
    this.el.dataset.clean = String(on);
    this.cleanExit.hidden = !on;
    if (on) { this.closeMenus(); this.closeQnMenu(); this.toggleDmComposer(false); }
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
    this.dmBtn.setAttribute('aria-pressed', String(this.dmEnabled));
    this.qnBtn.textContent = qnShortLabel(s?.quality || this.preferredQn);
    this.speedBtn.textContent = `倍速 ${this.speed}x`;
    this.fsIcons[0].hidden = this.isFullscreen;
    this.fsIcons[1].hidden = !this.isFullscreen;
    this.fsBtn.setAttribute('aria-pressed', String(this.isFullscreen));
    this.fsBtn.title = this.isFullscreen ? '退出全屏' : '全屏';
    this.fsBtn.setAttribute('aria-label', this.isFullscreen ? '退出全屏' : '全屏');
    this.soundHint.hidden = !(this.soundHintOn && this.muted);
    this.el.dataset.muted = String(this.muted);
    this.el.dataset.fullscreen = String(this.isFullscreen);
    this.updateCounter();
    this.syncTime();
  }

  /* ------------------------------------------------------------------ 单条视频 DOM */

  private buildSlide(v: Video): Slide {
    const video = h('video', { class: 'sw-video', playsinline: true, 'webkit-playsinline': true, preload: 'none', poster: v.cover || undefined, tabindex: -1 });
    const audio = h('audio', { preload: 'none', hidden: true, tabindex: -1 }) as HTMLAudioElement;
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
    const likeBtn = railBtn('sw-like-btn', '点赞', SWIPE_LIKE_ICON);
    const coinBtn = railBtn('sw-coin-btn', '投币', SWIPE_COIN_ICON);
    const favBtn = railBtn('sw-fav-btn', '收藏', SWIPE_FAV_ICON);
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
    const el = h('article', { class: 'sw-slide', 'aria-label': v.title || '推荐视频' }, backdrop, video, audio, h('div', { class: 'sw-shade', 'aria-hidden': 'true' }), info, rail, big, status);

    const slide: Slide = {
      i: this.items.length, item: v, el, video, audio, mode: 'durl', backdrop, face, followBtn, nameEl, dateEl, titleEl, descEl, statsEl,
      likeBtn, likeN, coinBtn, coinN, favBtn, favN, commentBtn, commentN, shareBtn, shareN, moreBtn, menu, big, status, statusText, retryBtn,
      view: null, viewLoaded: false, liked: false, coined: false, favored: false, followed: false,
      counts: { like: 0, coin: 0, fav: 0, share: 0, reply: 0 },
      urls: [], urlIndex: 0, audioUrls: [], audioUrlIndex: 0, dashFallbackTried: false,
      bufHold: 'none', wantPlay: false, loadingQualities: false,
      quality: this.preferredQn, qualities: [], dmItems: [], dmLoaded: false, dmLoading: false,
      token: 0, busy: false, failed: false,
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
      if (slide.bufHold === 'video') {
        slide.bufHold = 'none';
        if (this.isDash(slide) && slide.wantPlay && slide.audio.paused) {
          void slide.audio.play().catch(() => { /* 忽略 */ });
        }
      }
      this.hideStatus(slide);
      this.showBig(slide, false);
      if (this.slides[this.cur] === slide) {
        this.syncControls();
        this.dmLayer.sync();
        // 首帧已出，此时再预取并预缓冲下一条，避免抢占首帧带宽
        void this.prefetch(slide.i + 1);
      }
    });
    video.addEventListener('pause', () => {
      if (this.slides[this.cur] === slide) {
        this.dmLayer.stop();
        if (slide.bufHold === 'none' && !video.ended && !slide.failed) {
          this.showBig(slide, true);
          this.syncControls();
        }
      }
    });
    video.addEventListener('seeked', () => {
      if (this.slides[this.cur] === slide) {
        if (this.isDash(slide) && slide.audio.getAttribute('src') && Math.abs(slide.audio.currentTime - video.currentTime) > 0.25) {
          try { slide.audio.currentTime = video.currentTime; } catch { /* 忽略 */ }
        }
        this.dmLayer.resetAt(video.currentTime || 0);
        this.dmLayer.sync();
      }
    });
    video.addEventListener('canplay', () => {
      if (!slide.failed && slide.bufHold !== 'audio') this.hideStatus(slide);
      if (slide.bufHold === 'video' && slide.wantPlay) {
        slide.bufHold = 'none';
        if (this.isDash(slide) && slide.audio.paused) void slide.audio.play().catch(() => { /* 忽略 */ });
      }
    });
    video.addEventListener('waiting', () => {
      if (this.slides[this.cur] === slide && video.readyState < 3 && slide.wantPlay) {
        if (this.isDash(slide) && !slide.audio.paused && slide.bufHold === 'none') {
          slide.bufHold = 'video';
          slide.audio.pause();
        }
        this.showStatus(slide, '缓冲中…', false);
      }
    });
    audio.addEventListener('waiting', () => {
      if (this.slides[this.cur] === slide && this.isDash(slide) && slide.wantPlay && !video.paused && slide.bufHold === 'none') {
        slide.bufHold = 'audio';
        video.pause();
        this.showStatus(slide, '缓冲中…', false);
      }
    });
    const resumeFromAudioBuf = () => {
      if (slide.bufHold === 'audio') {
        slide.bufHold = 'none';
        this.hideStatus(slide);
        if (this.slides[this.cur] === slide && slide.wantPlay && this.openFlag) {
          if (Math.abs(video.currentTime - audio.currentTime) > 0.2) video.currentTime = audio.currentTime;
          void video.play().then(() => this.dmLayer.sync()).catch(() => { /* 忽略 */ });
        }
      }
    };
    audio.addEventListener('playing', resumeFromAudioBuf);
    audio.addEventListener('canplay', resumeFromAudioBuf);
    audio.addEventListener('error', () => this.onAudioError(slide));
    video.addEventListener('ended', () => {
      if (!this.openFlag || this.slides[this.cur] !== slide) return;
      this.pauseSlide(slide);
      this.showBig(slide, true);
      if (!this.autoNext) { this.syncControls(); return; }
      if (slide.i + 1 < this.items.length) this.go(slide.i + 1);
      else void this.loadMore().then((ok) => {
        if (ok && this.openFlag && this.slides[this.cur] === slide) this.go(slide.i + 1);
        else this.syncControls();
      });
    });
    video.addEventListener('error', () => this.onVideoError(slide));
    video.addEventListener('timeupdate', () => {
      if (this.slides[this.cur] === slide) {
        this.syncDashDrift(slide);
        this.syncTime();
      }
    });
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
