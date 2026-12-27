import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTracking } from '../../src/content/footprint/beat';
import { every } from '../../src/content/sched';
import { applyBeat, type Activity, type FpMessage } from '../../src/shared/activity';

vi.mock('../../src/content/sched', () => ({ every: vi.fn(() => () => {}) }));

let messages: FpMessage[], data: Activity, slots: Record<string, number[]>;
function page(visible = true, audible = false) {
  const events = new EventTarget();
  const media = { paused: false, ended: false, readyState: 4, muted: false, volume: 1 };
  const frame: { contentDocument: EventTarget | null } = { contentDocument: null };
  const doc = Object.assign(new EventTarget(), {
    visibilityState: visible ? 'visible' : 'hidden',
    querySelectorAll: () => audible ? [media] : [],
    querySelector: (selector: string) => selector === 'iframe[data-margin-listening-active]' ? frame : null,
  });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  startTracking();
  return { events, doc, media, frame };
}
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-09T12:00:00Z'));
  messages = []; data = {}; slots = {};
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn(async (m: FpMessage) => {
    messages.push(m);
    if (m.op === 'beat') applyBeat(data, slots, m.from, m.to);
    return { ok: true };
  }) } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const beats = () => messages.filter((m): m is Extract<FpMessage, { op: 'beat' }> => m.op === 'beat');

describe('footprint tracking across short visits and lifecycle changes', () => {
  it('saves the actual five-second visit before the first periodic heartbeat', () => {
    const { events } = page(), from = Date.now();
    vi.advanceTimersByTime(5000); events.dispatchEvent(new Event('pagehide'));
    expect(beats()).toEqual([{ margin: 'fp', op: 'beat', from, to: from + 5000 }]);
  });
  it('short visits collectively light a day without requiring one fifteen-second visit', () => {
    for (let i = 0; i < 16; i++) {
      const { events } = page(); vi.advanceTimersByTime(5000); events.dispatchEvent(new Event('pagehide'));
    }
    expect(Object.values(data).reduce((sum, day) => sum + day.s, 0)).toBeGreaterThanOrEqual(60);
  });
  it('visibility hiding and pagehide do not send the same remainder twice', () => {
    const { events, doc } = page(); vi.advanceTimersByTime(5000);
    doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); events.dispatchEvent(new Event('pagehide'));
    expect(beats()).toHaveLength(1);
    vi.mocked(every).mock.calls.at(-1)![1](); expect(beats()).toHaveLength(1);
  });
  it('does not record a hidden silent page, but does record audible background playback', () => {
    page(false); vi.advanceTimersByTime(15000); vi.mocked(every).mock.calls.at(-1)![1]();
    expect(beats()).toHaveLength(0);
    page(false, true); vi.advanceTimersByTime(15000); vi.mocked(every).mock.calls.at(-1)![1]();
    expect(beats()).toHaveLength(1); expect(beats()[0].to - beats()[0].from).toBe(15000);
  });
  it('keeps all four slots when an audible page hides at 1s and returns at 14s', () => {
    const { doc } = page(true, true);
    const tick = vi.mocked(every).mock.calls.at(-1)![1];
    vi.advanceTimersByTime(1000);
    doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(13000);
    doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1000); tick();
    for (let i = 0; i < 3; i++) { vi.advanceTimersByTime(15000); tick(); }
    expect(Object.values(data)[0].s).toBe(60);
  });
  it('covers a throttled audible minute, with no duplicate time on pagehide or another tab', () => {
    const { doc, events } = page(true, true);
    const tick = vi.mocked(every).mock.calls.at(-1)![1];
    doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60000); tick();
    expect(Object.values(data)[0].s).toBe(60);
    events.dispatchEvent(new Event('pagehide'));
    expect(beats()).toHaveLength(1);
    expect(applyBeat(data, slots, Date.now() - 60000, Date.now())).toBe(0);
  });
  it('flushes only the audible tail on returning or leaving before the next tick', () => {
    const { doc, events } = page(true, true);
    doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(10000); events.dispatchEvent(new Event('pagehide'));
    expect(Object.values(data)[0]?.s).toBe(15);
    const muted = page(true, true);
    muted.doc.querySelectorAll = () => [{ paused: false, ended: false, readyState: 4, muted: true, volume: 1 }];
    muted.doc.visibilityState = 'hidden'; muted.doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60000); vi.mocked(every).mock.calls.at(-1)![1]();
    muted.doc.visibilityState = 'visible'; muted.doc.dispatchEvent(new Event('visibilitychange'));
    expect(beats()).toHaveLength(1);
  });
  it('does not count time spent away when a page is restored from bfcache', () => {
    const { events } = page(); vi.advanceTimersByTime(5000); events.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(60000);
    const restored = new Event('pageshow'); Object.defineProperty(restored, 'persisted', { value: true }); events.dispatchEvent(restored);
    vi.advanceTimersByTime(5000); events.dispatchEvent(new Event('pagehide'));
    expect(beats()).toHaveLength(2); expect(beats().map(m => m.to - m.from)).toEqual([5000, 5000]);
  });
  it.each(['ended', 'pause', 'volumechange'])('settles the previous 55s on %s before a throttled tick', event => {
    const { doc, media } = page(false, true);
    const from = Date.now();
    vi.advanceTimersByTime(55000);
    if (event === 'ended') media.ended = true;
    else if (event === 'pause') media.paused = true;
    else media.muted = true;
    doc.dispatchEvent(new Event(event));
    vi.advanceTimersByTime(5000); vi.mocked(every).mock.calls.at(-1)![1]();
    expect(beats()).toEqual([{ margin: 'fp', op: 'beat', from, to: from + 55000 }]);
  });
  it('tracks only the adopted listening player, including mute, pause, restart and close', () => {
    const { doc, frame } = page(false);
    const v = { paused: false, ended: false, readyState: 4, muted: false, volume: 1, play: vi.fn(), pause: vi.fn() };
    const child = Object.assign(new EventTarget(), {
      querySelector: () => ({ querySelectorAll: () => [v] }),
      querySelectorAll: () => { throw new Error('only inspect the primary player'); },
    });
    const tick = vi.mocked(every).mock.calls.at(-1)![1];
    vi.advanceTimersByTime(15000); tick(); // a pending player isn't marked
    expect(beats()).toHaveLength(0);
    frame.contentDocument = child; doc.dispatchEvent(new Event('margin:listening-change'));
    const from = Date.now();
    vi.advanceTimersByTime(55000);
    v.volume = 0; child.dispatchEvent(new Event('volumechange'));
    vi.advanceTimersByTime(5000); tick();
    expect(beats()).toEqual([{ margin: 'fp', op: 'beat', from, to: from + 55000 }]);
    v.volume = 1; child.dispatchEvent(new Event('volumechange'));
    vi.advanceTimersByTime(3000); v.paused = true; child.dispatchEvent(new Event('pause'));
    vi.advanceTimersByTime(6000); v.paused = false; child.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(7000); frame.contentDocument = null; doc.dispatchEvent(new Event('margin:listening-change'));
    child.dispatchEvent(new Event('playing')); vi.advanceTimersByTime(15000); tick();
    expect(beats().map(m => m.to - m.from)).toEqual([55000, 3000, 7000]);
  });
  it('does not flush a suspended or idle interval as active time', () => {
    const { events } = page(); vi.advanceTimersByTime(120000); events.dispatchEvent(new Event('pagehide'));
    expect(beats()).toHaveLength(0);
  });
});
