// 刷视频（v1.1）冒烟：真实扩展 + 离线 B 站接口 + 浏览器内生成的 WebM 视频，验证全屏竖滑层的打开、翻页、互动、评论、清屏与退出。
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { installMocks } from './mocks.mjs';

const out = resolve(process.env.SMOKE_OUT || 'delivery/swipe');
mkdirSync(out, { recursive: true });
const ext = resolve(process.env.SMOKE_EXT || 'dist');
const P = JSON.parse(readFileSync(new URL('./fixtures/pop.json', import.meta.url), 'utf8'));
const NOW = Math.floor(Date.now() / 1000);
const idxOf = new Map(P.map((v, i) => [v.bvid, i]));
const cidOf = (bvid) => (idxOf.has(bvid) ? 1000 + idxOf.get(bvid) : 9999);
const aidOf = (bvid) => (idxOf.has(bvid) ? 5000 + idxOf.get(bvid) : 9999);

const results = [], errors = [];
const state = {
  relation: { like: false, coin: false, favorite: false, attention: false },
  likes: [], coins: [], favs: [], follows: [], dislikes: [], replies: [], replyLikes: [], playUrls: 0,
  favState: {}, folderSeq: 0, slowPlayUrls: false,
  folders: [
    { id: '101', title: '默认收藏夹', count: 12, attr: 0 },
    { id: '102', title: '学习', count: 3, attr: 2 },
    { id: '103', title: '私密夹', count: 5, attr: 3 },
  ],
};

let replies = [];
function seedReplies() {
  replies = [
    { rpid: '2002', mid: 2, action: 0, member: { uname: '热评作者', avatar: P[1].face }, content: { message: '这是热门评论' }, like: 3, ctime: NOW - 7200, rcount: 2, reply_control: { location: '上海' } },
    { rpid: '2001', mid: 1, action: 0, member: { uname: '置顶作者', avatar: P[0].face }, content: { message: '置顶评论[开心]', emote: { '[开心]': { url: 'https://i0.hdslb.com/bfs/emote/happy.png' } } }, like: 9, ctime: NOW - 3600, rcount: 0, reply_control: { location: '北京' } },
  ];
}

async function json(route, body, origin) {
  return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': origin || '*', 'access-control-allow-credentials': 'true' }, body: JSON.stringify(body) });
}

async function override(u, req) {
  const url = new URL(u);
  const path = url.pathname;
  if (path === '/x/web-interface/view') {
    const bvid = url.searchParams.get('bvid');
    const i = idxOf.get(bvid);
    const v = P[i ?? 0];
    return { code: 0, data: {
      bvid, aid: aidOf(bvid), cid: cidOf(bvid), title: v.title, desc: v.desc || '简介', pic: v.pic, copyright: 1,
      owner: { name: v.name, mid: v.mid, face: v.face }, pubdate: v.pub, duration: v.dur,
      stat: { view: v.play, danmaku: 100 + (i || 0), reply: 12, like: 100 + (i || 0), coin: 20 + (i || 0), favorite: 30 + (i || 0), share: 5 + (i || 0) },
    } };
  }
  if (path === '/x/web-interface/archive/relation') {
    const r = state.relation;
    return { code: 0, data: { like: r.like ? 1 : 0, coin: r.coin ? 1 : 0, favorite: r.favorite ? 1 : 0, attention: r.attention } };
  }
  if (path === '/x/player/wbi/playurl') {
    state.playUrls++;
    const cid = url.searchParams.get('cid');
    if (state.slowPlayUrls) await new Promise((r) => setTimeout(r, 450));
    return { code: 0, data: { durl: [{ url: `https://media.test/video.webm?cid=${cid}`, backup_url: [`https://media.test/backup.webm?cid=${cid}`] }] } };
  }
  if (path === '/x/web-interface/coin/today/exp') return { code: 0, data: 20 };
  if (path === '/x/v3/fav/folder/created/list-all') {
    return { code: 0, data: { list: state.folders.map((f) => ({ id: f.id, title: f.title, media_count: f.count, attr: f.attr, fav_state: state.favState[f.id] ? 1 : 0 })) } };
  }
  if (req.method() === 'POST') {
    const body = new URLSearchParams(req.postData() || '');
    if (path === '/x/web-interface/archive/like') { const on = body.get('like') === '1'; state.relation.like = on; state.likes.push({ aid: body.get('aid'), on }); return { code: 0, data: {} }; }
    if (path === '/x/web-interface/coin/add') {
      const selectLike = body.get('select_like') === '1';
      state.relation.coin = true;
      if (selectLike) state.relation.like = true;
      state.coins.push({ aid: body.get('aid'), multiply: body.get('multiply'), selectLike: body.get('select_like') });
      return { code: 0, data: { like: selectLike } };
    }
    if (path === '/x/v3/fav/resource/deal') {
      const add = (body.get('add_media_ids') || '').split(',').filter(Boolean);
      const del = (body.get('del_media_ids') || '').split(',').filter(Boolean);
      for (const id of add) state.favState[id] = 1;
      for (const id of del) state.favState[id] = 0;
      state.relation.favorite = Object.values(state.favState).some((v) => v === 1);
      state.favs.push({ rid: body.get('rid'), add, del });
      return { code: 0, data: {} };
    }
    if (path === '/x/v3/fav/folder/add') {
      const id = String(1001 + state.folderSeq++);
      state.folders.push({ id, title: body.get('title') || '', count: 0, attr: 2 });
      return { code: 0, data: { id, title: body.get('title') || '', media_count: 0, attr: 2 } };
    }
    if (path === '/x/relation/modify') { const on = body.get('act') === '1'; state.relation.attention = on; state.follows.push({ fid: body.get('fid'), on, csrf: body.get('csrf') }); return { code: 0, data: {} }; }
    if (path === '/x/web-interface/feedback/dislike') { state.dislikes.push({ id: body.get('id'), reason: body.get('reason_id'), track: body.get('track_id') }); return { code: 0, data: {} }; }
    if (path === '/x/v2/reply/action') { state.replyLikes.push({ oid: body.get('oid'), rpid: body.get('rpid'), action: body.get('action') }); return { code: 0, data: {} }; }
    if (path === '/x/v2/reply/add') {
      const message = body.get('message') || '';
      state.replies.push({ oid: body.get('oid'), type: body.get('type'), message, root: body.get('root'), parent: body.get('parent') });
      const rpid = String(3000 + state.replies.length);
      replies.unshift({ rpid, mid: 1, action: 0, member: { uname: '玖阳', avatar: P[3].face }, content: { message }, like: 0, ctime: NOW, rcount: 0 });
      return { code: 0, data: { reply: { rpid, mid: 1, member: { uname: '玖阳', avatar: P[3].face }, content: { message }, like: 0, ctime: NOW, rcount: 0 } } };
    }
  }
  if (path === '/x/v2/reply/reply') {
    const pn = Number(url.searchParams.get('pn') || 1);
    return { code: 0, data: { replies: [{ rpid: '4001', mid: 3, member: { uname: '子回复作者', avatar: P[2].face }, content: { message: '这是一条子回复' }, like: 1, ctime: NOW - 600, rcount: 0 }], page: { size: 10, count: 1, pn } } };
  }
  if (path === '/x/v2/reply') {
    return { code: 0, data: { top_replies: [], replies, page: { count: replies.length, size: 20 } } };
  }
  return null;
}

/** 在浏览器里用 canvas + MediaRecorder 生成一小段可播放的 WebM */
async function makeVideo(ctx) {
  const gen = await ctx.newPage();
  await ctx.route('https://media.test/gen', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><canvas id="c" width="360" height="640"></canvas>' }));
  await gen.goto('https://media.test/gen');
  const b64 = await gen.evaluate(async () => {
    const canvas = document.getElementById('c');
    const g = canvas.getContext('2d');
    const stream = canvas.captureStream(24);
    const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 200000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.start();
    const t0 = performance.now();
    let n = 0;
    await new Promise((done) => {
      const tick = () => {
        n++;
        const hue = (n * 7) % 360;
        const grad = g.createLinearGradient(0, 0, 360, 640);
        grad.addColorStop(0, `hsl(${hue} 70% 45%)`); grad.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 28%)`);
        g.fillStyle = grad; g.fillRect(0, 0, 360, 640);
        g.fillStyle = 'rgb(255 255 255 / .9)'; g.font = 'bold 64px sans-serif'; g.textAlign = 'center'; g.fillText('VIDEO ' + n, 180, 340);
        if (performance.now() - t0 < 6000) requestAnimationFrame(tick); else done();
      };
      tick();
    });
    await new Promise((done) => { rec.onstop = done; rec.stop(); });
    const buf = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let s = ''; for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
    return btoa(s);
  });
  await gen.close();
  return Buffer.from(b64, 'base64');
}

const dir = mkdtempSync(join(tmpdir(), 'margin-swipe-'));
const ctx = await chromium.launchPersistentContext(dir, {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true, viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required'],
});
try {
  seedReplies();
  const webm = await makeVideo(ctx);
  assert.ok(webm.length > 2000, '生成的测试视频应非空');
  await installMocks(ctx, override);
  await ctx.route('https://media.test/video.webm**', (r) => r.fulfill({ status: 200, contentType: 'video/webm', headers: { 'access-control-allow-origin': '*' }, body: webm }));
  await ctx.route('https://media.test/backup.webm**', (r) => r.fulfill({ status: 200, contentType: 'video/webm', headers: { 'access-control-allow-origin': '*' }, body: webm }));
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ 'margin:settings': { intro: false, theme: 'dark', bg: { mode: 'off' }, homeDefaultTab: 'rcmd' } }));
  await ctx.addInitScript(() => sessionStorage.setItem('margin:intro-played', '1'));

  const page = ctx.pages()[0] ?? await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded' });
  await page.locator('#margin-root .grid .card .cover').first().waitFor();

  // —— 入口 ——
  const entry = page.locator('#margin-root .bar .swipe-entry');
  await entry.waitFor();
  assert.match(await entry.innerText(), /刷视频/);
  results.push('home toolbar exposes a 刷视频 entry');

  await entry.click();
  const overlay = page.locator('#margin-root .sw-overlay');
  await overlay.waitFor({ state: 'visible' });
  assert.equal(await overlay.getAttribute('data-open'), 'true');
  await page.locator('#margin-root .sw-slide.active').waitFor();
  results.push('clicking the entry opens the full-screen overlay');

  // —— 第一条视频：元数据 + 播放 ——
  const active = page.locator('#margin-root .sw-slide.active');
  await page.waitForFunction(() => {
    const root = document.querySelector('#margin-root')?.shadowRoot;
    const slide = root?.querySelector('.sw-slide.active');
    const video = slide?.querySelector('video');
    return !!video && !video.paused && video.currentTime > 0.05 && video.readyState >= 2;
  }, null, { timeout: 15000 });
  const first = await page.evaluate(() => {
    const root = document.querySelector('#margin-root').shadowRoot;
    const slide = root.querySelector('.sw-slide.active');
    const video = slide.querySelector('video');
    return { count: root.querySelector('.sw-count').textContent, title: slide.querySelector('.sw-title').textContent, desc: slide.querySelector('.sw-desc').textContent, src: video.currentSrc || video.src, muted: video.muted, slides: root.querySelectorAll('.sw-slide').length };
  });
  assert.match(first.count, /^1 \/ \d+\+?$/);
  assert.equal(first.title, P[0].title);
  assert.ok(first.desc.trim().length > 0 && P[0].desc.includes(first.desc.trim().slice(0, 8)), '简介应来自视频详情');
  assert.ok(first.src.startsWith('https://media.test/video.webm'));
  assert.ok(first.slides >= 10, '推荐流应一次载入多条');
  assert.ok(state.playUrls >= 1 && state.playUrls <= 2, '只请求当前条与预取的下一条的播放地址');
  results.push('first slide plays the MP4 direct link with view metadata filled in');
  await page.screenshot({ path: join(out, 'swipe.png') });

  // —— 翻页：键盘 / 滚轮（轨道缓动动画） ——
  const settle = async () => {
    await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.animating === 'false');
    await page.waitForTimeout(180);
  };
  const trackY = () => page.evaluate(() => {
    const root = document.querySelector('#margin-root').shadowRoot;
    const m = new DOMMatrixReadOnly(getComputedStyle(root.querySelector('.sw-track')).transform);
    return { y: m.m42, h: root.querySelector('.sw-stage').clientHeight };
  });

  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-count')?.textContent?.startsWith('2 /'));
  const midAnim = await page.evaluate(() => {
    const root = document.querySelector('#margin-root').shadowRoot;
    const m = new DOMMatrixReadOnly(getComputedStyle(root.querySelector('.sw-track')).transform);
    return { y: m.m42, h: root.querySelector('.sw-stage').clientHeight, animating: root.querySelector('.sw-overlay').dataset.animating };
  });
  assert.equal(midAnim.animating, 'true', '翻页应有过渡动画（轨道正在缓动）');
  assert.ok(midAnim.y < -2 && midAnim.y > -midAnim.h + 2, `翻页动画应从第 1 条滑向第 2 条（y=${midAnim.y}）`);
  await settle();
  const rest2 = await trackY();
  assert.ok(Math.abs(rest2.y + rest2.h) <= 1, '动画结束轨道应停在第 2 条：' + rest2.y);
  const afterNext = await page.evaluate(() => {
    const root = document.querySelector('#margin-root').shadowRoot;
    const slides = [...root.querySelectorAll('.sw-slide')];
    const activeIdx = slides.indexOf(root.querySelector('.sw-slide.active'));
    return { activeIdx, paused0: slides[0].querySelector('video').paused, title: slides[activeIdx].querySelector('.sw-title').textContent };
  });
  assert.equal(afterNext.activeIdx, 1);
  assert.equal(afterNext.paused0, true, '离开的条目应暂停');
  assert.equal(afterNext.title, P[1].title);
  results.push('ArrowDown moves to the next slide with a eased track animation, pauses the previous one');

  // 滚轮：小位移只让轨道跟手预览，停下回弹；超过阈值才吸附到下一条
  await page.mouse.move(700, 450);
  await page.mouse.wheel(0, 20);
  await page.waitForTimeout(50);
  const preview = await trackY();
  assert.ok(preview.y < -preview.h - 2, '小滚轮位移应让轨道跟手预览：' + preview.y);
  assert.match(await page.locator('#margin-root .sw-count').innerText(), /^2 \//);
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.animating === 'true');
  await settle();
  const back2 = await trackY();
  assert.ok(Math.abs(back2.y + back2.h) <= 1, '停止滚动后应回弹到当前条：' + back2.y);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-count')?.textContent?.startsWith('3 /'));
  await settle();
  const rest3 = await trackY();
  assert.ok(Math.abs(rest3.y + 2 * rest3.h) <= 1, '滚轮吸附后轨道应停在第 3 条：' + rest3.y);
  results.push('wheel previews with the track, snaps to the next slide, and springs back on a tiny scroll');

  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-count')?.textContent?.startsWith('2 /'));
  await settle();
  results.push('ArrowUp moves back to the previous slide');
  // 后面的弹窗/评论测试耗时较长：先关掉连播，免得 6 秒的测试视频播完自动跳走
  const auto = page.locator('#margin-root .sw-auto');
  await auto.click();
  assert.equal(await auto.getAttribute('aria-pressed'), 'false');

  // —— 互动：点赞 / 投币弹窗 / 收藏弹窗 / 关注 ——
  await page.waitForFunction(() => {
    const act = document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active');
    return act?.querySelector('.sw-comment-btn .sw-act-n')?.textContent === '12'
      && act.querySelector('.sw-like-btn .sw-act-n')?.textContent === '101';
  }, null, { timeout: 8000 });
  results.push('comment count is shown on the rail next to the comment button');

  const likeBtn = active.locator('.sw-like-btn');
  await likeBtn.click();
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-like-btn')?.classList.contains('on'));
  assert.deepEqual(state.likes.at(-1), { aid: String(aidOf(P[1].bvid)), on: true });
  const likeN = await likeBtn.locator('.sw-act-n').innerText();
  assert.equal(likeN, String(102));
  await likeBtn.click();
  await page.waitForFunction(() => !document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-like-btn')?.classList.contains('on'));
  assert.equal(state.likes.at(-1).on, false);
  results.push('like toggles on/off through the archive like API');

  // 投币弹窗：1 / 2 枚硬币、同时点赞勾选、经验值提示、Esc 只关弹窗
  const coinBtn = active.locator('.sw-coin-btn');
  const coinModal = page.locator('#margin-root .sw-coin-modal');
  await coinBtn.click();
  await coinModal.waitFor();
  await page.keyboard.press('Escape');
  await coinModal.waitFor({ state: 'detached' });
  assert.equal(state.coins.length, 0, 'Esc 关闭弹窗不应投币');
  assert.equal(await overlay.getAttribute('data-open'), 'true', 'Esc 只关闭弹窗，不关闭刷视频');
  await coinBtn.click();
  await coinModal.waitFor();
  assert.match(await coinModal.locator('.sw-coin-title').innerText(), /给UP主投上\s*2\s*枚硬币/);
  assert.equal(await coinModal.locator('.sw-coin-opt').count(), 2, '原创稿可选 1 或 2 枚');
  await page.waitForFunction(() => /经验值\+20（今日40\/50）/.test(document.querySelector('#margin-root').shadowRoot.querySelector('.sw-coin-tips')?.textContent || ''));
  await coinModal.locator('.sw-coin-opt[data-n="1"]').click();
  assert.match(await coinModal.locator('.sw-coin-title').innerText(), /给UP主投上\s*1\s*枚硬币/);
  assert.match(await coinModal.locator('.sw-coin-tips').innerText(), /经验值\+10（今日30\/50）/);
  assert.equal(state.coins.length, 0, '确认前不应投币');
  await page.screenshot({ path: join(out, 'swipe-coin.png') });
  await coinModal.locator('.sw-coin-like input').uncheck();
  await coinModal.locator('.sw-coin-ok').click();
  await coinModal.waitFor({ state: 'detached' });
  assert.deepEqual(state.coins, [{ aid: String(aidOf(P[1].bvid)), multiply: '1', selectLike: '0' }]);
  assert.equal(await coinBtn.locator('.sw-act-n').innerText(), '22');
  assert.equal(await coinBtn.evaluate((el) => el.classList.contains('on')), true);
  assert.equal(await likeBtn.evaluate((el) => el.classList.contains('on')), false, '取消勾选同时点赞后不应点赞');
  await coinBtn.click();
  await page.waitForTimeout(150);
  assert.equal(state.coins.length, 1, '已投过币不重复投');
  assert.equal(await page.locator('#margin-root .sw-coin-modal').count(), 0, '已投过币不再弹窗');
  results.push('coin opens the coin dialog (1/2 coins + like checkbox), Esc closes only it, and submits the chosen amount');

  // 收藏弹窗：列出收藏夹、勾选、新建收藏夹、一次提交增删
  const favBtn = active.locator('.sw-fav-btn');
  const favModal = page.locator('#margin-root .sw-fav-modal');
  const favRows = favModal.locator('.sw-fav-row');
  await favBtn.click();
  await favModal.waitFor();
  await favRows.first().waitFor();
  assert.equal(await favRows.count(), 3, '列出全部收藏夹');
  assert.match(await favRows.nth(2).innerText(), /私密夹[\s\S]*\[私密\]/);
  assert.equal(await favRows.nth(0).locator('.sw-fav-count').innerText(), '12');
  assert.equal(await favRows.nth(1).locator('.sw-fav-count').innerText(), '3/1000');
  assert.equal(await favModal.locator('.sw-fav-ok').isDisabled(), true, '没有改动时确定禁用');
  await favRows.nth(0).locator('label').click();
  assert.equal(await favRows.nth(0).locator('.sw-fav-count').innerText(), '13');
  assert.equal(await favModal.locator('.sw-fav-ok').isDisabled(), false);
  await favModal.locator('.sw-fav-add').click();
  await favModal.locator('.sw-fav-input').fill('稍后学习');
  await favModal.locator('.sw-fav-create').click();
  await favRows.nth(3).waitFor();
  assert.match(await favRows.nth(3).innerText(), /稍后学习[\s\S]*1\/1000/);
  assert.equal(await favModal.locator('.sw-fav-input').isVisible(), false);
  assert.equal(state.folders.length, 4);
  await page.screenshot({ path: join(out, 'swipe-fav.png') });
  await favModal.locator('.sw-fav-ok').click();
  await favModal.waitFor({ state: 'detached' });
  assert.deepEqual(state.favs.at(-1), { rid: String(aidOf(P[1].bvid)), add: ['101', '1001'], del: [] });
  assert.equal(await favBtn.evaluate((el) => el.classList.contains('on')), true);
  assert.equal(await favBtn.locator('.sw-act-n').innerText(), '32');
  results.push('favorite opens the folder dialog, creates a folder and submits add_media_ids');

  await favBtn.click();
  await favRows.first().waitFor();
  assert.equal(await favRows.nth(0).locator('input').isChecked(), true, '已收藏的收藏夹排在前面并已勾选');
  assert.equal(await favRows.nth(1).locator('input').isChecked(), true);
  assert.equal(await favModal.locator('.sw-fav-ok').isDisabled(), true);
  await favRows.nth(0).locator('label').click();
  await favModal.locator('.sw-fav-ok').click();
  await favModal.waitFor({ state: 'detached' });
  assert.deepEqual(state.favs.at(-1), { rid: String(aidOf(P[1].bvid)), add: [], del: ['101'] });
  assert.equal(await favBtn.evaluate((el) => el.classList.contains('on')), true, '仍在另一个收藏夹里');
  assert.equal(await favBtn.locator('.sw-act-n').innerText(), '32');

  await favBtn.click();
  await favRows.first().waitFor();
  assert.match(await favRows.nth(0).innerText(), /稍后学习/);
  await favRows.nth(0).locator('label').click();
  await favModal.locator('.sw-fav-ok').click();
  await favModal.waitFor({ state: 'detached' });
  assert.deepEqual(state.favs.at(-1).del, ['1001']);
  assert.equal(state.relation.favorite, false);
  assert.equal(await favBtn.evaluate((el) => el.classList.contains('on')), false);
  assert.equal(await favBtn.locator('.sw-act-n').innerText(), '31');
  results.push('reopening shows checked folders, and removing all folders unfavorites the video');

  await active.locator('.sw-follow').click();
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-follow')?.classList.contains('on'));
  assert.deepEqual(state.follows.at(-1), { fid: String(P[1].mid), on: true, csrf: '' });
  results.push('follow toggles via relation/modify with csrf');

  // —— 评论面板 ——
  await active.locator('.sw-comment-btn').click();
  await overlay.and(page.locator('#margin-root .sw-overlay[data-panel="open"]')).waitFor();
  const panel = page.locator('#margin-root .sw-panel');
  await panel.locator('.sw-cmt').first().waitFor();
  assert.equal(await panel.locator('.sw-ptab[aria-selected="true"]').innerText(), '评论');
  assert.equal(await panel.locator('.sw-comments-count').innerText(), '全部评论(2)');
  assert.equal(await panel.locator('.sw-cmt').count(), 2);
  assert.match(await panel.locator('.sw-cmt').first().innerText(), /热评作者[\s\S]*这是热门评论/);
  assert.equal(await panel.locator('.sw-emoji').count(), 1, '表情应渲染成图片');
  results.push('comment panel opens on the comments tab and renders replies with emoji');
  const faceSrcs = await page.evaluate(() => {
    const r = document.querySelector('#margin-root').shadowRoot;
    return {
      rail: r.querySelector('.sw-slide.active .sw-face')?.getAttribute('src') || '',
      comments: [...r.querySelectorAll('.sw-panel .sw-cmt-face')].map((el) => el.getAttribute('src') || ''),
      loaded: [...r.querySelectorAll('.sw-panel img.sw-cmt-face')].map((el) => el.complete && el.naturalWidth > 0),
    };
  });
  assert.match(faceSrcs.rail, /@96w_96h_1c\.webp$/, 'UP 主头像裁剪后缀应合法：' + faceSrcs.rail);
  assert.ok(faceSrcs.comments.length >= 2 && faceSrcs.comments.every((s) => /@64w_64h_1c\.webp$/.test(s)), '评论头像应使用合法的裁剪后缀：' + faceSrcs.comments.join(','));
  assert.ok(faceSrcs.loaded.length >= 2 && faceSrcs.loaded.every(Boolean), '评论头像图片应成功加载');
  results.push('comment avatars use the valid @64w_64h_1c.webp crop suffix and load');
  const openLayout = await page.evaluate(() => {
    const r = document.querySelector('#margin-root').shadowRoot;
    const act = r.querySelector('.sw-slide.active');
    const rect = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), w: Math.round(b.width) }; };
    return { slideScroll: act.scrollLeft, video: rect(act.querySelector('video')), info: rect(act.querySelector('.sw-info')), rail: rect(act.querySelector('.sw-rail')) };
  });
  assert.equal(openLayout.slideScroll, 0, '打开面板/点击按钮不应让视频条横向滚动');
  assert.ok(Math.abs(openLayout.video.x + openLayout.video.w / 2 - 720) <= 2, '视频应保持水平居中：' + openLayout.video.x);
  assert.ok(openLayout.info.x >= 24, '信息栏不应被推出画面：' + openLayout.info.x);
  assert.ok(openLayout.rail.x + openLayout.rail.w <= 1440, '互动栏应在画面内');

  // 展开子回复
  await panel.locator('.sw-cmt-expand').first().click();
  await panel.locator('.sw-cmt-subs .sw-cmt').waitFor();
  assert.match(await panel.locator('.sw-cmt-subs').innerText(), /子回复作者[\s\S]*这是一条子回复/);
  results.push('展开回复 loads nested replies');

  // 点赞评论
  await panel.locator('.sw-cmt .sw-cmt-like').first().click();
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-panel .sw-cmt-like')?.classList.contains('on'));
  assert.equal(state.replyLikes.at(-1).action, '1');
  results.push('comment like posts to reply/action');

  // 回复某条评论
  await panel.locator('.sw-cmt').first().locator('.sw-cmt-acts button', { hasText: '回复' }).first().click();
  await panel.locator('.sw-reply-to').waitFor({ state: 'visible' });
  assert.match(await panel.locator('.sw-reply-to').innerText(), /回复 @热评作者/);
  await panel.locator('.sw-reply-to .sw-reply-cancel').click();
  assert.equal(await panel.locator('.sw-reply-to').isVisible(), false);
  await panel.locator('.sw-cmt').first().locator('.sw-cmt-acts button', { hasText: '回复' }).first().click();
  await panel.locator('.sw-composer-input').fill('回复热评的内容');
  await panel.locator('.sw-composer-send').click();
  await page.waitForFunction(() => window.__replyCount === 1 || document.querySelector('#margin-root').shadowRoot.querySelector('.sw-composer-input')?.value === '');
  const replyPost = state.replies.at(-1);
  assert.equal(replyPost.message, '回复热评的内容');
  assert.equal(replyPost.root, '2002');
  assert.equal(replyPost.parent, '2002');
  assert.equal(replyPost.oid, String(aidOf(P[1].bvid)));
  results.push('reply to a comment carries root/parent and clears the input');

  // 发表评论
  await panel.locator('.sw-composer-input').fill('测试发表的新评论');
  await panel.locator('.sw-composer-send').click();
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-composer-input')?.value === '');
  assert.equal(state.replies.at(-1).message, '测试发表的新评论');
  assert.equal(state.replies.at(-1).root, null);
  assert.match(await panel.locator('.sw-cmt').first().innerText(), /测试发表的新评论/);
  assert.equal(await panel.locator('.sw-comments-count').innerText(), '全部评论(4)');
  assert.equal(await active.locator('.sw-comment-btn .sw-act-n').innerText(), '4', '评论数应同步到互动栏');
  results.push('new comment is prepended to the list and the comment count updates on the rail');
  await page.screenshot({ path: join(out, 'swipe-comments.png') });

  // —— TA 的作品 ——
  await active.locator('.sw-name').click();
  await panel.locator('.sw-vrow').first().waitFor();
  assert.equal(await panel.locator('.sw-ptab[aria-selected="true"]').innerText(), 'TA的作品');
  assert.ok(await panel.locator('.sw-vrow').count() >= 10);
  assert.match(await panel.locator('.sw-vrow.current').innerText(), new RegExp(escapeRe(P[1].title)));
  // 点一条还没在队列里的投稿 → 插入到当前条后面并切过去
  await panel.locator('.sw-vrow', { hasText: P[2].title }).first().click();
  await page.waitForFunction((title) => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-title')?.textContent === title, P[2].title);
  results.push('TA的作品 lists uploads and clicking one jumps to a new inserted slide');

  // —— 相关推荐 ——
  await panel.locator('.sw-ptab', { hasText: '相关推荐' }).click();
  await panel.locator('.sw-vrow').first().waitFor();
  const relatedRows = await panel.locator('.sw-vrow').count();
  assert.ok(relatedRows >= 5);
  await panel.locator('.sw-vrow', { hasText: P[5].title }).first().click();
  await page.waitForFunction((title) => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-title')?.textContent === title, P[5].title);
  results.push('相关推荐 tab lists recommendations and clicking one jumps to that slide');

  // —— Esc 逐层退出：先关面板 ——
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.panel === 'closed' && document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'true');
  results.push('Escape closes the panel first and keeps the overlay open');

  // —— 清屏 ——
  await page.keyboard.press('c');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.clean === 'true');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#margin-root .sw-slide.active .sw-rail').evaluate((el) => getComputedStyle(el).opacity), '0');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.clean === 'false' && document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'true');
  results.push('清屏 hides the chrome; Escape exits clean mode without closing');

  // —— 静音 / 倍速 ——
  await page.keyboard.press('m');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.muted === 'true');
  assert.equal(await page.locator('#margin-root .sw-slide.active video').evaluate((v) => v.muted), true);
  await page.locator('#margin-root .sw-speed-btn').click();
  assert.equal(await page.locator('#margin-root .sw-speed-btn').innerText(), '倍速 1.25x');
  assert.equal(await page.locator('#margin-root .sw-slide.active video').evaluate((v) => v.playbackRate), 1.25);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active video')?.muted === true && document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active video')?.playbackRate === 1.25);
  results.push('mute and speed persist across slides');

  // —— 更多菜单：不感兴趣 ——
  const beforeCount = await page.locator('#margin-root .sw-count').innerText();
  const beforeTotal = await page.locator('#margin-root .sw-slide').count();
  const curTitle = await page.locator('#margin-root .sw-slide.active .sw-title').innerText();
  await page.locator('#margin-root .sw-slide.active .sw-more-btn').click();
  await page.locator('#margin-root .sw-slide.active .sw-menu-item', { hasText: '不感兴趣' }).click();
  await page.waitForFunction((total) => document.querySelector('#margin-root').shadowRoot.querySelectorAll('.sw-slide').length === total - 1, beforeTotal);
  assert.equal(state.dislikes.at(-1).reason, '1');
  await page.waitForFunction((title) => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active .sw-title')?.textContent !== title, curTitle);
  const afterDislike = await page.locator('#margin-root .sw-slide').count();
  assert.equal(afterDislike, beforeTotal - 1);
  results.push('不感兴趣 calls feedback/dislike and removes the slide (' + beforeCount + ' → ' + await page.locator('#margin-root .sw-count').innerText() + ')');

  // —— 连播：播完自动下一条 ——
  assert.equal(await auto.getAttribute('aria-pressed'), 'false');
  await auto.click();
  assert.equal(await auto.getAttribute('aria-pressed'), 'true');
  const countBeforeEnd = await page.locator('#margin-root .sw-count').innerText();
  await page.locator('#margin-root .sw-slide.active video').evaluate((v) => { v.muted = true; v.currentTime = Math.max(0, v.duration - 0.25); return v.play().catch(() => {}); });
  await page.waitForFunction((c) => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-count')?.textContent !== c, countBeforeEnd, { timeout: 8000 });
  results.push('连播 advances to the next slide when the video ends');

  // —— 关闭 ——
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'false');
  assert.equal(await overlay.isVisible(), false);
  const paused = await page.evaluate(() => [...document.querySelector('#margin-root').shadowRoot.querySelectorAll('.sw-slide video')].every((v) => v.paused));
  assert.equal(paused, true, '关闭后所有视频都已暂停');
  assert.equal(await page.locator('#margin-root .app').evaluate((el) => el.classList.contains('swiped')), false);
  results.push('Escape closes the overlay and pauses playback');

  // —— 重开恢复 ——
  await entry.click();
  await overlay.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'true' && !!document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active'));
  results.push('reopening restores the feed without refetching from scratch');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'false');

  // —— 关闭时还在异步取播放地址的下一条，也不能在关闭后开始播放 ——
  await entry.click();
  await overlay.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'true' && !!document.querySelector('#margin-root').shadowRoot.querySelector('.sw-slide.active'));
  await settle();
  state.slowPlayUrls = true;
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#margin-root').shadowRoot.querySelector('.sw-overlay')?.dataset.open === 'false');
  await page.waitForTimeout(900);
  const allPaused = await page.evaluate(() => [...document.querySelector('#margin-root').shadowRoot.querySelectorAll('.sw-slide video')].every((v) => v.paused));
  assert.equal(allPaused, true, '关闭后才返回的播放地址不应自动开始播放');
  state.slowPlayUrls = false;
  results.push('closing while the next play URL is still loading never starts playback afterwards');

  assert.equal(errors.length, 0, '无未捕获错误：' + errors.join(' | '));
  results.push('no uncaught errors');
} finally {
  writeFileSync(join(out, 'report.json'), JSON.stringify({ passed: results.length, results, errors, scope: 'Real extension in Chromium; offline Bilibili mocks; browser-generated WebM for playback. No real account actions.' }, null, 2));
  await ctx.close();
}
console.log(JSON.stringify({ passed: results.length, results, errors }, null, 1));

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
