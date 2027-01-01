import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LiveUp } from '../../src/content/api/dyn';
import type { FilterRuntime } from '../../src/content/filter-runtime';
import { mountHomeLive } from '../../src/content/ui/home-live';

const covers: ReturnType<typeof element>[] = [];
function element(tag: string, attrs: Record<string, string>) {
  return Object.assign(new EventTarget(), {
    tag, ...attrs, isConnected: true, matches: () => true,
    prepend: vi.fn(), append: vi.fn(), remove: vi.fn(),
  });
}
vi.mock('../../src/content/dom', () => ({
  h(tag: string, attrs: Record<string, string>) {
    const node = element(tag, attrs);
    if (attrs.class === 'cover') covers.push(node);
    return node;
  },
}));

const fetcher = vi.fn();
const batches = () => fetcher.mock.calls.map(([url]) => new URL(url).searchParams.getAll('uids[]'));
const art = (mid: number) => `https://i0.hdslb.com/bfs/live/${mid}.jpg`;
const success = (mid: number) => Response.json({ code: 0, data: { [mid]: { room_id: mid, keyframe: art(mid) } } });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout }));
  vi.stubGlobal('fetch', fetcher.mockReset());
  covers.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function mount(count: number, allows: FilterRuntime['allows'] = () => true) {
  const controller = new AbortController();
  const rooms: LiveUp[] = Array.from({ length: count }, (_, i) => ({
    mid: i + 1, name: '', title: '', face: '', url: 'https://live.bilibili.com/' + (i + 1),
  }));
  const grid = { replaceChildren: vi.fn(), style: {} } as unknown as HTMLElement;
  const { paint } = mountHomeLive(grid, {} as HTMLElement, rooms, { allows } as FilterRuntime, () => true, controller.signal);
  return { rooms, paint, controller };
}

it.each([
  ['HTTP', () => new Response(null, { status: 503 })],
  ['API', () => Response.json({ code: -500 })],
  ['invalid JSON', () => new Response('invalid')],
  ['network', () => Promise.reject(new Error('offline'))],
] as const)('continues after %s failure and retries only that batch after a delay', async (_, fail) => {
  fetcher.mockImplementationOnce(fail).mockResolvedValueOnce(success(41)).mockResolvedValueOnce(success(1));
  const { rooms, paint } = mount(41);
  await vi.advanceTimersByTimeAsync(0);
  expect(batches().map(batch => batch.length)).toEqual([40, 1]);
  expect(rooms[40].cover).toBe(art(41));
  const original = covers[0];
  paint();
  const current = covers[41];
  current.dispatchEvent(new Event('pointerenter'));
  await vi.advanceTimersByTimeAsync(500);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const frame = current.append.mock.calls[0][0];
  await vi.advanceTimersByTimeAsync(500);
  expect(batches()[2]).toEqual(batches()[0]);
  expect(rooms[0].cover).toBe(art(1));
  expect(original.prepend).not.toHaveBeenCalled();
  expect(current.prepend).toHaveBeenCalledWith(expect.objectContaining({ src: art(1) }));
  expect(frame.remove).not.toHaveBeenCalled();
  paint();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('does not retry successful lookups with missing, mismatched or avatar-only artwork', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ code: 0, data: {
    1: { room_id: 2, keyframe: art(1) }, 2: { room_id: 2, face: art(2), cover: art(2) },
  } }));
  const { rooms, paint } = mount(3);
  await vi.advanceTimersByTimeAsync(0);
  paint();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(rooms.every(room => !room.cover)).toBe(true);
});

it('caps retries even if the list is repainted after repeated failures', async () => {
  fetcher.mockRejectedValue(new Error('offline'));
  const { paint } = mount(1);
  await vi.advanceTimersByTimeAsync(5000);
  paint();
  await vi.advanceTimersByTimeAsync(5000);
  expect(batches()).toEqual([['1'], ['1']]);
});

it('queues a retry behind an in-flight request for newly visible cards', async () => {
  let resolve!: (response: Response) => void;
  fetcher.mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }))
    .mockResolvedValueOnce(success(1));
  let visible = 1;
  const { rooms, paint } = mount(2, ({ mid }) => Number(mid) <= visible);
  await vi.advanceTimersByTimeAsync(0);
  visible = 2;
  paint();
  paint();
  await vi.advanceTimersByTimeAsync(1000);
  expect(batches()).toEqual([['1'], ['2']]);
  resolve(success(2));
  await vi.advanceTimersByTimeAsync(0);
  expect(batches()).toEqual([['1'], ['2'], ['1']]);
  expect(rooms.map(room => room.cover)).toEqual([art(1), art(2)]);
});

it('serializes newly visible rooms during a request and ignores late responses after abort', async () => {
  let resolve!: (response: Response) => void;
  fetcher.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  let visible = 1;
  const { rooms, paint, controller } = mount(2, ({ mid }) => Number(mid) <= visible);
  visible = 2;
  paint();
  expect(batches()).toEqual([['1']]);
  controller.abort();
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  resolve(success(1));
  await vi.advanceTimersByTimeAsync(5000);
  expect(rooms[0].cover).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
});

it('cancels pending retries on abort', async () => {
  fetcher.mockRejectedValue(new Error('offline'));
  const { controller } = mount(1);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetcher).toHaveBeenCalledOnce();
});
