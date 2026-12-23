import type { Browser, HTTPRequest, Page } from 'puppeteer';
import { asBuffer, bounded, withDeadline } from '../shared/runtime';
import { renderChatheadPng } from '../cards/chathead';
import { animateDialogue, type DialogueAnimation } from '../cards/dialogue-animation';
import { npcPortraits } from '../cards/npc-portraits';
import { questArt } from '../cards/quest-art';
import { IconCache, type IconCacheOptions } from '../cards/icons';
import { CARD_CELLS, loadSkillSheets, SKILL_CELL, type SkillSheets } from '../cards/skill-icons';
import { CARD_PAGE_HTML, MAX_ICON_CACHE } from '../cards/renderer';
import { cardUnlocks } from '../cards/skill-unlocks';
import { inventorySupplies } from '../cards/inventory-supplies';
import {
  CARD_DEVICE_SCALE,
  CARD_MIN_HEIGHT,
  CARD_SIZES,
  type CardDataMap,
  type CardKind,
  cardIconIds,
  isCardKind,
  CardDataError,
  validateCardData,
} from '../cards/schema';

export interface CardTabOptions extends IconCacheOptions {
  drawTimeoutMs?: number;
  encodeDialogue?: typeof animateDialogue;
  /** Recycle the card tab Page after this many successful draws (0 disables). Default: DEFAULT_RECYCLE_AFTER_DRAWS. */
  recycleAfterDraws?: number;
  /** The skill icon sheets. Default: read from the vendor submodule. */
  skillSheets?: SkillSheets;
}

export interface CardTab {
  /** Optional PNG of the game view, equipment portrait or nearby map. */
  draw<K extends CardKind>(kind: K, data: CardDataMap[K], frame?: Uint8Array | null): Promise<Uint8Array>;
  close(): Promise<void>;
}

// The card page loads nothing from the network. Icons reach it as data: URLs from the
// IconCache in this process, so every request that is not about: or data: is aborted.
export function allowCardRequest(url: string): boolean {
  return url.startsWith('data:') || url === 'about:blank';
}

/** The picture height for a content height from the page: a whole number from CARD_MIN_HEIGHT to max. */
export function cardHeight(content: unknown, max: number): number {
  const h = typeof content === 'number' && Number.isFinite(content) ? Math.ceil(content) : max;
  return Math.max(CARD_MIN_HEIGHT, Math.min(max, h));
}

class CardDrawTimeoutError extends Error {}

// puppeteer holds one lock for the whole browser while page.screenshot() runs. page.close() and
// browser.newPage() wait for that lock, so a hung screenshot also blocks the replacement page
// and each new page of the game tab. The CDP command Page.close takes no lock. It closes the
// page, the hung screenshot rejects, and the lock is free again.
function discardStuckPage(p: Page): void {
  void (async () => {
    try {
      const session = await p.createCDPSession();
      await session.send('Page.close');
    } catch { /* close() below is the fallback */ }
    await p.close().catch(() => {});
  })();
}

export function packWireIcons(cache: Map<string, string>, iconMap: Record<string, string>): Record<string, string | 1> {
  const wire: Record<string, string | 1> = {};
  for (const k of Object.keys(iconMap)) {
    const v = iconMap[k];
    if (typeof v !== 'string' || !v.startsWith('data:image/png;base64,')) continue;
    let out: string | 1;
    if (cache.get(k) === v) {
      cache.delete(k);
      cache.set(k, v);
      out = 1;
    } else {
      cache.delete(k);
      cache.set(k, v);
      out = v;
      while (cache.size > MAX_ICON_CACHE) {
        cache.delete(cache.keys().next().value!);
      }
    }
    Object.defineProperty(wire, k, { value: out, enumerable: true, configurable: true, writable: true });
  }
  return wire;
}

export const MAX_PENDING_DRAWS = 16;
export const DEFAULT_CARD_DRAW_TIMEOUT_MS = 15_000;
export const DEFAULT_RECYCLE_AFTER_DRAWS = 100;

export async function openCardTab(browser: Browser, opts: CardTabOptions = {}): Promise<CardTab> {
  const icons = new IconCache(opts);
  const lifetime = new AbortController();
  const portraits = npcPortraits(undefined, lifetime.signal);
  const journal = questArt(undefined, lifetime.signal);
  const drawTimeoutMs = opts.drawTimeoutMs ?? DEFAULT_CARD_DRAW_TIMEOUT_MS;
  const recycleAfterDraws = opts.recycleAfterDraws ?? DEFAULT_RECYCLE_AFTER_DRAWS;
  const sheets = opts.skillSheets ?? loadSkillSheets();
  let closed = false;
  let closing: Promise<void> | null = null;
  let drawsOnPage = 0;
  // One local portrait per tab. A change in equipment or appearance invalidates it.
  let portrait: { key: string; png: Promise<string> } | undefined;
  function receiptPortrait(head: NonNullable<CardDataMap['instruction_receipt']['chathead']>) {
    const key = JSON.stringify(head);
    if (portrait?.key === key) return portrait.png;
    const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500)]);
    const png = renderChatheadPng(head, deadline).then(bytes => 'data:image/png;base64,' + asBuffer(bytes).toString('base64'));
    portrait = { key, png };
    void png.catch(() => { if (portrait?.png === png) portrait = undefined; });
    return png;
  }

  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    withDeadline(p, drawTimeoutMs, () => new CardDrawTimeoutError(`card draw timed out after ${drawTimeoutMs} ms`));

  async function initPage(isStale?: () => boolean): Promise<Page> {
    const p: Page = await browser.newPage();
    try {
      await p.setJavaScriptEnabled(true);
      await p.setRequestInterception(true);
      p.on('request', (req: HTTPRequest) => {
        if (req.isInterceptResolutionHandled()) return;
        if (allowCardRequest(req.url())) void req.continue().catch(() => {});
        else void req.abort('blockedbyclient').catch(() => {});
      });
      p.on('close', () => { if (page === p) { page = null; drawsOnPage = 0; } });
      p.on('error', () => { if (page === p) { page = null; drawsOnPage = 0; void p.close().catch(() => {}); } });
      await p.goto('about:blank');
      await p.setContent(CARD_PAGE_HTML, { waitUntil: 'load' });
      const ready = await p.evaluate(() => typeof (window as unknown as { renderCard?: unknown }).renderCard === 'function');
      if (!ready) throw new Error('card page script did not load');
      await p.evaluate(
        (s, c, z) => (window as unknown as { loadSkillIcons(s: unknown, c: unknown, z: number): Promise<number> }).loadSkillIcons(s, c, z),
        sheets as Record<string, string>, CARD_CELLS, SKILL_CELL,
      );
      if (closed || isStale?.()) {
        await p.close().catch(() => {});
        throw new Error('card tab draw cancelled');
      }
      return p;
    } catch (err) {
      await p.close().catch(() => {});
      throw err;
    }
  }

  let page: Page | null = null;
  {
    let initStale = false;
    const initP = initPage(() => initStale);
    initP.then(p => { if (closed || initStale) void p.close().catch(() => {}); }, () => {});
    try {
      page = await withTimeout(initP);
      drawsOnPage = 0;
    } catch (err) {
      initStale = true;
      throw err;
    }
  }

  async function ensurePage(isStale: () => boolean): Promise<Page> {
    if (page && !page.isClosed?.()) return page;
    page = null;
    drawsOnPage = 0;
    const pInit = initPage(isStale);
    pInit.then(p => { if (closed || isStale()) void p.close().catch(() => {}); }, () => {});
    const p = await pInit;
    if (closed || isStale()) {
      void p.close().catch(() => {});
      throw new Error('card tab draw cancelled');
    }
    page = p;
    drawsOnPage = 0;
    return p;
  }

  // One page draws one card at a time.
  let chain: Promise<unknown> = Promise.resolve();
  // One encoder per tab. It uses only the captured pixels and portrait rectangles.
  let encoding: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let drawingPage: Page | null = null;
  const lastViewport = new WeakMap<Page, { width: number; height: number }>();
  const sentIcons = new WeakMap<Page, Map<string, string>>();

  async function drawNow<K extends CardKind>(
    kind: K,
    data: CardDataMap[K],
    iconMap: Record<string, string>,
    frame?: Uint8Array | null,
    isStale: () => boolean = () => false,
  ): Promise<Uint8Array | DialogueAnimation> {
    if (closed) throw new Error('card tab is closed');
    const activePage = await ensurePage(isStale);
    drawingPage = activePage;
    try {
      // The game tab opens a new page when it starts and each time it parks, and that page takes
      // the front. On Linux, a tab that is not at the front makes no new picture after its
      // content changes, so Page.captureScreenshot never returns. The game tab does not need the
      // front: the client has no requestAnimationFrame loop, the launch flags disable throttling,
      // and the wait for the client polls on a timer (CLIENT_POLL_MS in game-tab.ts).
      await activePage.bringToFront?.();
      const { width, height: maxHeight } = CARD_SIZES[kind];
      const prevViewport = lastViewport.get(activePage);
      if (!prevViewport || prevViewport.width !== width || prevViewport.height !== maxHeight) {
        await activePage.setViewport({ width, height: maxHeight, deviceScaleFactor: CARD_DEVICE_SCALE });
        lastViewport.set(activePage, { width, height: maxHeight });
      }
      const view = frame && (kind === 'instruction_receipt' || kind === 'live_status' || kind === 'nearby' || kind === 'equipment')
        ? `data:image/png;base64,${asBuffer(frame).toString('base64')}`
        : null;
      let pageCache = sentIcons.get(activePage);
      if (!pageCache) {
        pageCache = new Map();
        sentIcons.set(activePage, pageCache);
      }
      const wireIcons = packWireIcons(pageCache, iconMap);
      const content = await activePage.evaluate(
        (k, d, i, v) => (window as unknown as { renderCard(k: string, d: unknown, i: unknown, v: string | null): Promise<number> }).renderCard(k, d, i, v),
        kind,
        data as unknown as Record<string, unknown>,
        wireIcons,
        view,
      );
      // The picture is as high as the card content, between the minimum and the largest height.
      const height = cardHeight(content, maxHeight);
      const png = await activePage.screenshot({ type: 'png', clip: { x: 0, y: 0, width, height }, omitBackground: false });
      const card = kind === 'dialogue' ? data as CardDataMap['dialogue'] : undefined;
      const portraits = card?.lines.some(line => line.sequence !== undefined)
        ? await activePage.evaluate(() => Array.from(document.querySelectorAll('.dialogue .chat'), row => {
          const box = row.querySelector('img')?.getBoundingClientRect();
          const px = (n: number) => Math.round(n * window.devicePixelRatio);
          return box ? { x: px(box.left), y: px(box.top), size: px(box.width) } : null;
        })).catch(() => null) : null;
      await activePage.evaluate(() => {
        (window as unknown as { clearCard?: () => void }).clearCard?.();
      }).catch(() => {});
      const still = new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
      if (card && portraits?.some(Boolean)) return { card, png: still, portraits };
      return still;
    } finally {
      if (drawingPage === activePage) drawingPage = null;
    }
  }

  return {
    async draw(kind, data, frame) {
      if (closed) throw new Error('card tab is closed');
      if (!isCardKind(kind)) throw new CardDataError(`unknown card kind: ${String(kind)}`);
      const validData = validateCardData(kind, data);
      if (pending >= MAX_PENDING_DRAWS) {
        throw new Error(`card tab queue full (${MAX_PENDING_DRAWS})`);
      }
      pending++;
      try {
        // Fetch icons before entering the serialized Chromium draw chain so slow icon hosts
        // neither stall other queued draws nor eat into drawTimeoutMs.
        const dialogue = kind === 'dialogue' ? validData as CardDataMap['dialogue'] : undefined;
        const head = kind === 'instruction_receipt' ? (validData as CardDataMap['instruction_receipt']).chathead : dialogue?.chathead;
        const opponent = kind === 'live_status' ? (validData as CardDataMap['live_status']).opponent : undefined;
        const npcs = kind === 'nearby' ? (validData as CardDataMap['nearby']).npcs.filter(n => !n.tackle) : opponent ? [opponent] : dialogue?.lines.filter(l => l.npcId !== undefined) ?? [];
        const unlocks = cardUnlocks(kind, validData);
        const supplies = kind === 'inventory' ? inventorySupplies(validData as CardDataMap['inventory']) : undefined;
        const ids = [...new Set([...cardIconIds(kind, validData), ...unlocks.flatMap(u => u.items)])];
        if (supplies?.staffId !== undefined && !ids.includes(supplies.staffId)) ids.push(supplies.staffId);
        const quests = kind === 'quests' ? [...(validData as CardDataMap['quests']).active ?? [], ...(validData as CardDataMap['quests']).completed]
          : kind === 'board' ? (validData as CardDataMap['board']).notes.flatMap(n => (n.icon && 'quest' in n.icon ? [{ name: n.icon.quest }] : []))
          : kind === 'story' ? (validData as CardDataMap['story']).feats.flatMap(f => (f.kind === 'quest' && f.name ? [{ name: f.name }] : []))
          : kind === 'instruction_receipt' ? (validData as CardDataMap['instruction_receipt']).questCompletions : undefined;
        const [iconMap, face, npcIcons, questIcons] = await Promise.all([
          icons.getMany(ids),
          head && bounded(receiptPortrait(head), 2500),
          npcs.length ? bounded(portraits(npcs), 2500) : undefined,
          quests?.length ? journal(quests) : undefined,
        ]);
        if (questIcons) Object.assign(iconMap, questIcons);
        if (npcIcons) Object.assign(iconMap, npcIcons);
        if (face) iconMap.portrait = face;
        if (closed) throw new Error('card tab is closed');
        // The timeout runs inside the queue so waiting behind another draw does not exhaust it; on a
        // timeout the stuck page is discarded and replaced so later draws cannot wedge. A capture can hang
        // when a page of the game tab opens during it, so the card gets one more draw on the new page. Two
        // draws take less time than the client waits (client.ts).
        const attempt = async (again: boolean): Promise<Uint8Array | DialogueAnimation> => {
          if (closed) throw new Error('card tab is closed');
          let timedOut = false;
          try {
            const rendered = supplies ? { ...validData, supplies } : unlocks.length ? { ...validData, unlocks } : validData;
            const png = await withTimeout(drawNow(kind, rendered, iconMap, frame, () => timedOut));
            drawsOnPage++;
            if (recycleAfterDraws > 0 && drawsOnPage >= recycleAfterDraws && !closed && page) {
              const old = page;
              const canClose = typeof browser.pages === 'function'
                ? (await browser.pages().catch(() => [])).length > 1
                : true;
              if (canClose) {
                page = null;
                drawsOnPage = 0;
                await old.close().catch(() => {});
              } else {
                let recycleStale = false;
                const recycleInit = initPage(() => recycleStale);
                recycleInit.then(fresh => {
                  if (closed || recycleStale) void fresh.close().catch(() => {});
                }, () => {});
                try {
                  const fresh = await withTimeout(recycleInit);
                  if (closed || recycleStale) {
                    void fresh.close().catch(() => {});
                  } else {
                    page = fresh;
                    drawsOnPage = 0;
                    await old.close().catch(() => {});
                  }
                } catch {
                  recycleStale = true;
                }
              }
            }
            return png;
          } catch (err) {
            if (err instanceof CardDrawTimeoutError) {
              timedOut = true;
              if (!closed) {
                const stuck = page;
                page = null;
                drawsOnPage = 0;
                if (stuck) discardStuckPage(stuck);
                let recoveryStale = false;
                const recoveryInit = initPage(() => recoveryStale);
                recoveryInit.then(fresh => {
                  if (closed || recoveryStale) void fresh.close().catch(() => {});
                }, () => {});
                try {
                  const fresh = await withTimeout(recoveryInit);
                  if (closed || recoveryStale) void fresh.close().catch(() => {});
                  else {
                    page = fresh;
                    drawsOnPage = 0;
                  }
                } catch {
                  recoveryStale = true;
                  /* next draw will retry initPage */
                }
                if (again && page && !closed) return attempt(false);
              }
            } else if (!(err instanceof CardDataError)) {
              const broken = page;
              page = null;
              drawsOnPage = 0;
              void broken?.close().catch(() => {});
            }
            throw err;
          }
        };
        const run = chain.then(() => attempt(true));
        chain = run.then(() => {}, () => {});
        const result = await run;
        if (result instanceof Uint8Array) return result;
        const gif = encoding.then(() => closed ? result.png :
          (opts.encodeDialogue ?? animateDialogue)(result, lifetime.signal)).catch(() => result.png);
        encoding = gif.then(() => {}, () => {});
        return await gif;
      } finally {
        pending--;
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      lifetime.abort();
      const p = page;
      const active = drawingPage;
      page = null;
      drawingPage = null;
      if (p && active === p) {
        closing = (async () => {
          try {
            const session = await p.createCDPSession();
            await session.send('Page.close');
          } catch { /* fallback to close() below */ }
          await p.close().catch(() => {});
        })();
      } else {
        closing = p ? p.close().catch(() => {}) : Promise.resolve();
      }
      return closing;
    },
  };
}
