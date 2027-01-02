/**
 * Dyn home page FeedApp (t.bilibili.com): magazine single-column dyn feed + category tabs, with MARGIN side rails
 * on both sides (my profile card, now-live, trending search); a "new updates" pill pops when polling finds new dyns; exported by pages/feed.ts.
 */
import { type BiliId } from '../../shared/json';
import { attachPreview } from './preview';
import { orderFeedGroups, saveSettings, type Settings } from '../../shared/settings';
import { nav } from '../api/http';
import { account, accountStat, onPersonalDispose } from '../api/account';
import { followFeed, followFeedUpdates, followings, followingLive, portal, searchFollowing, type Dyn, type FeedType, type LiveUp, type Up } from '../api/dyn';
import { hotSearch } from '../api/search';
import { dynCard } from './dyn';
import { compileDynFilter } from '../filter';
import { cachedTags } from '../tags';
import { fmtCount, h, icon, ICONS } from '../dom';
import { HEADER_ICONS } from './header-icons';
import { PageShell } from './shell';
import { targetOfDyn } from '../filter-targets';
import { uiReducedMotion as reducedMotion } from '../motion';
import { followGroupMembers, followGroups, type FollowGroup } from '../api/space';
import { createDynamicComposer } from './dynamic-composer';
import { toast } from './controls';
import { every } from '../sched';
import { attachTabsIndicator } from './tabs-indicator';

type FeedTab = FeedType | 'posts';
const TYPES: [FeedTab, string][] = [['all', '全部'], ['posts', '图文'], ['video', '视频投稿'], ['pgc', '追番追剧'], ['article', '专栏']];
const TAB_LABEL = Object.fromEntries(TYPES) as Record<FeedTab, string>;
function matchesTab(d: Dyn, tab: FeedTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'posts') return ['DYNAMIC_TYPE_WORD', 'DYNAMIC_TYPE_DRAW', 'DYNAMIC_TYPE_ARTICLE'].includes(d.type);
  if (tab === 'video') return d.type === 'DYNAMIC_TYPE_AV';
  if (tab === 'pgc') return d.type.startsWith('DYNAMIC_TYPE_PGC') || d.type === 'DYNAMIC_TYPE_BANGUMI';
  return d.type === 'DYNAMIC_TYPE_ARTICLE';
}
/** 分组筛选时一页全量流可能零命中：自动连翻上限（空页熔断），超限停下等用户点「继续查找」 */
const GROUP_AUTO_PAGES = 3;
/** 分组排序柄长按多久进入拖动（毫秒） */
const GROUP_SORT_LONGPRESS_MS = 100;
/** 长按计时内移动超过这个距离（px）视为放弃长按 */
const GROUP_SORT_CANCEL_PX = 6;
const ext = { target: '_blank', rel: 'noopener' };
const face = (src: string, cls: string, w = 96) => h('img', { class: cls, src: src ? `${src}@${w}w_${w}h_1c.webp` : '', alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });

/**
 * 动态首页（t.bilibili.com）：和个人空间的动态 tab 用同一张杂志单栏卡（ui/dyn.ts），
 * 两侧是映间的侧栏——左：我的名片 + 正在直播；右：热搜。
 * 结构参考 21st「SocialPostCard」(ruixen.ui, 2652) 的作者行 / 正文 / 媒体 / 操作分层，以及「Activity Timeline」(28340) 的头像条。
 */
export class FeedApp {
  readonly shell: PageShell;
  private type: FeedTab;
  private host: BiliId = 0;
  private offset = '';
  private done = false;
  private readonly seen = new Set<string>();
  private emptyPages = 0;
  private loading = false;
  private gen = 0;
  private baseline = '';
  private updateRequest: AbortController | null = null;
  private readonly lifetime = new AbortController();
  private fillFrame = 0;
  private newPill!: HTMLButtonElement;
  private newLabel!: HTMLElement;
  private autoButton!: HTMLButtonElement;
  private rightAside!: HTMLElement;
  private hotBox: HTMLElement | null = null;
  private list!: HTMLElement;
  private status!: HTMLElement;
  private sentinel!: HTMLElement;
  private strip!: HTMLElement;
  private tabs!: HTMLElement;
  private followParent?: HTMLElement;
  private followingStarted = false;
  /** 当前关注分组 tagid（'' = 全部分组）；与单选 UP 互斥 */
  private group = '';
  private groups: FollowGroup[] = [];
  private groupsLoaded = false;
  private groupsPromise: Promise<void> | null = null;
  private readonly groupCache = new Map<string, Promise<Set<string>>>();
  private groupRequest?: AbortController;
  private totalFollowing = 0;
  private groupWrap!: HTMLElement;
  private groupBtn!: HTMLButtonElement;
  private groupLabel!: HTMLElement;
  private groupMenu!: HTMLElement;
  private groupList!: HTMLElement;
  private groupReset!: HTMLButtonElement;
  private groupResetting = false;

  constructor(settings: Settings) {
    this.shell = new PageShell(settings, 'feed');
    this.shell.app.style.setProperty('--margin-dfs', `${settings.dynamicSize}px`);
    document.title = '动态 · 映间';
    const t = new URLSearchParams(location.search).get('tab');
    this.type = t === 'posts' || t === 'video' || t === 'pgc' || t === 'article' ? t : 'all';
    const g = new URLSearchParams(location.search).get('group');
    // URL 参数优先；没有时恢复上次选中的分组（仅分组筛选开启时）
    this.group = settings.feedGroupFilter ? (g && /^-?\d+$/.test(g) ? g : settings.feedGroupLast) : '';
    const signal = this.lifetime.signal;
    const dispose = () => {
      this.gen++;
      this.updateRequest?.abort();
      cancelAnimationFrame(this.fillFrame);
      this.groupRequest?.abort();
      this.lifetime.abort();
    };
    onPersonalDispose(dispose, { once: true, signal });
    addEventListener('pagehide', e => { if (!e.persisted) dispose(); }, { signal });
    this.render();
  }

  update(s: Settings): void {
    if (this.lifetime.signal.aborted) return;
    this.shell.update(s);
    this.shell.app.style.setProperty('--margin-dfs', `${s.dynamicSize}px`);
    this.autoButton.setAttribute('aria-checked', String(s.feedAutoRefresh));
    this.groupWrap.hidden = !s.feedGroupFilter;
    if (!s.feedGroupFilter) this.setGroupOpen(false);
    if (!s.feedGroupFilter && this.group) {
      this.group = '';
      this.syncGroupUI();
      this.writeGroupParam();
      this.reload();
    }
    // 其他标签改了本地分组顺序时同步过来（本页拖动已就地更新 this.groups，顺序相同则跳过）
    if (s.feedGroupFilter && this.groupsLoaded && this.groups.length) {
      const ordered = orderFeedGroups(this.groups, s.feedGroupOrder);
      if (ordered.some((g, i) => g !== this.groups[i])) {
        this.groups = ordered;
        this.renderGroupList();
        this.syncGroupUI();
      }
    }
    this.syncHot();
    this.applyLayout();
    const box = this.shell.app.querySelector<HTMLElement>('.fd-follows');
    if (box) box.hidden = !s.feedFollowList || s.feedLayout === 'sidebar';
    else if (s.feedFollowList && this.followParent) void this.renderFollowList(this.followParent);
  }

  private applyLayout(): void {
    const app = this.shell.app;
    const sidebar = this.shell.settings.feedLayout === 'sidebar';
    app.classList.toggle('fd-sidebar', sidebar);
    const left = app.querySelector('.fd-left');
    const bar = app.querySelector('.fd-bar');
    if (sidebar) { if (this.strip.parentElement !== left) left?.append(this.strip); }
    else if (this.strip.nextElementSibling !== bar) bar?.before(this.strip);
    const live = app.querySelector('.fd-live');
    const follows = app.querySelector<HTMLElement>('.fd-follows');
    const firstFollow = sidebar ? this.strip : follows;
    if (live && left && (live.parentElement !== left || (firstFollow && live.nextElementSibling !== firstFollow))) left.insertBefore(live, firstFollow);
    if (follows) follows.hidden = sidebar || !this.shell.settings.feedFollowList;
  }

  private render(): void {
    const s = this.shell;
    const left = h('aside', { class: 'fd-side fd-left' });
    this.rightAside = h('aside', { class: 'fd-side fd-right' });
    this.strip = h('div', { class: 'fd-ups' });
    this.tabs = h('div', { class: 'tabs fd-tabs', role: 'tablist' }, ...TYPES.map(([id, label]) => {
      const b = h('button', { class: 'tab', role: 'tab', type: 'button', 'aria-selected': String(id === this.type), onclick: () => this.setType(id) }, label);
      b.dataset.tab = id;
      return b;
    }));
    const refresh = h('button', { class: 'fd-refresh-btn', type: 'button', title: '刷新动态', disabled: true, onclick: () => this.reload() }, icon(ICONS.refresh), '刷新');
    this.autoButton = h('button', { class: 'fd-auto-btn', type: 'button', role: 'switch', 'aria-checked': String(s.settings.feedAutoRefresh) }, '自动刷新');
    this.autoButton.addEventListener('click', async () => {
      this.autoButton.disabled = true;
      try { await saveSettings({ feedAutoRefresh: !s.settings.feedAutoRefresh }); }
      catch { toast(s.app, '自动刷新设置保存失败，请重试'); }
      finally { this.autoButton.disabled = false; }
    });
    this.newLabel = h('span');
    this.newPill = h('button', { class: 'fd-new-pill', type: 'button', hidden: true, onclick: () => {
      s.app.scrollTo({ top: 0, behavior: reducedMotion() ? 'instant' : 'smooth' });
      this.reload();
    } }, icon(ICONS.arrowUp), h('i', { 'aria-hidden': 'true' }), this.newLabel);
    this.groupLabel = h('span', { class: 'fd-group-label' }, '全部分组');
    this.groupBtn = h('button', {
      class: 'fd-group-btn', type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': '按关注分组筛选动态',
      onclick: () => this.setGroupOpen(this.groupMenu.hidden),
    }, this.groupLabel, h('span', { class: 'fd-group-chev', 'aria-hidden': 'true' }, icon(ICONS.chevronDown))) as HTMLButtonElement;
    this.groupList = h('div', { class: 'fd-group-list', role: 'listbox', 'aria-label': '关注分组' }, this.groupItem('', '全部分组'));
    this.groupMenu = h('div', { class: 'fd-group-menu', hidden: true }, this.groupList);
    this.groupWrap = h('div', { class: 'fd-group', hidden: !s.settings.feedGroupFilter }, this.groupBtn, this.groupMenu);
    this.groupWrap.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !this.groupMenu.hidden) { this.setGroupOpen(false); this.groupBtn.focus(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-select')];
      const i = items.indexOf(e.target as HTMLButtonElement);
      e.preventDefault();
      if (i < 0) { this.setGroupOpen(true); return; }
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    });
    this.groupWrap.addEventListener('focusout', e => {
      if (e.relatedTarget && !this.groupWrap.contains(e.relatedTarget as Node)) this.setGroupOpen(false);
    });
    document.addEventListener('click', (e: Event) => {
      if (!this.groupMenu.hidden && !e.composedPath().includes(this.groupWrap)) this.setGroupOpen(false);
    }, { signal: this.lifetime.signal });
    let composer: ReturnType<typeof createDynamicComposer> | null = null;
    const post = h('button', { type: 'button', class: 'fd-post', onclick: () => {
      composer ??= createDynamicComposer(s.app, () => this.reload()); composer.open();
    } }, icon(ICONS.plus), h('span', {}, '发动态'));
    this.list = h('div', { class: 'dy-list fd-list' });
    attachPreview(this.list, () => this.shell.settings.hoverPreview);
    this.status = h('div', { class: 'status' });
    this.sentinel = h('div', { class: 'sentinel' });
    const center = h('section', { class: 'fd-main' },
      h('header', { class: 'fd-head' },
        h('div', {}, h('div', { class: 'eyebrow' }, h('span', { class: 'en' }, 'Following'), h('span', {}, '关注的人')), h('h1', { class: 'fd-h1' }, '动态')),
        post),
      this.strip,
      h('div', { class: 'bar-row fd-bar' }, this.groupWrap, this.tabs, h('div', { class: 'fd-bar-acts' }, refresh, this.autoButton)),
      this.newPill, this.list, this.status, this.sentinel);
    s.main.append(h('div', { class: 'fd' }, left, center, this.rightAside));
    attachTabsIndicator(this.tabs);
    this.applyLayout();
    const signal = this.lifetime.signal;
    const pages = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) void this.load(); }, { root: s.app, rootMargin: '1200px 0px' });
    pages.observe(this.sentinel);
    // 动态流同时用 compileDynFilter（含转发内容）和 FilterRuntime，条件变化后重新拉取一次
    const stopFilters = this.shell.filter.onChange(() => this.reload());
    let st = 0;
    s.app.addEventListener('scroll', () => { clearTimeout(st); st = window.setTimeout(() => this.fill(), 160); }, { passive: true, signal });
    signal.addEventListener('abort', () => { pages.disconnect(); stopFilters(); clearTimeout(st); }, { once: true });

    this.syncHot();
    nav().then((n) => {
      if (signal.aborted) return;
      if (!n?.isLogin) {
        this.done = true;
        left.remove();
        this.list.replaceChildren(h('div', { class: 'ms-empty' }, h('p', {}, '登录后查看关注的人的动态'), h('a', { class: 'sp-follow', href: 'https://passport.bilibili.com/login', ...ext }, '去登录')));
        return;
      }
      refresh.disabled = false;
      this.startPolling();
      this.renderMe(left);
      this.followParent = left;
      portal().then((p) => {
        if (signal.aborted) return;
        this.renderUps(p.ups); this.renderLive(left, p.live, p.liveCount); this.applyLayout();
      }).catch(() => { /* 头像条可缺省 */ });
      void this.renderFollowList(left);
      this.load();
    }).catch(() => { if (!signal.aborted) { refresh.disabled = false; void this.load(); } });
  }

  private startPolling(): void {
    const signal = this.lifetime.signal;
    const poll = () => { void this.pollUpdates(); };
    let stop = every(60_000, poll);
    let hiddenAt = document.hidden ? Date.now() : 0;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 15_000) {
        stop();
        poll();
        stop = every(60_000, poll);
      }
      hiddenAt = 0;
    }, { signal });
    signal.addEventListener('abort', () => stop(), { once: true });
  }

  private async pollUpdates(): Promise<void> {
    // 分组模式下全量流的更新计数不准，按约定不提示（也不自动刷新）
    if (this.group) { this.setPending(0); return; }
    if (this.lifetime.signal.aborted || document.hidden || this.host || !this.baseline || this.loading || this.updateRequest) return;
    const request = new AbortController();
    this.updateRequest = request;
    let count: number;
    try { count = await followFeedUpdates(this.type === 'posts' ? 'all' : this.type, this.baseline, request.signal); }
    catch { return; }
    finally { if (this.updateRequest === request) this.updateRequest = null; }
    if (request.signal.aborted || document.hidden) return;
    const { app, settings } = this.shell;
    if (count > 0 && settings.feedAutoRefresh && app.scrollTop <= 40 && !app.querySelector('.sheet-layer[data-open="true"]')) {
      this.reload();
      toast(app, `已自动更新 ${count} 条新动态`);
    } else this.setPending(count);
  }

  private setPending(n: number): void {
    this.newPill.hidden = n <= 0;
    this.newLabel.textContent = n > 0 ? `有 ${n > 99 ? '99+' : n} 条新动态 · 点击刷新` : '';
  }

  /** #16：左侧「关注」列表——比头像条能装更多人，点一行就把动态流切成该 UP */
  private async renderFollowList(left: HTMLElement): Promise<void> {
    if (this.followingStarted || !this.shell.settings.feedFollowList || this.shell.settings.feedLayout === 'sidebar') return;
    this.followingStarted = true;
    const signal = this.lifetime.signal;
    const a = await account().catch(() => null);
    if (signal.aborted || !a || !this.shell.settings.feedFollowList) { this.followingStarted = false; return; }
    const list = h('div', { style: 'display:flex;flex-direction:column;gap:2px;max-height:46vh;overflow:auto' });
    const more = h('button', {
      type: 'button', class: 'ghost',
      style: 'margin-top:6px;width:100%;background:none;border:0;color:inherit;opacity:.65;cursor:pointer;font:inherit;font-size:12px;padding:6px',
    }, '加载更多');
    const head = h('div', { style: 'display:flex;align-items:baseline;justify-content:space-between;margin-bottom:8px' },
      h('h3', { style: 'margin:0;font-size:13px;font-weight:600' }, '关注'),
      h('a', { class: 'ghost', href: `https://space.bilibili.com/${a.mid}/fans/follow`, target: '_blank', rel: 'noopener', style: 'font-size:11px;opacity:.6;text-decoration:none;color:inherit' }, '全部'));
    const box = h('section', { class: 'fd-card fd-follows', style: 'padding:12px' }, head, list, more);
    box.hidden = this.shell.app.classList.contains('fd-sidebar') || !this.shell.settings.feedFollowList;
    left.append(box);

    let pn = 0, done = false, loading = false;
    const row = (u: { mid: BiliId; name: string; face: string }) => h('button', {
      type: 'button', class: 'fd-up',
      style: 'display:flex;align-items:center;gap:8px;background:none;border:0;color:inherit;cursor:pointer;padding:5px 6px;border-radius:8px;text-align:left;font:inherit;width:100%',
      title: u.name,
      onclick: () => this.selectUp(u.mid, true),
      onmouseenter: (e: Event) => { (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,.06)'; },
      onmouseleave: (e: Event) => { (e.currentTarget as HTMLElement).style.background = ''; },
    }, h('span', { style: 'width:26px;height:26px;border-radius:50%;overflow:hidden;flex:none;display:block' }, face(u.face, '', 64)),
       h('span', { style: 'font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, u.name));

    const load = async (): Promise<void> => {
      if (signal.aborted || loading || done) return;
      loading = true; more.textContent = '加载中…';
      try {
        const r = await followings(a.mid, pn + 1, 30);
        if (signal.aborted) return;
        pn++;
        list.querySelector('[data-load-error]')?.remove();
        for (const u of r.list) list.append(row(u));
        done = !r.hasMore;
        more.style.display = done ? 'none' : 'block';
        more.textContent = '加载更多';
      } catch {
        if (signal.aborted) return;
        more.textContent = '加载失败，重试';
        if (!list.children.length) list.append(h('p', { 'data-load-error': '', style: 'opacity:.55;font-size:12px;margin:0' }, '没取到关注列表'));
      } finally { loading = false; }
    };
    more.onclick = () => void load();
    await load();
  }

  private async renderMe(left: HTMLElement): Promise<void> {
    const card = h('section', { class: 'fd-card fd-me' }, h('div', { class: 'line' }), h('div', { class: 'line short' }));
    left.prepend(card);
    const [a, st] = await Promise.all([account(), accountStat().catch(() => null)]);
    if (this.lifetime.signal.aborted) return;
    if (!a) { card.remove(); return; }
    if (st?.following) this.totalFollowing = st.following;
    const space = `https://space.bilibili.com/${a.mid}`;
    const stat = (n: number | undefined, label: string, href: string) => h('a', { class: 'fd-stat', href, ...ext }, h('b', {}, n == null ? '—' : fmtCount(n)), h('span', {}, label));
    card.replaceChildren(
      h('a', { class: 'fd-me-id', href: space, ...ext },
        face(a.face, 'fd-me-face', 112),
        h('span', { class: 'fd-me-name' }, h('b', { style: a.vipColor ? `color:${a.vipColor}` : '' }, a.name), h('span', {}, h('i', { class: 'fd-lv' }, `LV${a.level}`), a.vipLabel ? h('i', { class: 'fd-vip' }, a.vipLabel) : null))),
      h('div', { class: 'fd-stats' },
        stat(st?.following, '关注', `${space}/relation/follow`),
        stat(st?.follower, '粉丝', `${space}/relation/fans`),
        stat(st?.dynamic, '动态', `${space}/dynamic`)));
  }

  private renderLive(left: HTMLElement, live: LiveUp[], count: number): void {
    if (!live.length) return;
    const row = (u: LiveUp) => h('a', { class: 'fd-live-row', href: u.url, ...ext },
      h('span', { class: 'fd-live-face' }, face(u.face, '', 80)),
      h('span', { class: 'fd-live-b' }, h('b', {}, u.name), h('span', {}, u.title)));
    let entries = live, shown = Math.min(8, live.length), complete = count <= live.length, busy = false;
    const list = h('div', {}, ...entries.slice(0, shown).map(row));
    const more = h('button', { class: 'ghost small fd-live-more', type: 'button', hidden: shown >= entries.length && complete }, '加载更多') as HTMLButtonElement;
    more.addEventListener('click', async () => {
      if (busy) return;
      busy = true; more.disabled = true; more.textContent = '加载中…';
      try {
        if (!complete) { const extra = await followingLive(); const seen = new Set(entries.map(u => u.url)); entries = [...entries]; for (const u of extra) if (!seen.has(u.url)) { seen.add(u.url); entries.push(u); } complete = true; }
        const next = entries.slice(shown, shown + 8); shown += next.length; list.append(...next.map(row));
        more.hidden = shown >= entries.length; more.textContent = '加载更多';
      } catch { more.textContent = '加载失败，重试'; }
      finally { busy = false; more.disabled = false; }
    });
    left.append(h('section', { class: 'fd-card fd-live' },
      h('div', { class: 'fd-card-h' }, h('span', {}, '正在直播'), h('b', {}, String(count))),
      list, more));
  }

  /** 切换只看某个 UP（0 = 全部），同步头像条选中态。固定可见的入口（侧栏布局的头像条、左侧关注列表）点完回到顶部；
   *  经典布局的头像条跟着内容滚，能点到它说明已经在顶部，不用滚。 */
  private selectUp(mid: BiliId, fromFixed: boolean): void {
    // 选单个 UP 时清掉分组（两者都是作者范围筛选，只留一个）
    if (this.group) {
      this.group = '';
      this.syncGroupUI();
      this.setGroupOpen(false);
      this.writeGroupParam();
    }
    this.host = String(this.host) === String(mid) ? 0 : mid;
    if (fromFixed) this.shell.app.scrollTo({ top: 0, behavior: reducedMotion() ? 'instant' : 'smooth' });
    this.strip.querySelectorAll<HTMLElement>('.fd-up').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.mid === String(this.host))));
    void this.reload();
  }

  private renderUps(ups: Up[]): void {
    if (!ups.length) return;
    const mk = (mid: BiliId, name: string, img: Node, fresh = false) => {
      const b = h('button', { class: 'fd-up', type: 'button', title: fresh ? `${name} · 有新动态` : name, 'aria-pressed': String(String(mid) === String(this.host)) }, h('span', { class: 'fd-up-face' }, img), h('span', { class: 'fd-up-name' }, name));
      b.dataset.mid = String(mid);
      if (fresh) b.classList.add('fresh');
      b.addEventListener('click', () => {
        this.selectUp(mid, this.shell.settings.feedLayout === 'sidebar');
        b.classList.remove('fresh');
        if (b.parentElement === row) {
          const item = b.getBoundingClientRect(), bounds = row.getBoundingClientRect();
          row.scrollBy({ left: item.left - bounds.left - (bounds.width - item.width) / 2, behavior: reducedMotion() ? 'instant' : 'smooth' });
        }
      });
      return b;
    };
    // v0.49：不再只取前 30 个（关注多的人翻不到，B 站评论反馈）；可在自己的关注里搜昵称；滚轮横向翻
    const all = mk(0, '全部动态', h('span', { class: 'fd-up-all' }, icon(HEADER_ICONS['动态'].replaceAll('margin-header-moments-clip0', 'margin-feed-moments-clip0'))));
    const row = h('div', { class: 'fd-ups-row' });
    const move = (direction: number) => row.scrollBy({ left: direction * row.clientWidth * .8, behavior: reducedMotion() ? 'instant' : 'smooth' });
    const prev = h('button', { class: 'fd-ups-scroll', type: 'button', 'aria-label': '向左滚动关注列表', onclick: () => move(-1) }, icon(ICONS.back));
    const next = h('button', { class: 'fd-ups-scroll', type: 'button', 'aria-label': '向右滚动关注列表', onclick: () => move(1) }, icon(ICONS.chevronRight));
    const updateScroll = () => {
      prev.disabled = row.scrollLeft <= 1;
      next.disabled = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
    };
    const signal = this.lifetime.signal;
    row.addEventListener('scroll', updateScroll, { passive: true, signal });
    const size = new ResizeObserver(updateScroll);
    size.observe(row);
    const sorted = [...ups].sort((x, y) => Number(y.fresh) - Number(x.fresh));
    const paint = (list: Up[], empty = '') => {
      row.replaceChildren(...list.map((u) => mk(u.mid, u.name, face(u.face, '', 96), u.fresh)));
      if (!list.length && empty) row.append(h('span', { class: 'fd-ups-empty' }, empty));
      row.scrollLeft = 0;
      updateScroll();
    };
    const input = h('input', { class: 'fd-ups-q', type: 'search', placeholder: '搜索', 'aria-label': '在关注里搜 UP 主' }) as HTMLInputElement;
    let qt = 0, seq = 0, me: BiliId = 0;
    const searchCreators = () => {
      clearTimeout(qt);
      const my = ++seq;
      const q = input.value.trim();
      if (!q) { paint(sorted); return; }
      const current = () => my === seq && !signal.aborted;
      qt = window.setTimeout(async () => {
        try {
          if (!me) me = (await account())?.mid ?? 0;
          if (!current()) return;
          const r = me ? await searchFollowing(me, q) : [];
          if (current()) paint(r, '没找到');
        } catch { if (current()) paint([], '搜索失败'); }
      }, 300);
    };
    input.addEventListener('input', searchCreators, { signal });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !input.value) return;
      e.stopPropagation(); input.value = ''; searchCreators();
    }, { signal });
    signal.addEventListener('abort', () => { clearTimeout(qt); size.disconnect(); }, { once: true });
    const search = h('label', { class: 'fd-up fd-ups-search', title: '在关注里搜 UP 主' }, h('span', { class: 'fd-up-all' }, icon(ICONS.search)), input);
    row.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || row.scrollWidth <= row.clientWidth) return;
      const max = row.scrollWidth - row.clientWidth;
      if ((e.deltaY < 0 && row.scrollLeft <= 0) || (e.deltaY > 0 && row.scrollLeft >= max - 1)) return;
      e.preventDefault();
      row.scrollLeft += e.deltaY;
    }, { passive: false });
    paint(sorted);
    this.strip.replaceChildren(all, search, prev, row, next);
  }

  private syncHot(): void {
    if (this.shell.settings.hideHotSearch) {
      this.hotBox?.remove();
      this.hotBox = null;
    } else if (!this.hotBox) void this.renderHot();
  }

  private async renderHot(): Promise<void> {
    const box = h('section', { class: 'fd-card fd-hot' }, h('div', { class: 'fd-card-h' }, h('span', {}, '热搜'), h('b', {}, 'TRENDING')));
    this.hotBox = box;
    this.rightAside.append(box);
    const list = await hotSearch();
    if (this.hotBox !== box || this.lifetime.signal.aborted) return;
    if (!list.length) { box.remove(); this.hotBox = null; return; }
    box.append(h('ol', { class: 'fd-hot-list' }, ...list.slice(0, 10).map((x, i) =>
      h('li', {}, h('a', { href: `https://search.bilibili.com/all?keyword=${encodeURIComponent(x.keyword)}`, ...ext }, h('i', { class: i < 3 ? 'hot' : '' }, String(i + 1).padStart(2, '0')), h('span', {}, x.name))))));
  }

  private writeGroupParam(): void {
    const u = new URL(location.href);
    if (this.group) u.searchParams.set('group', this.group); else u.searchParams.delete('group');
    history.replaceState(null, '', u);
  }

  private groupItem(id: string, name: string, count?: number): HTMLElement {
    const select = h('button', {
      class: 'fd-group-select', type: 'button', role: 'option', 'aria-selected': String(id === this.group),
      onclick: () => { this.setGroup(id); this.setGroupOpen(false); this.groupBtn.focus(); },
    }, h('span', { class: 'fd-group-name' }, name),
      count !== undefined ? h('i', { class: 'fd-group-count' }, String(count)) : null) as HTMLButtonElement;
    select.dataset.group = id;
    // 「全部分组」是固定入口不参与排序，其余分组前面带长按拖动排序柄（占位保持名称对齐）
    const lead = id
      ? this.groupSortHandle(id, name)
      : h('span', { class: 'fd-group-sort-spacer', 'aria-hidden': 'true' });
    return h('div', { class: 'fd-group-item' }, lead, select);
  }

  private renderGroupList(): void {
    // 「重置排序」与分组行同层，排在列表最后一行（拉到底才出现）
    this.groupReset = h('button', { class: 'fd-group-reset', type: 'button', onclick: () => void this.resetGroupOrder() }, '重置排序') as HTMLButtonElement;
    this.groupReset.disabled = this.groupResetting;
    this.groupList.replaceChildren(
      this.groupItem('', '全部分组', this.totalFollowing || undefined),
      ...this.groups.filter(g => g.count > 0).map(g => this.groupItem(g.id, g.name, g.count)),
      this.groupReset);
  }

  /** 分组行前面的排序柄：悬停显形，长按 0.1s 后进入拖动，松手把新顺序存本地（B 站无排序 API） */
  private groupSortHandle(id: string, name: string): HTMLButtonElement {
    const handle = h('button', {
      class: 'fd-group-sort', type: 'button', title: '长按拖动排序', 'aria-label': `长按拖动「${name}」排序`,
    }, icon('<path d="M9.5 6h.01M14.5 6h.01M9.5 12h.01M14.5 12h.01M9.5 18h.01M14.5 18h.01"/>')) as HTMLButtonElement;
    const signal = this.lifetime.signal;
    handle.addEventListener('click', (e: Event) => e.preventDefault(), { signal });
    handle.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || signal.aborted || this.groupResetting) return;
      e.preventDefault();
      const row = handle.closest<HTMLElement>('.fd-group-item');
      if (!row || !row.isConnected) return;
      try { handle.setPointerCapture(e.pointerId); } catch { /* 指针已结束时无妨，move/up 另绑在列表上 */ }
      const pointerId = e.pointerId;
      const { clientX: startX, clientY: startY } = e;
      const prevOrder = this.groups.map(g => g.id);
      let dragging = false;
      // 拖动期间把页面光标钉成抓手：菜单/空隙/页面任意位置都不跳变，结束时还原
      const docEl = this.groupList.ownerDocument.documentElement;
      const prevCursor = docEl.style.cursor;
      let cursorHeld = false;
      const releaseCursor = (): void => {
        if (!cursorHeld) return;
        cursorHeld = false;
        docEl.style.cursor = prevCursor;
      };
      let timer = window.setTimeout(() => {
        timer = 0;
        if (signal.aborted) return;
        dragging = true;
        cursorHeld = true;
        docEl.style.cursor = 'grabbing';
        row.classList.add('fd-group-dragging');
        this.groupList.classList.add('fd-group-sorting');
        // 拖动期间禁用其他分组的排序柄与各行选择按钮，指针划过时不会被它们干扰
        this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-sort').forEach(b => { if (b !== handle) b.disabled = true; });
        this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-select').forEach(b => { b.disabled = true; });
        this.groupReset.disabled = true;
        handle.focus({ preventScroll: true });
      }, GROUP_SORT_LONGPRESS_MS);
      const restore = () => {
        this.groups = orderFeedGroups(this.groups, prevOrder);
        this.renderGroupList();
        this.syncGroupUI();
        const next = [...this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-sort')]
          .find(b => b.closest('.fd-group-item')?.querySelector('.fd-group-select')?.getAttribute('data-group') === id);
        next?.focus({ preventScroll: true });
      };
      let finished = false;
      const finish = (commit: boolean): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        timer = 0;
        this.groupList.removeEventListener('pointermove', onMove);
        this.groupList.removeEventListener('pointerup', onUp);
        this.groupList.removeEventListener('pointercancel', onUp);
        const doc = this.groupList.ownerDocument;
        doc.removeEventListener('pointerup', onUp);
        doc.removeEventListener('pointercancel', onUp);
        handle.removeEventListener('keydown', onKey);
        releaseCursor();
        this.groupList.classList.remove('fd-group-sorting');
        this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-sort').forEach(b => { b.disabled = false; });
        this.groupList.querySelectorAll<HTMLButtonElement>('.fd-group-select').forEach(b => { b.disabled = false; });
        this.groupReset.disabled = false;
        if (!dragging) return;
        // 松手落位紧随的 click 若落在别的行上会被当成选中，先吞掉这一次；
        // 但下一次真实按下即解除武装，免得把随后点的「重置排序」也吞掉
        if (commit) {
          const disarm = (): void => {
            this.groupList.removeEventListener('click', suppress, true);
            this.groupList.removeEventListener('pointerdown', disarm, true);
          };
          const suppress = (ev: Event): void => {
            ev.preventDefault();
            ev.stopPropagation();
            disarm();
          };
          this.groupList.addEventListener('click', suppress, true);
          this.groupList.addEventListener('pointerdown', disarm, true);
          window.setTimeout(disarm, 500);
        }
        row.classList.remove('fd-group-dragging');
        if (!commit || signal.aborted) { restore(); return; }
        const visible = [...this.groupList.querySelectorAll<HTMLElement>('.fd-group-select')]
          .map(b => b.dataset.group ?? '').filter(Boolean);
        const merged = [...visible, ...prevOrder.filter(x => !visible.includes(x))];
        if (merged.join() === prevOrder.join()) return;
        const prevGroups = this.groups;
        this.groups = orderFeedGroups(this.groups, merged);
        void saveSettings({ feedGroupOrder: merged }).catch(() => {
          if (signal.aborted) return;
          this.groups = prevGroups;
          this.renderGroupList();
          this.syncGroupUI();
          toast(this.shell.app, '分组排序保存失败，已还原');
        });
      };
      const onMove = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId || signal.aborted) return;
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > GROUP_SORT_CANCEL_PX) finish(false);
          return;
        }
        // 指针越过哪行的中点就插到哪行前面（「全部分组」固定在顶不参与）
        const rows = [...this.groupList.querySelectorAll<HTMLElement>('.fd-group-item')]
          .filter(r => r !== row && (r.querySelector('.fd-group-select')?.getAttribute('data-group') ?? '') !== '');
        for (const r of rows) {
          const rect = r.getBoundingClientRect();
          if (ev.clientY < rect.top + rect.height / 2) { this.groupList.insertBefore(row, r); return; }
        }
        if (rows.length) this.groupList.insertBefore(row, this.groupReset.isConnected ? this.groupReset : null);
      };
      const onUp = (ev: PointerEvent): void => {
        if (ev.pointerId === pointerId) finish(ev.type === 'pointerup');
      };
      const onKey = (ev: KeyboardEvent): void => {
        if (ev.key !== 'Escape' || !dragging) return;
        // 只取消拖动并还原顺序，不连带把菜单关掉
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };
      // move/up 绑在列表上（柄的指针捕获失败时移出柄范围也收得到），文档再兜底一次松手
      this.groupList.addEventListener('pointermove', onMove);
      this.groupList.addEventListener('pointerup', onUp);
      this.groupList.addEventListener('pointercancel', onUp);
      const doc = this.groupList.ownerDocument;
      doc.addEventListener('pointerup', onUp);
      doc.addEventListener('pointercancel', onUp);
      handle.addEventListener('keydown', onKey);
      signal.addEventListener('abort', () => finish(false), { once: true });
    }, { signal });
    return handle;
  }

  /** 底部「重置排序」：按 B 站原序重拉分组并清掉本地顺序；期间锁住排序柄防并发 */
  private async resetGroupOrder(): Promise<void> {
    if (this.groupResetting || this.groupReset.disabled || this.lifetime.signal.aborted) return;
    if (this.groupsPromise && !this.groupsLoaded) return;
    this.groupResetting = true;
    this.groupReset.disabled = true;
    const prevGroups = this.groups;
    try {
      const fetched = await followGroups(this.lifetime.signal);
      if (this.lifetime.signal.aborted) return;
      this.groups = fetched;
      this.groupsLoaded = true;
      this.groupsPromise = Promise.resolve();
      this.renderGroupList();
      this.syncGroupUI();
      await saveSettings({ feedGroupOrder: [] });
    } catch {
      if (!this.lifetime.signal.aborted) {
        this.groups = prevGroups;
        this.renderGroupList();
        this.syncGroupUI();
        toast(this.shell.app, '重置分组排序失败，请重试');
      }
    } finally {
      this.groupResetting = false;
      this.groupReset.disabled = this.lifetime.signal.aborted;
    }
  }

  /** 记住当前分组选择，下次进动态页恢复（URL ?group= 仍优先） */
  private rememberGroup(id: string): void {
    if (this.shell.settings.feedGroupLast === id) return;
    void saveSettings({ feedGroupLast: id }).catch(() => {
      if (!this.lifetime.signal.aborted) toast(this.shell.app, '记住分组失败，请重试');
    });
  }

  private syncGroupUI(): void {
    const g = this.groups.find(x => x.id === this.group);
    this.groupLabel.textContent = this.group && g ? g.name : '全部分组';
    this.groupList.querySelectorAll<HTMLElement>('[data-group]').forEach(el => el.setAttribute('aria-selected', String(el.dataset.group === this.group)));
  }

  private setGroupOpen(open: boolean): void {
    this.groupMenu.hidden = !open;
    this.groupBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      if (!this.groupsLoaded) {
        this.groupList.textContent = '正在读取分组…';
        void this.loadGroups().then(() => {
          if (this.groupsLoaded && !this.groupMenu.hidden && !this.lifetime.signal.aborted) this.setGroupOpen(true);
        });
        return;
      }
      const sel = this.groupList.querySelector<HTMLElement>('[aria-selected="true"]');
      // 只滚动列表本身（不用 scrollIntoView，免得连带页面一起跳）
      sel?.focus({ preventScroll: true });
      if (sel) this.groupList.scrollTop = Math.max(0, sel.offsetTop - this.groupList.clientHeight / 2 + sel.clientHeight / 2);
    }
  }

  /** 切换关注分组（单选；与头像条单选 UP 互斥） */
  private setGroup(id: string): void {
    if (id === this.group) return;
    this.group = id;
    this.rememberGroup(id);
    this.host = 0;
    this.strip.querySelectorAll<HTMLElement>('.fd-up').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.mid === '0')));
    this.syncGroupUI();
    this.writeGroupParam();
    this.reload();
  }

  /** 拉分组列表填下拉；URL 里的分组若已失效（不存在或空分组）自动清回全部。成员名单不预拉，选中时才拉。 */
  private loadGroups(): Promise<void> {
    if (this.groupsLoaded) return Promise.resolve();
    this.groupsPromise ??= (async () => {
      let ok = false;
      try {
        const fetched = this.shell.settings.feedGroupFilter ? await followGroups(this.lifetime.signal) : [];
        this.groups = orderFeedGroups(fetched, this.shell.settings.feedGroupOrder);
        this.groupsLoaded = true;
        ok = true;
      } catch { this.groups = []; this.groupsPromise = null; }
      if (this.lifetime.signal.aborted) return;
      this.renderGroupList();
      // 拉取失败不算「分组失效」：保留 URL 参数，load() 里的成员拉取会报错并可重试
      if (ok && this.group && !this.groups.some(g => g.id === this.group && g.count > 0)) {
        const stale = this.group;
        this.group = '';
        this.writeGroupParam();
        // 记住的分组已不存在时一并清掉记忆，免得下次进页又被它选中
        if (this.shell.settings.feedGroupLast === stale) this.rememberGroup('');
      }
      this.syncGroupUI();
      if (!ok) this.groupList.replaceChildren(h('button', { type: 'button', class: 'fd-group-select fd-group-retry', onclick: () => this.setGroupOpen(true) }, '加载失败，点击重试'), this.groupReset);
    })();
    return this.groupsPromise;
  }

  /** 当前分组成员 mid 集合；懒加载 + 本页缓存，失败清缓存以便重试 */
  private groupMembers(): Promise<Set<string>> {
    const g = this.groups.find(x => x.id === this.group);
    if (!g) return Promise.reject(new Error('分组不存在'));
    let p = this.groupCache.get(g.id);
    if (!p) {
      const request = new AbortController();
      this.groupRequest = request;
      p = followGroupMembers(g, request.signal).then(m => new Set(m));
      p.catch(() => {
        if (this.groupCache.get(g.id) === p) this.groupCache.delete(g.id);
      }).finally(() => {
        if (this.groupRequest === request) this.groupRequest = undefined;
      });
      this.groupCache.set(g.id, p);
    }
    return p;
  }

  private setType(t: FeedTab): void {
    if (t === this.type) return;
    this.type = t;
    this.tabs.querySelectorAll<HTMLElement>('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
    const u = new URL(location.href);
    if (t === 'all') u.searchParams.delete('tab'); else u.searchParams.set('tab', t);
    history.replaceState(null, '', u);
    this.reload();
  }

  private reload(): void {
    if (this.lifetime.signal.aborted) return;
    this.gen++;
    this.updateRequest?.abort();
    this.updateRequest = null;
    this.baseline = '';
    this.setPending(0);
    this.groupRequest?.abort();
    if (this.groupRequest) this.groupCache.clear();
    this.seen.clear(); this.emptyPages = 0; this.offset = ''; this.done = false; this.loading = false;
    this.list.replaceChildren();
    this.status.textContent = '';
    this.load();
  }

  private async load(): Promise<void> {
    if (this.lifetime.signal.aborted || this.loading || this.done || this.status.firstElementChild) return;
    this.loading = true;
    const gen = this.gen;
    const sk = Array.from({ length: this.offset ? 1 : 3 }, () => h('article', { class: 'dy sk' }, h('div', { class: 'line short' }), h('div', { class: 'line' }), h('div', { class: 'line' })));
    this.list.append(...sk);
    let autoContinue = false;
    try {
      // 复用原有动态流，转发按外层作者筛选。
      let groupMembers: Set<string> | null = null;
      if (this.group && !this.groupsLoaded) {
        await this.loadGroups();
        if (gen !== this.gen) return;
        if (!this.groupsLoaded) throw new Error('暂时无法读取关注分组');
      }
      if (this.group) {
        groupMembers = await this.groupMembers();
        if (gen !== this.gen) return;
      }
      const clientFilter = this.type === 'posts' || (!!this.host && this.type !== 'all') || !!this.group;
      const requestType: FeedType = this.host || this.type === 'posts' ? 'all' : this.type;
      const r = await followFeed(requestType, this.offset, this.host, this.lifetime.signal);
      if (gen !== this.gen) return;
      if (!this.offset && !this.host && r.baseline) this.baseline = r.baseline;
      // 动态里转发的视频也按标签过滤：先预热标签，再编译保留条件
      const items = clientFilter ? r.list.filter(d => matchesTab(d, this.type) && (!groupMembers || groupMembers.has(String(d.mid)))) : r.list;
      await this.shell.filter.prepare(items.map((d) => d.video?.bvid));
      if (gen !== this.gen) return;
      sk.forEach((n) => n.remove());
      const keep = compileDynFilter(this.shell.settings.filters, cachedTags);
      const shown = items.filter(d => (!d.id || !this.seen.has(d.id)) && keep(d)
        && this.shell.filter.allows(targetOfDyn(d)));
      shown.forEach((d) => {
        if (d.id && this.seen.has(d.id)) return;
        this.list.append(dynCard(d, false, true));
        if (d.id) this.seen.add(d.id);
      });
      this.done = !r.more || !r.offset || r.offset === this.offset;
      this.offset = r.offset;
      this.emptyPages = shown.length ? 0 : this.emptyPages + 1;
      if (!shown.length && !this.done && (clientFilter || this.emptyPages >= 3)) {
        // 分组空页先自动连翻到上限再停，避免小分组要点很多次按钮
        if (this.group && this.emptyPages < GROUP_AUTO_PAGES) autoContinue = true;
        else {
          const label = this.group ? `继续查找${this.groups.find(g => g.id === this.group)?.name ?? '分组'}` : clientFilter ? `继续查找${TAB_LABEL[this.type]}` : '继续加载';
          this.status.replaceChildren(h('button', { type: 'button', class: 'ghost', onclick: () => { this.emptyPages = 0; this.status.replaceChildren(); void this.load(); } }, label));
          return;
        }
      }
      if (this.done && !this.list.children.length) this.list.append(h('div', { class: 'ms-empty' }, h('p', {}, this.group ? '这个分组里还没有动态' : '这里还空着')));
      else if (this.done) this.status.textContent = '— 到底了 —';
    } catch (e) {
      if (gen !== this.gen) return;
      sk.forEach((n) => n.remove());
      this.status.replaceChildren(`加载失败：${(e as Error).message} `,
        h('button', { type: 'button', class: 'ghost', onclick: () => {
          this.status.replaceChildren(); void this.load();
        } }, '重试'));
    } finally {
      if (gen === this.gen) this.loading = false;
    }
    if (gen === this.gen && autoContinue) { void this.load(); return; }
    if (gen === this.gen) {
      cancelAnimationFrame(this.fillFrame);
      this.fillFrame = requestAnimationFrame(() => { if (gen === this.gen) this.fill(); });
    }
  }

  /** 哨兵加载完仍在视口附近时 IntersectionObserver 不会再触发，按剩余高度补查 */
  private fill(): void {
    if (this.done || this.loading) return;
    const a = this.shell.app;
    if (a.scrollHeight - a.scrollTop - a.clientHeight < 1400) this.load();
  }
}
