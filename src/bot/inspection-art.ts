import { renderOutfit } from '../cards/outfit';
import { renderChathead } from '../cards/chathead';
import { renderRouteMap, type MapPoint, type NearbyMarker } from '../cards/route-map';
import { isCardFrame } from '../cards/schema';
import type { Route } from '../discord/banner';
import { bounded, errText } from '../shared/runtime';
import type { GuildContext, Inspection } from './guild-context';

// Only show a trail from this instruction and this exact game position.
export function nearbyPoints(point: MapPoint, id: number | null, route?: Route): MapPoint[] {
  const end = route?.points.at(-1);
  if (route && route.instruction === id && end && end.level === point.level && end.x === point.x && end.z === point.z) {
    return route.points.slice();
  }
  return [point];
}

// One entry per picture per guild. Share work across simultaneous button clicks.
function cachedPicture() {
  let last: { key: string; png: Promise<Uint8Array> } | undefined;
  return (key: string, draw: () => Promise<Uint8Array>) => {
    if (last?.key === key) return last.png;
    const png = draw();
    last = { key, png };
    void png.catch(() => {
      if (last?.png === png) last = undefined;
    });
    return png;
  };
}

export async function equippedHead(ctx: GuildContext, headId: number | undefined) {
  if (!ctx.cfg.gameAvatar || ctx.stopping || !ctx.link.chathead) return;
  const head = await ctx.link.chathead();
  // The equipment snapshot and the client portrait can span a helmet swap.
  if (!head || head.hat !== (headId === undefined ? 0 : 512 + headId) || ctx.stopping) return;
  return head;
}

export function inspectionArt(ctx: GuildContext) {
  const portrait = cachedPicture();
  const map = cachedPicture();
  return {
    equipment: async (gear: readonly { slot: number; id: number }[]) => {
      if (!ctx.cfg.gameAvatar || ctx.stopping) return;
      const outfit = await ctx.link.outfit?.().catch(() => null);
      if (ctx.stopping) return;
      if (outfit) {
        // Keep the list during a swap. Ring and ammo have no visible model.
        const matches = outfit.parts.every((code, slot) => {
          const item = gear.find(it => it.slot === slot);
          return item ? code === item.id + 512 : code < 512;
        });
        if (!matches) return;
        return portrait(JSON.stringify(outfit), () => renderOutfit(outfit));
      }
      const headId = gear.find(it => it.slot === 0)?.id;
      const head = await equippedHead(ctx, headId);
      if (!head) return;
      return portrait(JSON.stringify(head), async () => (await renderChathead(head)).png);
    },
    nearby: (point: MapPoint, markers: NearbyMarker[] = []) => {
      if (
        !ctx.cfg.gameBanner ||
        ![point.x, point.z, point.level].every(Number.isInteger) ||
        point.x <= 0 ||
        point.z <= 0 ||
        point.x >= 16384 ||
        point.z >= 16384 ||
        point.level < 0 ||
        point.level > 3
      )
        return;
      const points = nearbyPoints(point, ctx.current?.row.id ?? null, ctx.art?.routes.get(ctx.guildCfg.name));
      return () => map(JSON.stringify([points, markers]), () => renderRouteMap(points, 'nearby', markers));
    },
  };
}

export function drawInspection(ctx: GuildContext, { req, art }: Inspection) {
  return ctx.cardSemaphore
    .acquire(async () => {
      if (ctx.stopping) return null;
      const png = art ? await bounded(Promise.resolve().then(art), 3000) : undefined;
      if (ctx.stopping) return null;
      return ctx.link.drawCard(req.kind, req.data as never, png && isCardFrame(png) ? png : undefined);
    })
    .catch((err) => {
      ctx.log(`${req.kind} card not drawn: ${errText(err)}`);
      return null;
    });
}
