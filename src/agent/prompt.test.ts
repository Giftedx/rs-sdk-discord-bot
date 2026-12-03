import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lookupApi, systemPrompt } from './prompt';

const REAL_API_MD = resolve(import.meta.dir, '..', '..', 'vendor', 'rs-sdk', 'sdk', 'API.md');

describe('prompt', () => {
  test('systemPrompt strips box-unreachable HTTP/lifecycle methods while keeping valid SDK methods', () => {
    const sampleApi = [
      '# SDK API Reference',
      '## BotSDK (low-level)',
      '### Connection & Subscriptions',
      '| Signature | Description |',
      '|---|---|',
      '| `async connect(): Promise<void>` | Connect to gateway. |',
      '| `async disconnect(): Promise<void>` | Disconnect from gateway. |',
      '| `isConnected(): boolean` | Check if WebSocket is connected. |',
      '### Other',
      '| Signature | Description |',
      '|---|---|',
      '| `async checkBotStatus(): Promise<BotStatus>` | Check status via HTTP. |',
      '| `async launchBrowser(): Promise<void>` | Launch native browser. |',
      '| `async sendScreenshot(): Promise<string>` | Take screenshot. |',
      '| `async getGEAvailability(): Promise<GEAvailability>` | GE HTTP check. |',
      '| `async getMarketItems(): Promise<MarketItems>` | GE items HTTP. |',
      '| `async getMarketItem(id: number): Promise<MarketQuote>` | GE item HTTP. |',
      '| `async getMarketHistory(id: number): Promise<MarketHistory>` | GE history HTTP. |',
      '| `async chopTree(): Promise<void>` | Chop a tree. |',
    ].join('\n');

    const sys = systemPrompt(sampleApi);
    for (const removed of [
      'launchBrowser', 'connect()', 'disconnect()', 'checkBotStatus', 'sendScreenshot',
      'getGEAvailability', 'getMarketItems', 'getMarketItem', 'getMarketHistory',
    ]) {
      expect(sys).not.toContain(removed);
    }
    expect(sys).toContain('isConnected()');
    expect(sys).toContain('chopTree()');
  });

  test('systemPrompt is static across calls, includes Runtime Rails, Members guidance, and new tool/diary docs', () => {
    const a = systemPrompt('# API', { wake: 'instruction', personality: 'Brave explorer.' });
    const b = systemPrompt('# API', { wake: 'instruction', personality: 'Brave explorer.' });
    expect(a).toBe(b);

    for (const token of [
      'Members areas and content',
      'lookup_game_data',
      'find_source',
      'inspect_npc',
      'edit_script',
      'restore_script',
      'set_goal',
      'post',
      'set_timer',
      'list_timers',
      'cancel_timer',
      'helpers.timeLeftMs()',
      'helpers.shouldWrapUp()',
      'helpers.fail(',
      'Runtime Rails',
      'protections',
      'Spells',
      'PRAYER_NAMES',
      'FindOptions',
      'skip repetitive timer-fired noise',
    ]) {
      expect(a).toContain(token);
    }
  });

  test('lookupApi indexes Runtime Rails and avoids truncating matches in large sections or type definitions', () => {
    const railsHits = [
      lookupApi('# API', 'Spells'),
      lookupApi('# API', 'PRAYER_NAMES'),
      lookupApi('# API', 'FindOptions'),
      lookupApi('# API', 'protections'),
      lookupApi('# API', 'timeLeftMs'),
    ];
    expect(railsHits[0]).toContain('WIND_STRIKE');
    expect(railsHits[0]).toContain('HIGH_ALCHEMY');
    expect(railsHits[1]).toContain('protect_from_melee');
    expect(railsHits[2]).toContain('withOption');
    expect(railsHits[3]).toContain('protections.signal');
    expect(railsHits[4]).toContain('shouldWrapUp');

    // Large section with match at the very bottom: line-aware extraction must keep the matching row.
    const fillerRows = Array.from({ length: 80 }, (_, i) => `| \`async filler${i}(): Promise<void>\` | Long filler description number ${i} padding out the markdown table past 4000 characters. |`).join('\n');
    const bigApi = [
      '### Raw Actions',
      '| Signature | Description |',
      '|---|---|',
      fillerRows,
      '| `async sendFindPath(destX: number, destZ: number): Promise<void>` | Find path to destination. |',
      '## Result and state types',
      '### PlayerState',
      '```ts\ninterface PlayerState { worldX: number; worldZ: number; }\n```',
    ].join('\n');

    const bottomHit = lookupApi(bigApi, 'sendFindPath');
    expect(bottomHit).toContain('### Raw Actions');
    expect(bottomHit).toContain('sendFindPath');

    const typeHit = lookupApi(bigApi, 'PlayerState');
    expect(typeHit).toContain('interface PlayerState');
    expect(typeHit).toContain('worldZ: number;');
  });

  test.skipIf(!existsSync(REAL_API_MD))('lookupApi returns complete type definitions from real vendor/rs-sdk/sdk/API.md', () => {
    const api = readFileSync(REAL_API_MD, 'utf8');
    const botState = lookupApi(api, 'BotWorldState');
    expect(botState).toContain('### BotWorldState');
    expect(botState).toContain('opFeedback?: OpFeedbackState;');

    const findPath = lookupApi(api, 'sendFindPath');
    expect(findPath).toContain('sendFindPath');
  });
});
