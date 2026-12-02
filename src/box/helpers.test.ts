import { describe, expect, test } from 'bun:test';
import { depositAllExcept, type HelperSdk } from './helpers';

const invItem = (slot: number, name: string, id = slot + 100) => ({
  slot,
  id,
  name,
  count: 1,
  optionsWithIndex: [{ text: 'Use', opIndex: 1 }],
});

const alivePlayer = () => ({
  name: 'p',
  combatLevel: 3,
  hp: 10,
  maxHp: 10,
  x: 0,
  z: 0,
  worldX: 3092,
  worldZ: 3243,
  level: 0,
  runEnergy: 100,
  runWeight: 0,
  animId: -1,
  spotanimId: -1,
  isDead: false,
  lifeId: 0,
  respawnCount: 0,
  lastDeathTick: null,
  combat: { inCombat: false, targetIndex: -1, targetType: 'none' as const, lastDamageTick: -1 },
});

describe('depositAllExcept', () => {
  test('deposits non-kept items, skips kept and already-attempted items, and reports counts', async () => {
    const items = [
      invItem(0, 'Bronze axe', 1),
      invItem(1, 'Logs', 2),
      invItem(2, 'Oak logs', 3),
      invItem(3, 'Coins', 4),
    ];
    const depositedNames: string[] = [];
    const logs: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;
    const bot = {
      depositItem: async (target: { id: number; name: string } | string | RegExp) => {
        const name = typeof target === 'object' && target !== null && 'name' in target ? target.name : String(target);
        depositedNames.push(name);
        if (name === 'Oak logs') return { success: false, message: 'bank full' };
        const idx = items.findIndex(it => it.name === name);
        if (idx >= 0) items.splice(idx, 1);
        return { success: true };
      },
    };

    const res = await depositAllExcept(bot, sdk, /axe|coins/i, { log: l => logs.push(l) });
    expect(depositedNames).toEqual(['Logs', 'Oak logs']);
    expect(res).toEqual({ deposited: 1, failed: 1, remaining: 3 });
    expect(logs).toEqual(['deposit Oak logs: bank full']);
  });

  test('keeps every matching item when keep is a global or sticky RegExp', async () => {
    for (const keep of [/axe/gi, /\w+ axe/y]) {
      const items = [invItem(0, 'Iron axe', 1), invItem(1, 'Bronze axe', 2), invItem(2, 'Logs', 3)];
      const depositedNames: string[] = [];
      const sdk = {
        getState: () => ({ player: alivePlayer() }),
        getInventory: () => items,
      } as unknown as HelperSdk;
      const bot = {
        depositItem: async (target: { id: number; name: string } | string | RegExp) => {
          const name = typeof target === 'object' && target !== null && 'name' in target ? target.name : String(target);
          depositedNames.push(name);
          items.splice(items.findIndex(it => it.name === name), 1);
          return { success: true };
        },
      };
      const res = await depositAllExcept(bot, sdk, keep, { log: () => {} });
      expect(depositedNames).toEqual(['Logs']);
      expect(res).toEqual({ deposited: 1, failed: 0, remaining: 2 });
    }
  });

  test('breaks when deadline is reached before or during deposit loop', async () => {
    const items = [invItem(0, 'Logs', 1), invItem(1, 'Trout', 2), invItem(2, 'Coal', 3)];
    const deposited: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    // Already expired before first deposit:
    const expiredRes = await depositAllExcept(
      { depositItem: async () => { deposited.push('unexpected'); return { success: true }; } },
      sdk,
      () => false,
      { deadline: Date.now() - 1 },
    );
    expect(deposited).toEqual([]);
    expect(expiredRes).toEqual({ deposited: 0, failed: 0, remaining: 3 });

    // Expires after first deposit:
    let deadline = Date.now() + 60_000;
    const midRes = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          deposited.push(item.name);
          items.shift();
          deadline = Date.now() - 1;
          return { success: true };
        },
      },
      sdk,
      () => false,
      { get deadline() { return deadline; } },
    );
    expect(deposited).toEqual(['Logs']);
    expect(midRes).toEqual({ deposited: 1, failed: 0, remaining: 2 });
  });

  test('stops after maxDeposits attempts', async () => {
    const items = [
      invItem(0, 'Logs', 1),
      invItem(1, 'Trout', 2),
      invItem(2, 'Coal', 3),
      invItem(3, 'Iron ore', 4),
    ];
    const deposited: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    const res = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          deposited.push(item.name);
          items.shift();
          return { success: true };
        },
      },
      sdk,
      () => false,
      { maxDeposits: 2 },
    );
    expect(deposited).toEqual(['Logs', 'Trout']);
    expect(res).toEqual({ deposited: 2, failed: 0, remaining: 2 });
  });

  test('breaks out of loop when deposit fails and player state is absent', async () => {
    const items = [
      invItem(0, 'Logs', 1),
      invItem(1, 'Trout', 2),
      invItem(2, 'Coal', 3),
    ];
    const attempted: string[] = [];
    const logs: string[] = [];
    let connected = true;
    const sdk = {
      getState: () => (connected ? { player: alivePlayer() } : { player: null }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    const res = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          attempted.push(item.name);
          connected = false;
          return { success: false, message: 'disconnected' };
        },
      },
      sdk,
      () => false,
      { log: l => logs.push(l) },
    );
    expect(attempted).toEqual(['Logs']);
    expect(res).toEqual({ deposited: 0, failed: 1, remaining: 3 });
    expect(logs).toEqual(['deposit Logs: disconnected']);
  });
});
