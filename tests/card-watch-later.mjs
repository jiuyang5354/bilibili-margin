import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { apiBody, installMocks } from './mocks.mjs';

const ext = resolve(process.env.SMOKE_EXT || 'dist');
const ctx = await chromium.launchPersistentContext('', {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true, args: [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`],
});
try {
  const writes = [], lookups = [];
  let failRemoval = true, ignoreWrite = false;
  const queue = new Set();
  await installMocks(ctx, (url, req) => {
    if (url.endsWith('/history/toview')) return { code: 0, data: { list: [...queue].map(bvid => ({ bvid })) } };
    if (url.endsWith('/toview/add')) {
      if (!ignoreWrite) queue.add(new URLSearchParams(req.postData()).get('bvid'));
      return { code: 0 };
    }
    if (url.includes('/feed/rcmd')) {
      const body = apiBody(url);
      body.data.item[0].aid = 1234;
      return body;
    }
    if (new URL(url).pathname === '/x/web-interface/view') {
      lookups.push(new URL(url).searchParams.get('bvid'));
      return { code: 0, data: { aid: 5678 } };
    }
    if (url.endsWith('/toview/del')) {
      if (!failRemoval) queue.delete(new URLSearchParams(req.postData()).get('aid') === '1234' ? writes[0][1].bvid : writes[4][1].bvid);
      return { code: failRemoval ? -1 : 0 };
    }
  });
  ctx.on('request', req => {
    if (req.method() === 'POST' && /\/toview\/(add|del)$/.test(req.url())) {
      writes.push([req.url().split('/').pop(), Object.fromEntries(new URLSearchParams(req.postData()))]);
    }
  });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ 'margin:settings': { intro: false } }));
  const page = await ctx.newPage();
  await page.goto('https://www.bilibili.com/');
  await page.evaluate(() => { document.cookie = 'bili_jct=fixture;path=/'; });
  const cards = page.locator('#margin-root main .grid .card');
  const first = cards.first().locator('.card-later');
  const burst = b => b.evaluate(el => { el.click(); el.click(); });
  await burst(first);
  await first.and(page.getByRole('button', {name:'取消稍后再看'})).waitFor();
  await burst(first);
  await first.and(page.getByRole('button', {name:'取消失败，点击重试'})).waitFor();
  assert.equal(await first.getAttribute('aria-pressed'), 'true');
  failRemoval = false;
  await burst(first);
  await first.and(page.getByRole('button', {name:'加入稍后再看'})).waitFor();
  await burst(first);
  await first.and(page.getByRole('button', {name:'取消稍后再看'})).waitFor();
  assert.deepEqual(writes.map(([action]) => action), ['add','del','del','add']);
  assert.equal(writes[1][1].aid,'1234');
  assert.deepEqual(lookups, []);
  const next = cards.nth(1).locator('.card-later');
  await burst(next);
  await next.and(page.getByRole('button', {name:'取消稍后再看'})).waitFor();
  const openMenu = async () => {
    const cover = cards.nth(1).locator('a.cover');
    await cover.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await cover.click({ button:'right' });
  };
  await openMenu();
  // A queued scroll notification from before the right click must not close the menu.
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  const remove = page.getByRole('menuitem', { name:'移出稍后再看', exact:true });
  await remove.waitFor();
  const app = page.locator('#margin-root .app.home');
  assert.ok(await app.evaluate(el => {
    const y = el.scrollTop;
    el.scrollTop += y > 40 ? -32 : 32;
    return el.scrollTop !== y;
  }));
  await remove.waitFor({ state:'hidden', timeout:3000 });
  await openMenu();
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  await remove.click({ timeout:3000 });
  await next.and(page.getByRole('button', {name:'加入稍后再看'})).waitFor();
  assert.deepEqual(lookups,[writes[4][1].bvid]);
  assert.deepEqual(writes[5], ['del',{aid:'5678',csrf:'fixture'}]);
  assert.equal(page.url(),'https://www.bilibili.com/');
  await page.reload();
  await first.and(page.getByRole('button',{name:'取消稍后再看'})).waitFor();
  ignoreWrite = true;
  await openMenu();
  await page.getByRole('menuitem', { name:'加入稍后再看', exact:true }).click();
  await next.and(page.getByRole('button',{name:'队列未确认，请重试'})).waitFor();
  assert.equal(await next.getAttribute('aria-pressed'),'false');
  queue.add(writes[4][1].bvid);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await next.and(page.getByRole('button',{name:'取消稍后再看'})).waitFor();
  console.log('PASS add, undo, retry, repeated clicks, re-add, BV-only, menu, reload, stale ACK and focus sync');
} finally { await ctx.close(); }
