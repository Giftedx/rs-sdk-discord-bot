import { createHash } from 'node:crypto';
import { renderChathead, type AvatarImages } from '../cards/chathead';
import type { Chathead } from '../shared/chathead';

export interface AvatarRecord { look: string; image: string; avatar: string; at: number; staticOnly: boolean }

interface AvatarOptions {
  read(): Promise<Chathead | null>;
  upload(uri: string): Promise<string | null>;
  load(): AvatarRecord | null;
  save(value: AvatarRecord): void;
  log(line: string): void;
  stopped(): boolean;
  now?(): number;
  render?(head: Chathead): Promise<AvatarImages>;
}

// One profile per server. Two consecutive reads reject transient outfits during equipment swaps.
export function avatarSync(o: AvatarOptions) {
  const now = o.now ?? Date.now;
  let last = o.load();
  let next = last ? last.at + 90_000 : 0;
  let pending = '';
  let busy = false;
  let failures = 0;
  const key = (h: Chathead) => createHash('sha256').update(JSON.stringify([
    'v2', h.gender, h.hat, h.cape === 4553 || h.cape === 4554 ? h.cape : 0,
    h.hair, h.jaw, h.hairColour, h.skinColour,
  ])).digest('hex');
  return async function check(): Promise<void> {
    if (busy || o.stopped() || now() < next) return;
    busy = true;
    try {
      const head = await o.read();
      if (!head) { pending = ''; return; }
      const look = key(head);
      if (last?.look === look || pending !== look) { pending = look; return; }
      const images = await (o.render ?? renderChathead)(head);
      if (o.stopped()) return;
      const fresh = await o.read();
      if (!fresh || key(fresh) !== look || o.stopped()) { pending = ''; return; }
      // A full helm can hide a change in hair colour. Keep the existing upload in that case.
      const image = createHash('sha256').update(images.gif).digest('hex');
      if (last?.image === image) {
        last = { ...last, look };
        o.save(last);
        return;
      }
      let staticOnly = last?.staticOnly ?? false;
      const send = (format: 'gif' | 'png') =>
        o.upload('data:image/' + format + ';base64,' + Buffer.from(images[format]).toString('base64'));
      let avatar: string | null;
      try {
        avatar = await send(staticOnly ? 'png' : 'gif');
      } catch (err) {
        // Discord can reject an image format. Never retry a rate limit as another format.
        if (staticOnly || (err as { status?: number })?.status !== 400 || o.stopped()) throw err;
        staticOnly = true;
        avatar = await send('png');
      }
      if (o.stopped()) return;
      if (!avatar) throw new Error('Discord returned no avatar');
      last = { look, image, avatar, at: now(), staticOnly };
      next = last.at + 90_000;
      failures = 0;
      o.save(last);
      o.log(avatar.startsWith('a_') ? 'Discord saved the animated chathead' : 'Discord saved a still chathead');
    } catch {
      next = now() + Math.min(1_800_000, 60_000 * 2 ** Math.min(failures++, 5));
      o.log('Cannot update the Discord chathead. The bot will retry.');
    } finally { busy = false; }
  };
}
