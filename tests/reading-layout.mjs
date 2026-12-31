// Offline fixtures use the section and formula classes from the public pages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, firefox } from 'playwright';

const browser = process.argv.includes('--firefox')
  ? await firefox.launch({ headless: true })
  : await chromium.launch({ channel: 'chromium', headless: true });
try {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html class="margin-page margin-detail margin-skin" data-margin-theme="light">
    <style>*{box-sizing:border-box}body{margin:0}.main-title,.hover-c .title{color:white!important}.score{color:white}
    .eyebrow{font:12px monospace;letter-spacing:2px}.dash{width:94%}</style>
    <div class="module-imgv web_rank_v2"><div class="section-title"><span class="main-title">电视剧热播榜</span></div>
      <div class="hover-c"><div class="season-cover"><span class="score">9.9</span></div><a><span class="title">剧集名称</span><span class="desc">剧集介绍</span></a></div>
    </div>
    <div class="opus-module-content"><p><img class="opus-formula-node"><img class="ordinary"></p></div>
    <div class="dash"><section class="fp-card" data-view="year">
      <div class="fp-side"><div class="fp-top"><div class="eyebrow">FOOTPRINT　近一年</div><div class="fp-seg"><button class="fp-seg-b">年</button><button class="fp-seg-b">月</button></div></div>
        <div class="fp-stats"><div class="fp-stat"><b>09:33</b><small>今日首次打开</small></div><div class="fp-stat"><b>14 小时 44 分</b><small>今日时长</small></div>
        <div class="fp-stat"><b>1254 小时 16 分</b></div><div class="fp-stat"><small>当前连续 · 最长 34 天</small></div></div>
      </div><div class="fp-main"><div class="fp-mhead"><p class="fp-mname"><span class="en">December</span><small>2026 年 12 月</small></p><div class="fp-mnav"><button></button><button></button></div></div></div>
    </section><div class="wx"></div></div></html>`);
  for (const name of ['pages','detail','styles/05-footprint','styles/08-home-search']) {
    await page.addStyleTag({ content: readFileSync('src/content/' + name + '.css', 'utf8') });
  }
  await page.evaluate(() => document.documentElement.style.setProperty('--m-ink','#18191c'));
  const colors = await page.locator('.main-title, .score, .hover-c .title').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).color));
  const formula = () => page.locator('img').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).filter));
  const light = await formula();
  await page.evaluate(() => document.documentElement.dataset.marginTheme = 'dark');
  const dark = await formula();
  const overlap = [];
  for (const width of [1101,1280,1366,1439,1440,1920]) {
    await page.setViewportSize({width,height:800});
    const px = await page.evaluate(() => Math.max(...Array.from(document.querySelectorAll('.fp-seg,.fp-stat b,.fp-stat small'), n => n.getBoundingClientRect().right)) - document.querySelector('.fp-main').getBoundingClientRect().left);
    if (px > 0) overlap.push([width, px]);
  }
  console.log({colors,light,dark,overlap});
  assert.deepEqual(overlap, []);
  assert.deepEqual(colors, ['rgb(24, 25, 28)', 'rgb(255, 255, 255)', 'rgb(24, 25, 28)']);
  assert.deepEqual(light, ['none','none']);
  assert.notEqual(dark[0], 'none');
  assert.equal(dark[1], 'none');
} finally { await browser.close(); }
