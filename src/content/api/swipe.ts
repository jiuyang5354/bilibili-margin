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

const urlCache = new Map<string, { urls: string[]; until: number }>();
const URL_TTL = 3 * 60_000;

/** 取可直接给 <video> 播放的 MP4 直链（durl + 备用线路）；短时缓存，避免来回滑动重复请求 */
export async function swipePlayUrls(bvid: string, cid: BiliId): Promise<string[]> {
  if (!positiveId(cid)) throw new Error('视频信息不完整，无法播放');
  const key = `${bvid}:${cid}`;
  const hit = urlCache.get(key);
  if (hit && hit.until > Date.now()) return hit.urls;
  const d = await getWbi<{ durl?: { url?: string; backup_url?: string[] }[] }>('/x/player/wbi/playurl', {
    bvid, cid, qn: 80, fnval: 1, fnver: 0, fourk: 0, platform: 'html5', high_quality: 1,
  });
  const first = d?.durl?.[0];
  const urls = [first?.url, ...(first?.backup_url ?? [])].map(https).filter((u) => u.startsWith('https://'));
  if (!urls.length) throw new Error('这个视频没有可用的播放地址');
  if (urlCache.size >= 60) urlCache.delete(urlCache.keys().next().value!);
  urlCache.set(key, { urls, until: Date.now() + URL_TTL });
  return urls;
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
