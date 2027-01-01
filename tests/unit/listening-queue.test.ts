import { afterEach, expect, it, vi } from 'vitest';
import { nextTrack, queueKey, readQueue } from '../../src/content/listening-queue';

const first = { bvid: 'BV1mock00001', p: 1, t: 0, title: 'P1' };
const second = { ...first, p: 2, title: 'P2' };
const other = { ...first, bvid: 'BV1mock00002', title: 'B' };

afterEach(() => vi.unstubAllGlobals());

it('advances only after matching both the video and the part', () => {
  const queue = [second, other];
  expect(nextTrack(queue, first, 'list', new Set())).toBe(second);
  expect(nextTrack(queue, second, 'list', new Set())).toBe(other);
  expect(nextTrack(queue, other, 'list', new Set())).toBe(second);
});

it('hearing P1 does not mark P2 as heard in shuffle', () => {
  const heard = new Set<string>();
  nextTrack([other], first, 'shuffle', heard);
  expect(nextTrack([other, second], other, 'shuffle', heard)).toBe(second);
  expect(heard.size).toBe(2);
});

it('keeps only the first stored part for the same BV', () => {
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === queueKey ? JSON.stringify([second, first, other]) : null });
  expect(readQueue()).toEqual([second, other]);
});
