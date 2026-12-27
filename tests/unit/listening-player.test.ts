import { afterEach, expect, it, vi } from 'vitest';
import { ListeningPlayer } from '../../src/content/ui/listening-player';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('waits for the requested part before starting a same-BV frame', async () => {
  vi.useFakeTimers();
  const base = 'https://www.bilibili.com/video/BV1mock00001/';
  const previousPart = { localName: 'video', readyState: 2, play: vi.fn(async () => {}), pause: vi.fn(), paused: false };
  const requestedPart = { ...previousPart, play: vi.fn(async () => {}) };
  const child = {
    URL: base + '?p=1', video: previousPart, createElement: () => ({}),
    querySelector: () => ({ querySelectorAll: () => [child.video] }),
    documentElement: { append: vi.fn() }, addEventListener: vi.fn(),
  };
  const frame = { contentDocument: child, setAttribute: vi.fn(), remove: vi.fn(), style: {} };
  const dispatchEvent = vi.fn();
  vi.stubGlobal('document', { createElement: () => frame, body: { append: vi.fn() }, dispatchEvent });
  vi.stubGlobal('window', { setTimeout });
  const player = new ListeningPlayer();
  const loading = player.load({ bvid: 'BV1mock00001', p: 2, t: 0, title: 'Second' }, .4, true, vi.fn());

  await vi.advanceTimersByTimeAsync(0);
  expect(previousPart.play).not.toHaveBeenCalled();
  expect(player.frame).toBeNull();
  expect(frame.setAttribute).not.toHaveBeenCalledWith('data-margin-listening-active', '');
  expect(dispatchEvent).not.toHaveBeenCalled();
  child.URL = base + '?p=2';
  child.video = requestedPart;
  await vi.advanceTimersByTimeAsync(100);
  await expect(loading).resolves.toBe(true);
  expect(requestedPart.play).toHaveBeenCalledOnce();
  expect(requestedPart).toMatchObject({ volume: .4, muted: true });
  expect(player.item?.p).toBe(2);
  expect(frame.setAttribute).toHaveBeenCalledWith('data-margin-listening-active', '');
  expect(dispatchEvent.mock.calls.map(([event]) => event.type)).toEqual(['margin:listening-change']);
  player.close();
  expect(frame.remove).toHaveBeenCalledOnce();
  expect(dispatchEvent.mock.calls.map(([event]) => event.type)).toEqual(['margin:listening-change', 'margin:listening-change']);
});
