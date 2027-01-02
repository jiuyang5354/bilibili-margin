/**
 * 刷视频（v1.1）：全屏竖滑推荐流的 API——播放地址、视频详情与三连/关注状态、点赞/投币/收藏、UP 投稿与评论。
 * 推荐列表本身复用 api/feed（网页推荐 RecommendationFeed）或 api/appfeed（开启 App 推荐流时）；
 * 评论、关注、空间投稿直接复用动态页 / 空间页已有的接口封装，不重复实现。
 */
import { positiveId, type BiliId } from '../../shared/json';
import { getJSON, getWbi, https, nav, postForm } from './http';
import { follow, spaceVideos } from './space';
import { createFolder } from './fav';
import { dynReplies, dynSubReplies, dynReply, dynReplyLike, type Reply } from './dyn';
import { dislike, type Video } from './feed';
import { appDislike } from './appfeed';

export { follow, spaceVideos, dynReplies, dynSubReplies, dynReply, dynReplyLike, createFolder };
export type { Folder } from './fav';
export type { Reply };

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface SwipeView {
  bvid: string; aid: BiliId; cid: BiliId; title: string; desc: string; cover: string;
  author: string; mid: BiliId; face: string; pubdate: number; duration: number; copyright: number;
  view: number; danmaku: number; reply: number; like: number; coin: number; favorite: number; share: number;
}

/** 视频详情（/x/web-interface/view）：补全推荐流里缺的简介、发布时间、头像与互动计数 */
export async function swipeView(bvid: string): Promise<SwipeView> {
  const d = await getJSON<any>('/x/web-interface/view', { bvid });
  const owner = d?.owner ?? {};
  const stat = d?.stat ?? {};
  return {
    bvid: String(d?.bvid || bvid),
    aid: positiveId(d?.aid) ?? 0,
    cid: positiveId(d?.cid) ?? 0,
    title: String(d?.title || ''),
    desc: String(d?.desc || '').trim(),
    cover: https(d?.pic),
    author: String(owner.name || ''),
    mid: positiveId(owner.mid) ?? 0,
    face: https(owner.face),
    pubdate: Number(d?.pubdate) || 0,
    duration: Number(d?.duration) || 0,
    copyright: Number(d?.copyright) || 0,
    view: Number(stat.view) || 0,
    danmaku: Number(stat.danmaku) || 0,
    reply: Number(stat.reply) || 0,
    like: Number(stat.like) || 0,
    coin: Number(stat.coin) || 0,
    favorite: Number(stat.favorite) || 0,
    share: Number(stat.share) || 0,
  };
}

export interface SwipeRelation { liked: boolean; coined: boolean; favored: boolean; followed: boolean }

/** 当前账号对这条视频的点赞 / 投币 / 收藏与对 UP 的关注状态 */
export async function swipeRelation(bvid: string): Promise<SwipeRelation> {
  const r = await getJSON<any>('/x/web-interface/archive/relation', { bvid }).catch(() => null);
  return {
    liked: !!r?.like,
    coined: !!r?.coin,
    favored: !!r?.favorite,
    followed: !!(r?.attention ?? r?.follow),
  };
}

const urlCache = new Map<string, { info: SwipePlayInfo; until: number }>();
const inFlightPlay = new Map<string, Promise<SwipePlayInfo>>();
const URL_TTL = 3 * 60_000;
/** 参考 BiliTerminal DashRoutingPolicy：1080P (qn=80) 及以上走 DASH 双流，720P 及以下走合流 MP4 */
export const DASH_MIN_QN = 80;

export interface SwipeQualityOption {
  qn: number;
  label: string;
  desc?: string;
}

export interface SwipePlayInfo {
  mode: 'durl' | 'dash';
  urls: string[];
  audioUrls: string[];
  quality: number;
  codecId?: number;
  options: SwipeQualityOption[];
}

export const qnShortLabel = (qn: number): string => {
  switch (qn) {
    case 127: return '8K';
    case 126: return '杜比';
    case 125: return 'HDR';
    case 120: return '4K';
    case 116: return '1080P60';
    case 112: return '1080P+';
    case 80: return '1080P';
    case 64: return '720P';
    case 32: return '480P';
    case 16: return '360P';
    default: return qn > 0 ? `${qn}P` : '清晰度';
  }
};

const FALLBACK_QUALITIES: SwipeQualityOption[] = [
  { qn: 80, label: '1080P', desc: '高清 1080P' },
  { qn: 64, label: '720P', desc: '高清 720P' },
  { qn: 32, label: '480P', desc: '清晰 480P' },
  { qn: 16, label: '360P', desc: '流畅 360P' },
];

const dedupHttps = (items: unknown[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const u = https(raw);
    if (u.startsWith('https://') && !seen.has(u)) { seen.add(u); out.push(u); }
  }
  return out;
};

const earliestDeadlineMs = (urls: string[]): number => {
  let min = Infinity;
  for (const raw of urls) {
    try {
      const dl = Number(new URL(raw).searchParams.get('deadline'));
      if (dl > 0) min = Math.min(min, dl * 1000 - 10_000);
    } catch { /* ignore */ }
  }
  return Number.isFinite(min) ? min : Infinity;
};

let codecCaps: { av1: boolean; hevc: boolean } | null = null;
const getCodecCaps = () => {
  if (codecCaps) return codecCaps;
  try {
    const v = typeof document !== 'undefined' ? document.createElement('video') : null;
    codecCaps = {
      av1: !!v?.canPlayType?.('video/mp4; codecs="av01.0.05M.08"'),
      hevc: !!v?.canPlayType?.('video/mp4; codecs="hvc1.1.6.L120.90"'),
    };
  } catch {
    codecCaps = { av1: false, hevc: false };
  }
  return codecCaps;
};

const codecRank = (codecid: number): number => (codecid === 7 ? 0 : codecid === 13 ? 1 : codecid === 12 ? 2 : 9);

const nearestQn = (target: number, available: number[]): number | null => {
  if (!available.length) return null;
  return available.reduce((best, cur) => {
    const db = Math.abs(best - target);
    const dc = Math.abs(cur - target);
    if (dc < db) return cur;
    if (dc === db && cur < best) return cur;
    return best;
  });
};

const buildQualityOptions = (
  aq: number[] = [],
  ad: string[] = [],
  extraQns: number[] = [],
): SwipeQualityOption[] => {
  const optMap = new Map<number, SwipeQualityOption>();
  for (let i = 0; i < aq.length; i++) {
    const q = Number(aq[i]);
    if (!Number.isFinite(q) || q <= 0 || optMap.has(q)) continue;
    optMap.set(q, { qn: q, label: qnShortLabel(q), desc: String(ad[i] || qnShortLabel(q)) });
  }
  for (const q of extraQns) {
    if (!Number.isFinite(q) || q <= 0 || optMap.has(q)) continue;
    optMap.set(q, { qn: q, label: qnShortLabel(q), desc: qnShortLabel(q) });
  }
  return optMap.size ? [...optMap.values()].sort((a, b) => b.qn - a.qn) : FALLBACK_QUALITIES;
};

interface PlayUrlResp {
  quality?: number;
  accept_quality?: number[];
  accept_description?: string[];
  durl?: { url?: string; backup_url?: string[] }[];
  dash?: {
    video?: {
      id?: number;
      baseUrl?: string;
      base_url?: string;
      backupUrl?: string[];
      backup_url?: string[];
      codecs?: string;
      codecid?: number;
      bandwidth?: number;
      width?: number;
      height?: number;
    }[];
    audio?: {
      id?: number;
      baseUrl?: string;
      base_url?: string;
      backupUrl?: string[];
      backup_url?: string[];
      codecs?: string;
      bandwidth?: number;
    }[];
  };
}

const parseDurlInfo = (d: PlayUrlResp | null | undefined, fallbackQn: number): SwipePlayInfo | null => {
  const first = d?.durl?.[0];
  const urls = dedupHttps([first?.url, ...(first?.backup_url ?? [])]);
  if (!urls.length) return null;
  return {
    mode: 'durl',
    urls,
    audioUrls: [],
    quality: Number(d?.quality) || fallbackQn,
    options: buildQualityOptions(d?.accept_quality, d?.accept_description),
  };
};

const parseDashInfo = (d: PlayUrlResp | null | undefined, targetQn: number): SwipePlayInfo | null => {
  const videosRaw = Array.isArray(d?.dash?.video) ? d!.dash!.video! : [];
  const audiosRaw = Array.isArray(d?.dash?.audio) ? d!.dash!.audio! : [];
  if (!videosRaw.length || !audiosRaw.length) return null;

  const caps = getCodecCaps();
  const playableVideos = videosRaw.map((v) => ({
    id: Number(v.id) || 0,
    codecid: Number(v.codecid) || 0,
    bandwidth: Number(v.bandwidth) || 0,
    urls: dedupHttps([v.baseUrl ?? v.base_url, ...(v.backupUrl ?? v.backup_url ?? [])]),
  })).filter((v) => {
    if (!v.id || !v.urls.length) return false;
    if (v.codecid === 7) return true;
    if (v.codecid === 13) return caps.av1;
    if (v.codecid === 12) return caps.hevc;
    return false;
  });

  if (!playableVideos.length) return null;
  const availableQns = [...new Set(playableVideos.map((v) => v.id))];
  const chosenQn = availableQns.includes(targetQn) ? targetQn : (nearestQn(targetQn, availableQns) ?? availableQns[0]);
  const videoTrack = playableVideos
    .filter((v) => v.id === chosenQn)
    .sort((a, b) => codecRank(a.codecid) - codecRank(b.codecid) || b.bandwidth - a.bandwidth)[0];
  if (!videoTrack) return null;

  const playableAudios = audiosRaw.map((a) => ({
    codecs: String(a.codecs || ''),
    bandwidth: Number(a.bandwidth) || 0,
    urls: dedupHttps([a.baseUrl ?? a.base_url, ...(a.backupUrl ?? a.backup_url ?? [])]),
  })).filter((a) => a.urls.length > 0);
  if (!playableAudios.length) return null;

  const aacAudios = playableAudios.filter((a) => a.codecs.startsWith('mp4a'));
  const audioTrack = (aacAudios.length ? aacAudios : playableAudios)
    .sort((a, b) => b.bandwidth - a.bandwidth)[0];

  return {
    mode: 'dash',
    urls: videoTrack.urls,
    audioUrls: audioTrack.urls,
    quality: chosenQn,
    codecId: videoTrack.codecid,
    options: buildQualityOptions(d?.accept_quality, d?.accept_description, availableQns),
  };
};

/**
 * 取可直接给刷视频播放的媒体流及可选清晰度列表：
 * - 参考 BiliTerminal DashRoutingPolicy：1080P (qn=80) 及以上走 DASH 双流（fnval=4048, platform=pc, fourk=1）；
 * - 720P 及以下或 forceDurl 时走合流 MP4（fnval=1, platform=html5, high_quality=1）；
 * - 按 (bvid, cid, qn, mode) 缓存并合并在飞请求，按直链 deadline 自动缩短有效期。
 */
export async function swipePlayInfo(
  bvid: string,
  cid: BiliId,
  qn = 80,
  forceDurl = false,
): Promise<SwipePlayInfo> {
  if (!positiveId(cid)) throw new Error('视频信息不完整，无法播放');
  const targetQn = qn > 0 ? qn : 80;
  const wantDash = !forceDurl && targetQn >= DASH_MIN_QN;
  const key = `${bvid}:${cid}:${targetQn}:${wantDash ? 'dash' : 'durl'}`;
  const hit = urlCache.get(key);
  if (hit && hit.until > Date.now()) return hit.info;
  const pending = inFlightPlay.get(key);
  if (pending) return pending;

  const task = (async (): Promise<SwipePlayInfo> => {
    let info: SwipePlayInfo | null = null;
    if (wantDash) {
      const d = await getWbi<PlayUrlResp>('/x/player/wbi/playurl', {
        bvid, cid, qn: targetQn, fnval: 4048, fnver: 0, fourk: 1, platform: 'pc', voice_balance: 1,
      });
      info = parseDashInfo(d, targetQn) ?? parseDurlInfo(d, targetQn);
      if (!info) {
        // 个别老稿件在 platform=pc 下无 DASH 且无 durl，回退一次 html5 合流 MP4
        const fb = await getWbi<PlayUrlResp>('/x/player/wbi/playurl', {
          bvid, cid, qn: Math.min(targetQn, 80), fnval: 1, fnver: 0, fourk: 0, platform: 'html5', high_quality: 1,
        });
        info = parseDurlInfo(fb, Math.min(targetQn, 80));
      }
    } else {
      const d = await getWbi<PlayUrlResp>('/x/player/wbi/playurl', {
        bvid, cid, qn: targetQn, fnval: 1, fnver: 0, fourk: 0, platform: 'html5', high_quality: 1,
      });
      info = parseDurlInfo(d, targetQn);
    }
    if (!info) throw new Error('这个视频没有可用的播放地址');
    const allUrls = info.audioUrls.length ? [...info.urls, ...info.audioUrls] : info.urls;
    const until = Math.min(Date.now() + URL_TTL, earliestDeadlineMs(allUrls));
    if (until > Date.now()) {
      if (urlCache.size >= 80) urlCache.delete(urlCache.keys().next().value!);
      urlCache.set(key, { info, until });
    }
    return info;
  })().finally(() => { inFlightPlay.delete(key); });

  inFlightPlay.set(key, task);
  return task;
}

/** 取可直接给 <video> 播放的 MP4 直链（durl + 备用线路） */
export async function swipePlayUrls(bvid: string, cid: BiliId, qn = 80): Promise<string[]> {
  return (await swipePlayInfo(bvid, cid, qn)).urls;
}

export interface SwipeDanmakuItem {
  time: number;
  mode: 1 | 4 | 5;
  size: number;
  color: string;
  text: string;
  self?: boolean;
}

const dmCache = new Map<string, { list: SwipeDanmakuItem[]; until: number }>();
const inFlightDm = new Map<string, Promise<SwipeDanmakuItem[]>>();
const DM_TTL = 5 * 60_000;
const DM_MAX_ITEMS = 1200;

/**
 * 读取视频弹幕（/x/v1/dm/list.so?oid={cid}）：纯 XML 解析，零额外依赖。
 * - 按 cid 缓存并合并在飞请求；
 * - 仅保留滚动（1/2/3）、底部（4）、顶部（5）弹幕，按时间升序排列；
 * - 上限 1200 条（超量均匀抽样），控制短视频场景的内存与绘制开销。
 */
export async function swipeDanmaku(cid: BiliId): Promise<SwipeDanmakuItem[]> {
  if (!positiveId(cid)) return [];
  const key = String(cid);
  const hit = dmCache.get(key);
  if (hit && hit.until > Date.now()) return hit.list;
  const pending = inFlightDm.get(key);
  if (pending) return pending;

  const task = (async (): Promise<SwipeDanmakuItem[]> => {
    const res = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(key)}`, {
      credentials: 'include',
    });
    if (!res.ok) return [];
    const xml = await res.text();
    if (!xml || !xml.includes('<d ')) return [];
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const nodes = doc.getElementsByTagName('d');
    const raw: SwipeDanmakuItem[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const text = (node.textContent || '').trim();
      if (!text) continue;
      const p = (node.getAttribute('p') || '').split(',');
      const time = Number(p[0]);
      const modeNum = Number(p[1]);
      if (!Number.isFinite(time) || time < 0) continue;
      const mode: 1 | 4 | 5 | 0 = modeNum === 4 ? 4 : modeNum === 5 ? 5 : (modeNum >= 1 && modeNum <= 3) ? 1 : 0;
      if (!mode) continue;
      const size = Number(p[2]) || 25;
      const colorNum = (Number(p[3]) || 0xffffff) & 0xffffff;
      raw.push({
        time,
        mode,
        size,
        color: `#${colorNum.toString(16).padStart(6, '0')}`,
        text: text.slice(0, 80),
      });
    }
    raw.sort((a, b) => a.time - b.time);
    let list = raw;
    if (raw.length > DM_MAX_ITEMS) {
      list = [];
      const step = raw.length / DM_MAX_ITEMS;
      for (let i = 0; i < DM_MAX_ITEMS; i++) list.push(raw[Math.floor(i * step)]);
    }
    if (dmCache.size >= 30) dmCache.delete(dmCache.keys().next().value!);
    dmCache.set(key, { list, until: Date.now() + DM_TTL });
    return list;
  })().catch(() => []).finally(() => { inFlightDm.delete(key); });

  inFlightDm.set(key, task);
  return task;
}

/** 发送视频弹幕（参考 BiliTerminal DanmakuApi.sendVideoDanmakuByBvid） */
export async function sendSwipeDanmaku(
  bvid: string, cid: BiliId, msg: string, progressMs: number, color = 0xffffff, mode: 1 | 4 | 5 = 1,
): Promise<SwipeDanmakuItem> {
  if (!positiveId(cid)) throw new Error('视频信息还在加载，请稍候');
  const text = msg.trim();
  if (!text) throw new Error('请输入弹幕内容');
  await postForm('/x/v2/dm/post', {
    type: 1,
    oid: cid,
    msg: text,
    bvid,
    progress: Math.max(0, Math.round(progressMs)),
    color,
    mode,
    rnd: Date.now() * 1000,
  });
  const item: SwipeDanmakuItem = {
    time: Math.max(0, progressMs / 1000),
    mode,
    size: 25,
    color: `#${(color & 0xffffff).toString(16).padStart(6, '0')}`,
    text,
    self: true,
  };
  const key = String(cid);
  const hit = dmCache.get(key);
  if (hit && hit.until > Date.now()) {
    const next = [...hit.list, item].sort((a, b) => a.time - b.time);
    dmCache.set(key, { list: next, until: hit.until });
  }
  return item;
}

/** 点赞（like=1 点赞，2 取消） */
export async function swipeLike(aid: BiliId, on: boolean): Promise<void> {
  await postForm('/x/web-interface/archive/like', { aid, like: on ? 1 : 2 });
}

/** 投币：multiply 为 1 或 2 枚（原创稿最多 2 枚），selectLike 同时点赞 */
export async function swipeCoin(aid: BiliId, multiply = 1, selectLike = false): Promise<void> {
  await postForm('/x/web-interface/coin/add', { aid, multiply, select_like: selectLike ? 1 : 0, cross_domain: 'true' });
}

/** 今日已获得的投币经验（0–50），原站投币弹窗底部提示用 */
export async function coinExp(): Promise<number> {
  const d = await getJSON<number | { exp?: number }>('/x/web-interface/coin/today/exp').catch(() => 0);
  return typeof d === 'number' ? d : Number((d as { exp?: number } | null)?.exp) || 0;
}

export interface SwipeFavFolder { id: BiliId; title: string; count: number; checked: boolean; favoured: boolean; isDefault: boolean; isPrivate: boolean; full: boolean }

/** 原站收藏弹窗的收藏夹列表（/x/v3/fav/folder/created/list-all 带 fav_state）：已收藏的排前面 */
export async function swipeFavFolders(aid: BiliId): Promise<SwipeFavFolder[]> {
  const n = await nav();
  if (!n.isLogin) throw new Error('请先登录');
  const d = await getJSON<{ list?: any[] } | null>('/x/v3/fav/folder/created/list-all', { type: 2, rid: aid, up_mid: n.mid ?? '' });
  const rows = (Array.isArray(d?.list) ? d!.list : []).filter((f) => positiveId(f?.id)).map((f): SwipeFavFolder => {
    const attr = Number(f.attr) || 0;
    const isDefault = (attr & 2) === 0;
    const count = Number(f.media_count) || 0;
    return { id: f.id, title: String(f.title || '未命名收藏夹'), count, checked: Number(f.fav_state) === 1, favoured: Number(f.fav_state) === 1, isDefault, isPrivate: (attr & 1) === 1, full: count >= (isDefault ? 50000 : 1000) };
  });
  return [...rows.filter((f) => f.favoured), ...rows.filter((f) => !f.favoured)];
}

/** 原站收藏弹窗的确定：add_media_ids 与 del_media_ids 分别用逗号连接多个收藏夹 */
export async function swipeFavDeal(aid: BiliId, addIds: BiliId[], delIds: BiliId[]): Promise<void> {
  await postForm('/x/v3/fav/resource/deal', {
    rid: aid, type: 2, add_media_ids: addIds.join(','), del_media_ids: delIds.join(','), platform: 'web',
  });
}

/** 推荐流里的视频可以是网页推荐（goto 为空）也可以是 App 推荐（goto === 'app'）；不感兴趣走各自接口 */
export async function swipeDislike(v: Video, app: boolean, reason: 1 | 4): Promise<void> {
  if (v.goto === 'app' || app) await appDislike(v, reason);
  else await dislike(v, reason);
}

/** 各视频详情缓存（按 bvid），滑动列表时避免重复拉取 */
const viewCache = new Map<string, Promise<SwipeView>>();
export function cachedView(bvid: string): Promise<SwipeView> {
  let p = viewCache.get(bvid);
  if (!p) {
    p = swipeView(bvid);
    viewCache.set(bvid, p);
    p.catch(() => { if (viewCache.get(bvid) === p) viewCache.delete(bvid); });
    if (viewCache.size > 40) viewCache.delete(viewCache.keys().next().value!);
  }
  return p;
}
