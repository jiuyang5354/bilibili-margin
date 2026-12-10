// 动态页里剧集作者（如「镇魂街 第五季」）的头像和名字进番剧页；这类动态的 mid 是所有剧集共用的账号，进个人空间会落到无关用户。
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { installMocks } from './mocks.mjs';

const ext = resolve(process.env.SMOKE_EXT || 'dist'), out = resolve(process.env.SMOKE_OUT || 'tests/artifacts/dynamic-pgc-author');
mkdirSync(out, { recursive: true });
const results = [], errors = [];
const NOW = Math.floor(Date.now() / 1000);
const pgcItem = { id_str: '9101', type: 'DYNAMIC_TYPE_PGC', basic: { comment_type: 1, comment_id_str: '9101' },
  // 字段取自真实接口：普通 UP 的 jump_url 是自己空间，剧集作者的 jump_url 是番剧页
  modules: { module_author: { type: 'AUTHOR_TYPE_PGC', mid: 1171670, name: '镇魂街 第五季', face: 'https://i0.hdslb.com/bfs/mock/avatar.jpg', pub_ts: NOW - 3600,
    jump_url: '//www.bilibili.com/bangumi/play/ss43083', pub_action: '更新了剧集' },
    module_dynamic: { desc: { text: '今晚 11:00 更新第 3 集' } }, module_stat: { comment: { count: 1 }, like: { count: 2 }, forward: { count: 0 } } } };
const upItem = { id_str: '9102', type: 'DYNAMIC_TYPE_WORD', basic: { comment_type: 17, comment_id_str: '9102' },
  modules: { module_author: { type: 'AUTHOR_TYPE_NORMAL', mid: 1, name: '映间编辑部', face: 'https://i0.hdslb.com/bfs/mock/avatar.jpg', pub_ts: NOW - 7200,
    jump_url: '//space.bilibili.com/1/dynamic' },
    module_dynamic: { desc: { text: '普通 UP 的动态' } }, module_stat: { comment: { count: 1 }, like: { count: 2 }, forward: { count: 0 } } } };
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'margin-pgc-author-')), {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true, viewport: { width: 1440, height: 1000 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  await installMocks(ctx, async (url) => {
    const p = new URL(url).pathname;
    if (p.endsWith('/feed/all')) return { code: 0, data: { items: [pgcItem, upItem], has_more: false, offset: '' } };
    return undefined;
  });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ 'margin:settings': { intro: false, weather: false, footprint: false, feedFollowList: false, bg: { mode: 'off' }, theme: 'dark' } }));
  const page = await ctx.newPage(); page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('https://t.bilibili.com/');
  await page.locator('.fd-list > .dy').nth(1).waitFor();
  const pgc = page.locator('.fd-list > .dy').first(), up = page.locator('.fd-list > .dy').nth(1);
  assert.equal(await pgc.locator('.dy-by-name').textContent(), '镇魂街 第五季');
  assert.equal(await pgc.locator('.dy-by-name').getAttribute('href'), 'https://www.bilibili.com/bangumi/play/ss43083', 'the season name opens the bangumi page');
  assert.equal(await pgc.locator('.dy-by-face').getAttribute('href'), 'https://www.bilibili.com/bangumi/play/ss43083', 'the season avatar opens the bangumi page');
  assert.equal(await pgc.locator('.dy-by-face').getAttribute('aria-label'), '镇魂街 第五季 的主页');
  assert.ok(!(await pgc.locator('a[href^="https://space.bilibili.com/1171670"]').count()), 'no link leads to the shared season mid');
  assert.equal(await up.locator('.dy-by-name').getAttribute('href'), 'https://space.bilibili.com/1', 'a regular author still opens the space home');
  assert.equal(await up.locator('.dy-by-face').getAttribute('href'), 'https://space.bilibili.com/1');
  assert.equal(await up.locator('.dy-by-face').getAttribute('aria-label'), '映间编辑部 的个人空间');
  await page.screenshot({ path: join(out, 'pgc-author.png') });
  assert.deepEqual(errors, []);
  results.push('season author avatar and name open the bangumi page; regular authors keep the space home');
  results.forEach((result) => console.log('PASS ' + result));
} finally {
  writeFileSync(join(out, 'results.json'), JSON.stringify({ results, errors }, null, 2));
  await ctx.close();
}
