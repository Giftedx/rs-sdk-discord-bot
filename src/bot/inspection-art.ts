import { renderOutfit } from '../cards/outfit';
import { renderChathead } from '../cards/chathead';
import { renderMapPicture, type MapPicture, type MapPoint, type NearbyMarker } from '../cards/route-map';
import { isCardFrame, isCardGif, type EquipmentCard } from '../cards/schema';
import type { Route } from '../discord/banner';
import { bounded, errText } from '../shared/runtime';
import { regionName } from '../shared/regions';
import type { GuildContext, Inspection } from './guild-context';

// Transparent pixel reserves the figure area in the normal equipment layout.
const emptyFigure = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64');
const EQUIPMENT_MS = 10_000;
const MAP_MS = 3000;

export function inspectionFilename(kind: string, bytes: Uint8Array) {
  return kind + ((kind === 'equipment' || kind === 'dialogue') && isCardGif(bytes) ? '.gif' : '.png');
}

// Only show a trail from this instruction and this exact game position.
export function nearbyPoints(point: MapPoint, id: number | null, route?: Route): MapPoint[] {
  const end = route?.points.at(-1);
  if (route && route.instruction === id && end && end.level === point.level && end.x === point.x && end.z === point.z) {
    return route.points.slice();
  }
  return [point];
}

// One entry per picture per guild. Share work across simultaneous button clicks.
function cachedPicture<T = Uint8Array>() {
  let last: { key: string; png: Promise<T> } | undefined;
  return (key: string, draw: () => Promise<T>) => {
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
  const map = cachedPicture<MapPicture>();
  const animation = cachedPicture();
  return {
    equipment: async (gear: readonly { slot: number; id: number }[], data?: EquipmentCard) => {
      if (!ctx.cfg.gameAvatar || ctx.stopping) return;
      const deadline = AbortSignal.timeout(EQUIPMENT_MS);
      const outfit = await ctx.link.outfit?.().catch(() => null);
      if (ctx.stopping) return;
      if (outfit) {
        // Keep the list during a swap. Ring and ammo have no visible model.
        const matches = outfit.parts.every((code, slot) => {
          const item = gear.find(it => it.slot === slot);
          return item ? code === item.id + 512 : code < 512;
        });
        if (!matches) return;
        if (data) {
          const gif = await animation(JSON.stringify([outfit, data]), async () => {
            const background = await ctx.link.drawCard('equipment', data, emptyFigure);
            if (!background || ctx.stopping) throw new Error('Missing equipment background');
            return renderOutfit(outfit, background, deadline);
          }).catch(() => undefined);
          if (gif || ctx.stopping) return gif;
        }
        return portrait(JSON.stringify(outfit), () => renderOutfit(outfit, undefined, deadline));
      }
      const headId = gear.find(it => it.slot === 0)?.id;
      const head = await equippedHead(ctx, headId);
      if (!head) return;
      return portrait(JSON.stringify(head), async () => (await renderChathead(head, deadline)).png);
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
      return () => map(JSON.stringify([points, markers]), async () => {
        const picture = await renderMapPicture(points, 'nearby', markers, AbortSignal.timeout(MAP_MS));
        const area = regionName(point.x, point.z, point.level);
        return area === 'Unknown' ? picture : { ...picture, area: area + (point.level ? ' · Floor ' + point.level : '') };
      });
    },
  };
}

export function drawInspection(ctx: GuildContext, { req, art }: Inspection) {
  return ctx.cardSemaphore
    .acquire(async () => {
      if (ctx.stopping) return null;
      const picture = art ? await bounded(Promise.resolve().then(art), req.kind === 'equipment' ? EQUIPMENT_MS : MAP_MS) : undefined;
      if (ctx.stopping) return null;
      if (picture && !(picture instanceof Uint8Array)) {
        // Keep the legend tied to this exact map. Never mutate the request or expose map coordinates in facts.
        if (req.kind === 'nearby' && isCardFrame(picture.png)) {
          return ctx.link.drawCard('nearby', { ...req.data, area: picture.area, landmarks: picture.landmarks }, picture.png);
        }
        return ctx.link.drawCard(req.kind, req.data as never);
      }
      const png = picture;
      if (req.kind === 'equipment' && png && isCardGif(png)) return png;
      if (req.kind === 'dialogue' && req.data.lines.some(l => l.player) && !req.data.chathead && ctx.cfg.gameAvatar && ctx.link.chathead) {
        const face = await bounded(ctx.link.chathead(), 750);
        if (face) req.data.chathead = face;
      }
      return ctx.link.drawCard(req.kind, req.data as never, png && isCardFrame(png) ? png : undefined);
    })
    .catch((err) => {
      ctx.log(`${req.kind} card not drawn: ${errText(err)}`);
      return null;
    });
}
