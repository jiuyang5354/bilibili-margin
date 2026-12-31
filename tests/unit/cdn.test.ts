import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../public/cdn.js', import.meta.url), 'utf8');
const api = 'https://api.bilibili.com/x/player/wbi/playurl';
const host = 'upos-sz-mirrorali.bilivideo.com';
const backup = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/video.m4s?sign=xyz';
const raw = '{"dash":{"video":[{"baseUrl":"https://p.mcdn.bilivideo.cn/upgcxcode/main","backupUrl":[' + JSON.stringify(backup)
  + ']}]},"id":9223372036854775807,"unknown":[18446744073709551615,-0,9.000e+12],"cid":"9223372036854775807"}';

function install(body = raw, destination = host, url = 'https://www.bilibili.com/', sessionOff: string | null = null) {
  class XHR {
    readyState = 4;
    open(_method: string, _url: string) {}
    get responseText() { return body; }
    get response() { return body; }
  }
  const window = { fetch: async (_url: string) => new Response(body) };
  const channel = new EventTarget();
  const update = (detail: string) => channel.dispatchEvent(Object.assign(new Event('margin:cdn'), { detail }));
  class Connect { relatedTarget = channel; }
  const document = { createElement: () => channel, dispatchEvent: () => { update(destination); return false; } };
  runInNewContext(script, { window, document, MouseEvent: Connect, XMLHttpRequest: XHR, URL, URLSearchParams, Response, location: new URL(url),
    sessionStorage: { getItem: () => sessionOff }, localStorage: { getItem: () => host } });
  return { window, xhr: new XHR(), update };
}
describe('MAIN world playurl CDN', () => {
  it('冷启动忽略旧缓存，关闭后旧响应不能恢复镜像', async () => {
    const { window, xhr, update } = install(raw, '');
    expect(await (await window.fetch(api)).text()).toBe(raw);
    const seed = JSON.parse(raw);
    Object.assign(window, { __playinfo__: seed });
    update(host);
    expect(Reflect.get(window, '__playinfo__')).toBe(seed);
    expect(seed).toEqual(JSON.parse(raw));
    Reflect.set(window, '__playinfo__', JSON.parse(raw));
    expect(Reflect.get(window, '__playinfo__').dash.video[0].baseUrl).toContain('https://' + host);
    xhr.open('GET', api);
    expect(xhr.responseText).toContain('https://' + host);
    const late = window.fetch(api);
    update('');
    expect(await (await late).text()).toBe(raw);
    expect(xhr.responseText).toBe(raw);
    expect(await (await window.fetch(api)).text()).toBe(raw);
  });

  it('fetch 和重复使用的 XHR 都只重写媒体地址，保留每个数字 token', async () => {
    const { window, xhr } = install();
    xhr.open('GET', api);
    const fetched = await (await window.fetch(api)).text();
    expect(xhr.responseText).toBe(fetched);
    expect(xhr.response).toBe(fetched);
    expect(fetched).toContain('"id":9223372036854775807,"unknown":[18446744073709551615,-0,9.000e+12],"cid":"9223372036854775807"');
    const stream = JSON.parse(fetched).dash.video[0];
    expect(stream.baseUrl).toBe('https://' + host + '/upgcxcode/video.m4s?sign=xyz');
    expect(stream.backupUrl).toEqual(['https://p.mcdn.bilivideo.cn/upgcxcode/main', backup]);
    xhr.open('GET', 'https://example.org/x/player/wbi/playurl');
    expect(xhr.response).toBe(raw);
  });

  it('将含 edge.mountaintoys.cn 的纯 PCDN 流替换为所选镜像节点并去掉非标准端口', async () => {
    const edge = 'https://example.edge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s?sign=test-edge';
    const mcdn = 'https://example.mcdn.bilivideo.com:4483/upgcxcode/1/2/audio.m4s?sign=test-mcdn';
    const body = JSON.stringify({ dash: {
      video: [{ baseUrl: edge, backupUrl: [mcdn] }],
      audio: [{ base_url: edge, backup_url: [] }],
    } });
    const out = JSON.parse(await (await install(body).window.fetch(api)).text());
    expect(out.dash.video[0].baseUrl).toBe('https://' + host + '/upgcxcode/1/2/sample.m4s?sign=test-edge');
    expect(out.dash.video[0].backupUrl).toEqual([edge, mcdn]);
    expect(out.dash.audio[0].base_url).toBe('https://' + host + '/upgcxcode/1/2/sample.m4s?sign=test-edge');
    expect(out.dash.audio[0].backup_url).toEqual([edge]);
  });

  it('edge 主地址优先让位给备份中的官方 upos，无备份数组时不改写 edge', async () => {
    const edge = 'https://example.edge.mountaintoys.cn:4483/upgcxcode/1/2/edge.m4s?sign=mock-edge';
    const body = JSON.stringify({
      dash: { video: [
        { baseUrl: edge, backupUrl: [backup] },
        { baseUrl: edge },
      ] },
      durl: [
        { url: edge, backup_url: [] },
        { url: edge, backup_url: null },
      ],
    });
    const out = JSON.parse(await (await install(body).window.fetch(api)).text());
    expect(out.dash.video[0].baseUrl).toBe('https://' + host + '/upgcxcode/video.m4s?sign=xyz');
    expect(out.dash.video[0].backupUrl).toEqual([edge, backup]);
    expect(out.dash.video[1].baseUrl).toBe(edge);
    expect(out.durl[0].url).toBe('https://' + host + '/upgcxcode/1/2/edge.m4s?sign=mock-edge');
    expect(out.durl[0].backup_url).toEqual([edge]);
    expect(out.durl[1].url).toBe(edge);
  });

  it('edge 仅接受标准 /upgcxcode/ 前缀，已命中目标节点不重复改写', async () => {
    const edge = 'https://example.edge.mountaintoys.cn:4483/upgcxcode/1/2/edge.m4s?sign=mock-edge';
    const target = 'https://' + host + '/upgcxcode/1/2/target.m4s?sign=mock-target';
    const same = JSON.stringify({ dash: { video: [{ baseUrl: target, backupUrl: [edge] }] } });
    expect(await (await install(same).window.fetch(api)).text()).toBe(same);

    for (const candidate of [
      'https://example.edge.mountaintoys.cn:4483/v1/resource/upgcxcode/1/2/sample.m4s?sign=mock-prefix',
      'https://example.edge.mountaintoys.cn:4483/upgcxcode/../other/sample.m4s?sign=mock-trav',
      'https://example.mcdn.bilivideo.com/v1/resource/upgcxcode/1/2/sample.m4s?sign=mock-mcdn',
      'https://upos-hz-mirrorakam.akamaized.net:4483/upgcxcode/1/2/sample.m4s?sign=mock-akm',
      'http://example.edge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s?sign=mock-http',
      'https://user:pass@example.edge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s?sign=mock-cred',
      'https://fake-edge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s?sign=mock-lookalike',
      'https://example.edge.mountaintoys.cn./upgcxcode/1/2/sample.m4s?sign=mock-dot',
    ]) {
      const unchanged = JSON.stringify({ dash: { video: [{ baseUrl: candidate, backupUrl: [] }] } });
      expect(await (await install(unchanged).window.fetch(api)).text()).toBe(unchanged);
    }

    const bareSz = 'https://szbdyd.com:8082/upgcxcode/1/2/sample.m4s?sign=mock-sz';
    const withBareSz = JSON.stringify({ dash: { video: [{ baseUrl: edge, backupUrl: [bareSz] }] } });
    const out = JSON.parse(await (await install(withBareSz).window.fetch(api)).text());
    expect(out.dash.video[0].baseUrl).toBe('https://' + host + '/upgcxcode/1/2/edge.m4s?sign=mock-edge');
    expect(out.dash.video[0].backupUrl).toEqual([edge]);
  });

  it('保留普通端口、非标准路径和相似域名的原样行为', async () => {
    const official = 'https://upos-sz-mirrorcos.bilivideo.com:4483/upgcxcode/1/2/sample.m4s?sign=port';
    const prefixed = 'https://upos-sz-mirrorcos.bilivideo.com/v1/resource/upgcxcode/1/2/sample.m4s?sign=keep';
    const body = JSON.stringify({ dash: { video: [{ baseUrl: prefixed, backupUrl: [] }] } });
    const out = JSON.parse(await (await install(body).window.fetch(api)).text());
    expect(out.dash.video[0].baseUrl).toBe('https://' + host + '/v1/resource/upgcxcode/1/2/sample.m4s?sign=keep');

    for (const candidate of [official,
      'https://notedge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s',
      'https://edge.mountaintoys.cn.evil.test/upgcxcode/1/2/sample.m4s']) {
      const unchanged = JSON.stringify({ durl: [{ url: candidate }] });
      expect(await (await install(unchanged).window.fetch(api)).text()).toBe(unchanged);
    }
  });

  it('mcdn 优先使用 edge 备份，纯 mcdn 流保持原样', async () => {
    const edge = 'https://example.edge.mountaintoys.cn:4483/upgcxcode/1/2/sample.m4s?sign=edge';
    const mcdn = 'https://example.mcdn.bilivideo.cn:8082/v1/resource/upgcxcode/1/2/sample.m4s?sign=mcdn';
    const body = JSON.stringify({ dash: { video: [
      { baseUrl: mcdn, backupUrl: [edge] },
      { base_url: mcdn, backup_url: [] },
    ] } });
    const out = JSON.parse(await (await install(body).window.fetch(api)).text());
    expect(out.dash.video[0].baseUrl).toBe('https://' + host + '/upgcxcode/1/2/sample.m4s?sign=edge');
    expect(out.dash.video[0].backupUrl).toEqual([mcdn, edge]);
    expect(out.dash.video[1].base_url).toBe(mcdn);
  });

  it('检查请求协议、主机、凭据、完整路径，以及设置中的目标节点', async () => {
    const { window } = install();
    for (const url of [api.replace('https:', 'http:'), api.replace('.com/', '.com.example/'), api + '-other',
      api.replace('api.', 'user@api.'), 'https://www.bilibili.com/?next=/x/player/wbi/playurl']) {
      expect(await (await window.fetch(url)).text()).toBe(raw);
    }
    const foreign = install(raw, 'other-tenant.akamaized.net').window;
    expect(await (await foreign.fetch(api)).text()).toBe(raw);
  });

  it.each([
    ['https://www.bilibili.com/video/BV1mock00001/?p=1&margin=off#player', null],
    ['https://www.bilibili.com/video/BV1mock00001/', '1'],
  ])('原版模式 %s %s 保留原站 fetch、XHR 和首屏播放信息', async (url, sessionOff) => {
    const { window, xhr } = install(raw, host, url, sessionOff);
    xhr.open('GET', api);
    expect(await (await window.fetch(api)).text()).toBe(raw);
    expect(xhr.responseText).toBe(raw);
    expect(Object.getOwnPropertyDescriptor(window, '__playinfo__')).toBeUndefined();
  });

  it('不会从外部主机、带凭据的 URL 或明文 HTTP 地址复制签名和路径', async () => {
    for (const candidate of [backup.replace('https:', 'http:'), backup.replace('.com/', '.com.evil.test/'),
      backup.replace('https://', 'https://user:password@'), backup.replace('/upgcxcode/', '/other/')]) {
      const body = JSON.stringify({ durl: [{ url: candidate }] });
      expect(await (await install(body).window.fetch(api)).text()).toBe(body);
    }
  });
});
