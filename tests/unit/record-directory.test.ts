import { describe, expect, it } from 'vitest';
import { chaptersOf, folderItemOf, parseListMediaId, parseTrackUrl, partsOf } from '../../src/content/ui/records/directory.js';

describe('record directory helpers', () => {
  it('parses regular video and favorite/watchlater list URLs', () => {
    expect(parseTrackUrl('https://www.bilibili.com/video/BV1mdxN68E7F/?p=3')).toEqual({
      bvid: 'BV1mdxN68E7F', p: 3, oid: '', mediaId: '', isList: false,
    });
    expect(parseTrackUrl('https://www.bilibili.com/list/ml123456?oid=98765&bvid=bv1mdxN68E7F&p=2')).toEqual({
      bvid: 'BV1mdxN68E7F', p: 2, oid: '98765', mediaId: '123456', isList: true,
    });
    expect(parseTrackUrl('https://www.bilibili.com/list/ml123456?oid=98765')).toEqual({
      bvid: '', p: 1, oid: '98765', mediaId: '123456', isList: true,
    });
    expect(parseTrackUrl('https://www.bilibili.com/list/watchlater?bvid=BV1mdxN68E7F&p=4')).toEqual({
      bvid: 'BV1mdxN68E7F', p: 4, oid: '', mediaId: '', isList: true,
    });
    expect(parseTrackUrl('https://www.bilibili.com/list/12345?bvid=BV1mdxN68E7F')).toEqual({
      bvid: 'BV1mdxN68E7F', p: 1, oid: '', mediaId: '', isList: true,
    });
    expect(parseTrackUrl('https://evil.test/list/ml123?bvid=BV1mdxN68E7F')).toBeNull();
    expect(parseTrackUrl('https://www.bilibili.com/opus/123')).toBeNull();
  });

  it('extracts favorite folder media_id only from ml list URLs', () => {
    expect(parseListMediaId('https://www.bilibili.com/list/ml334455?bvid=BV1mdxN68E7F')).toBe('334455');
    expect(parseListMediaId('https://www.bilibili.com/list/ml334455/')).toBe('334455');
    expect(parseListMediaId('https://www.bilibili.com/list/watchlater?bvid=BV1mdxN68E7F')).toBe('');
    expect(parseListMediaId('https://www.bilibili.com/video/BV1mdxN68E7F/')).toBe('');
    expect(parseListMediaId('http://www.bilibili.com/list/ml334455')).toBe('');
  });

  it('normalizes favorite resource entries and keeps multi-part counts', () => {
    expect(folderItemOf({
      type: 2, attr: 0, id: 1001, bvid: 'bv1mdxN68E7F', title: ' 音乐集 ',
      cover: 'http://i0.hdslb.com/a.jpg', duration: 32180, page: 12,
      upper: { name: 'UP' }, cnt_info: { play: 198000 }, ugc: { first_cid: 222 },
    })).toEqual({
      bvid: 'BV1mdxN68E7F', aid: '1001', title: '音乐集', author: 'UP',
      pic: 'http://i0.hdslb.com/a.jpg', duration: 32180, pageCount: 12, views: 198000, firstCid: '222',
    });
    expect(folderItemOf({ type: 12, attr: 0, bvid: 'BV1mdxN68E7F' })).toBeNull();
    expect(folderItemOf({ type: 2, attr: 9, bvid: 'BV1mdxN68E7F' })).toBeNull();
    expect(folderItemOf({ type: 2, attr: 0, bvid: 'invalid' })).toBeNull();
  });

  it('parses parts and chapters with strict cid matching', () => {
    const parts = partsOf({
      pages: [
        { page: 2, cid: 102, part: '2.Something', duration: 249 },
        { page: 1, cid: 101, part: '1.Take Me Hand', duration: 261 },
      ],
    }, 'BV1mdxN68E7F');
    expect(parts.map(p => [p.p, p.cid, p.title])).toEqual([
      [1, '101', '1.Take Me Hand'],
      [2, '102', '2.Something'],
    ]);
    expect(chaptersOf({
      cid: 101,
      view_points: [
        { from: 120, to: 200, content: '副歌' },
        { from: 0, to: 120, content: '前奏' },
      ],
    }, parts[0]).map(c => [c.title, c.at, c.until])).toEqual([
      ['前奏', 0, 120],
      ['副歌', 120, 200],
    ]);
    expect(() => chaptersOf({ cid: 999, view_points: [] }, parts[0])).toThrow();
  });
});
