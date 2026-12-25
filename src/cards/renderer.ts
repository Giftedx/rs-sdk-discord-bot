// Card page HTML, CSS, and client-side DOM renderer. The page script builds the DOM with
// createElement and textContent only, because item names and player names are untrusted.
import { readFileSync } from 'node:fs';
import { MAP_FUNCTIONS } from './route-map';
import { CARD_MIN_HEIGHT } from './schema';

// The page can load nothing, so each font goes into the style as a data URL. The fonts have the SIL
// Open Font License (src/cards/fonts/*-OFL.txt). A letter that they lack, for example a Cyrillic
// name, comes from Arial or Liberation Sans.
const font = (family: string, weight: number, file: string, more = '') =>
  `@font-face{font-family:"${family}";font-weight:${weight};${more}src:url(data:font/woff2;base64,${readFileSync(new URL(`./fonts/${file}`, import.meta.url)).toString('base64')}) format("woff2")}`;
const FONTS = [
  font('Chronicle', 700, 'grenze-gotisch-700.woff2'),
  // 110%: this font has smaller letters than Arial at the same size.
  font('Ledger', 700, 'alegreya-sans-700.woff2', 'size-adjust:110%;'),
  font('Ledger', 500, 'alegreya-sans-500.woff2', 'size-adjust:110%;'),
].join('\n');

// The look is the game interface of 2004, told as a chronicle: brown stone panels with gold studs,
// orange blackletter titles, yellow numbers and a black text shadow, with ink on parchment for
// everything that a player or an NPC said.
const CSS = `${FONTS}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#1d1a16;color:#fff;font:bold 15px/1.3 Ledger,Arial,"Liberation Sans",Helvetica,sans-serif;font-variant-numeric:lining-nums tabular-nums;overflow:hidden}
.card{position:relative;width:100%;min-height:${CARD_MIN_HEIGHT}px;padding:10px;display:flex;flex-direction:column;gap:9px;overflow:hidden;text-shadow:1px 1px 0 #000;
background:repeating-linear-gradient(45deg,rgba(255,255,255,.022) 0 2px,transparent 2px 6px),repeating-linear-gradient(-45deg,rgba(0,0,0,.07) 0 3px,transparent 3px 8px),#3e3529;
border:2px solid #000;box-shadow:inset 0 0 0 2px #7d6f58,inset 0 0 0 4px #221d17}
.card:after{content:'';position:absolute;inset:1px;pointer-events:none;--s:radial-gradient(circle at 38% 34%,#ffe9a8 0 1px,#c8932f 2px,#5d3f10 3.4px,#1a1208 4px 4.6px,transparent 5px);
background:var(--s) 0 0,var(--s) 100% 0,var(--s) 0 100%,var(--s) 100% 100%;background-size:10px 10px;background-repeat:no-repeat}
.head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:2px 4px 0}
.kicker{font:700 23px/1.12 Chronicle,Ledger,Arial,sans-serif;letter-spacing:.2px;color:#ff981f;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
.card.death .kicker,.kicker.red{color:#ff3a2a}
.meta{font-size:13px;color:#c9b98f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.well{background:#2b251e;border:1px solid #14110d;box-shadow:inset 1px 1px 0 #000,1px 1px 0 #5c5244;padding:8px 10px;display:flex;flex-direction:column;gap:7px;min-width:0}
.label{display:flex;justify-content:space-between;gap:8px;font-size:13px;color:#ff981f}
.label > span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.label .v{color:#ffff00}
.title{font:700 27px/1.1 Chronicle,Ledger,Arial,sans-serif;color:#ffff00;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
.title.one{-webkit-line-clamp:1}.title.red{color:#ff3a2a}
.sub{color:#ffffff;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 4px}
.sub.o{color:#ff981f}
.clamp{overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;overflow-wrap:anywhere;white-space:pre-wrap}
.clamp2{-webkit-line-clamp:2}.clamp3{-webkit-line-clamp:3}.clamp11{-webkit-line-clamp:11}
.view{line-height:0;border:2px solid #000;box-shadow:0 0 0 2px #6e6352,0 0 0 3px #14110d;margin:3px 3px 1px;align-self:center}
.view img{width:512px;height:334px;object-fit:contain;image-rendering:pixelated;display:block}
.dialogue{gap:5px}
.dialogue .chat{flex-direction:row;align-items:center;gap:12px;min-height:88px;padding:6px 14px}
.dialogue .chat.player{flex-direction:row-reverse}
.dialogue .chat img{width:78px;height:78px;image-rendering:pixelated;object-fit:contain;flex:none}
.dialogue .words{flex:1;min-width:0;text-align:center;overflow-wrap:anywhere;line-height:1.25}
.dialogue .speaker{color:#850d08;font-size:16px;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dialogue .player .speaker{color:#192f88}
.chat{background:radial-gradient(130% 160% at 50% 0,transparent 55%,rgba(120,78,26,.28)),linear-gradient(#e8dcbb,#d6c69d);border:2px solid #000;box-shadow:inset 0 0 0 2px #a8946a;color:#1c1108;text-shadow:none;padding:7px 11px 8px;font-size:14px;line-height:1.38;display:flex;flex-direction:column;gap:3px}
.chat .said{color:#14328c}.chat .who{color:#7a1a10}.chat .game{color:#1c1108;font-weight:500}
.chat .big{color:#7a1a10;font:700 21px/1.15 Chronicle,Ledger,Arial,sans-serif;text-align:center}.chat .mid{text-align:center}
.reply{display:flex;align-items:center;gap:10px;border-top:1px solid #b29e74;padding-top:5px;margin-top:3px}
.reply img{width:78px;height:78px;flex:none;image-rendering:pixelated}
.reply .game{flex:1;min-width:0;text-align:center;font-size:15px;line-height:1.28}
.drops{display:flex;flex-wrap:wrap;gap:5px}
.drop{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 9px 0 6px;background:#2b251e;border:1px solid #14110d;box-shadow:inset 1px 1px 0 #000,1px 1px 0 #5c5244;font-size:13.5px;white-space:nowrap;max-width:100%}
.drop .nm{color:#fff;overflow:hidden;text-overflow:ellipsis}
.drop img{width:24px;height:22px;object-fit:contain;image-rendering:pixelated;flex:none}
.drop .lv{color:#ffff00}
.up{color:#00ff00}.down{color:#ff3a2a}
.stats{display:grid;gap:6px}
.stat{display:flex;flex-direction:column;gap:2px;padding:7px 10px;background:#2b251e;border:1px solid #14110d;box-shadow:inset 1px 1px 0 #000,1px 1px 0 #5c5244;min-width:0}
.stat .v{font-size:20px;color:#ffff00;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stat .l{font-size:12.5px;color:#ff981f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{flex:none;display:inline-flex;align-items:center;justify-content:center}
.badge img{width:100%;height:100%;object-fit:contain;image-rendering:pixelated;filter:drop-shadow(1px 1px 0 #000)}
.badge .ini{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:var(--sk);color:#000;text-shadow:none;border:1px solid #000;line-height:1}
.bar{position:relative;flex:1;height:14px;background:#14110d;border:1px solid #000;overflow:hidden}
.bar.thin{height:10px}.bar.hp{background:#b40000}
.well>.bar{flex:none}
.bar>div{height:100%;background:var(--fill,#00b400);box-shadow:inset 0 1px 0 rgba(255,255,255,.25)}
.items{display:grid;gap:2px;justify-content:start}
.slot{position:relative;width:44px;height:38px;background:#4d4437;border:1px solid #1a1611;display:flex;align-items:center;justify-content:center}
.tight .slot{height:34px}
.slot.empty{background:#332c23;border-color:#2a241c}
.slot img{max-width:36px;max-height:30px;image-rendering:pixelated;margin-top:4px;filter:drop-shadow(1px 1px 0 #000)}
.slot .c{position:absolute;left:2px;top:1px;font-size:13px;line-height:1;color:#ffff00;text-shadow:1px 1px 0 #000,0 0 2px #000}
.slot .c.k{color:#fff}.slot .c.m{color:#00ff80}
.slot .nm{font-size:8.5px;line-height:1.05;text-align:center;padding:0 2px;color:#c9b98f;overflow-wrap:anywhere;max-height:34px;overflow:hidden}
.rows{display:flex;flex-direction:column;gap:6px}
.r{display:flex;align-items:center;gap:8px;font-size:14px;min-width:0;height:22px}
.r img{width:22px;height:20px;object-fit:contain;image-rendering:pixelated;flex:none}
.r .ph{width:22px;height:20px;background:#14110d;flex:none}
.r .nm{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#fff}
.r .d{text-align:right;white-space:nowrap}
.more{font-size:12.5px;color:#c9b98f}
.cols{display:flex;gap:9px;align-items:flex-start}.cols>.well{flex:1;min-width:0}
.bag-side{display:flex;flex-direction:column;gap:9px;min-width:0;flex:1}
.bag-grid{flex:0 0 204px}
.inventory .r .heal{font-size:12px;color:#8fea88;white-space:nowrap}
.inventory .dense{gap:1px}
.inventory .dense .r{height:20px;font-size:13px}
.supply-title{display:flex;align-items:center;gap:7px;color:#ff981f}
.supply-title .v{margin-left:auto;color:#ffff00;font-size:14px}
.supply-title .more{display:flex;align-items:center;gap:4px}
.supply-title .more img{width:23px;height:22px;image-rendering:pixelated;object-fit:contain}
.food-hp{display:flex;align-items:center;gap:9px;font-size:13px}
.teleports{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 16px}
.teleports .r{height:auto;min-height:24px;position:relative}
.teleports .more{display:block;font-size:12px}
.teleports .d{position:absolute;right:0;top:0;color:#ffff00}
.sk{display:grid;grid-template-columns:repeat(3,1fr);gap:3px}
.skt{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px 0 4px;background:#2e2820;border:1px solid #1a1611;min-width:0}
.skt .nm{flex:1;min-width:0;font-size:12.5px;color:#ff981f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.skt .lv{font-size:14px;color:#ffff00}
.skt.training{position:relative;height:34px;padding-bottom:4px}
.skt .bar{position:absolute;bottom:0;left:0;right:0;height:4px;border:0}
.skills .next{display:flex;gap:11px;align-items:center}
.skills .next .well{flex:1;gap:4px}
.skills .next .label{font-size:15px}
.skills .next .v{white-space:nowrap}
.unlocks{gap:5px;padding:7px 9px}
.unlocks>.label{font-size:15px}
.unlock{display:flex;align-items:center;gap:10px;border-top:1px solid #524634;padding-top:6px}
.unlock .art{display:flex;justify-content:center;align-items:center;width:80px;flex:none;min-height:43px;background:#40392f;border:1px solid #15120e;box-shadow:inset 1px 1px #62594b}
.unlock .art>img{width:37px;height:36px;object-fit:contain;image-rendering:pixelated;filter:drop-shadow(1px 1px #15120e)}
.unlock .detail{flex:1;min-width:0}
.unlock .label{align-items:center;margin-bottom:2px;color:#f1ce83}
.unlock .label .v{flex:none}
.unlock .label .badge{vertical-align:middle;margin-right:5px}
.unlock .action{font-size:15px;line-height:1.23;overflow-wrap:anywhere}
.doll{display:grid;grid-template-columns:repeat(3,44px);grid-template-rows:repeat(5,38px);gap:4px 10px}
.names{font-size:14px;line-height:1.3;color:#e6dcc4;overflow-wrap:anywhere}
.goods{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 18px}
.ware{display:flex;align-items:center;gap:9px;min-width:0}
.ware .slot{flex:none}
.ware .words{flex:1;min-width:0}
.ware .wn{font-size:15px;line-height:1.15;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ware .stock{font-size:12.5px;line-height:1.25;color:#c9b98f}
.ware .gp{flex:none;font-size:15px;color:#ffff00}
.ware.out img{opacity:.45}
.ware.out .wn,.ware.out .gp{color:#a3947a}.ware.out .stock{color:#ff7a6c}
.pray{display:grid;grid-template-columns:repeat(5,1fr);gap:4px}
.pt{height:94px;padding:3px;background:#2e2820;border:1px solid #1a1611;display:flex;flex-direction:column;align-items:center;text-align:center;justify-content:center;gap:3px;min-width:0}
.pt img{width:30px;height:30px;image-rendering:pixelated}
.pt.on img{filter:drop-shadow(0 0 4px #fa4)}
.slot.empty img,.slot.unavailable img{margin:0;filter:brightness(3)}
.outfit{display:grid;grid-template-columns:1fr 154px 1fr;gap:5px;padding:6px}
.outfit .portrait{width:100%;height:282px;object-fit:contain;align-self:center;image-rendering:pixelated;filter:drop-shadow(2px 3px 2px #110e0b)}
.outfit .figure{display:flex;background:radial-gradient(ellipse,#574b39,#2b251e 75%)}
.outfit .rack{display:flex;flex-direction:column;gap:4px;min-width:0;justify-content:space-between}
.outfit .gear{display:flex;gap:6px;align-items:center;min-height:48px;line-height:1.12;font-size:13px}
.gear .slot{flex:none}
.gear .pos{font-size:12px;overflow-wrap:anywhere;color:#ff981f}
.gear .free{color:#b5a688}
.gear .item{overflow-wrap:anywhere}
.gear .small{font-size:11px;line-height:1.03}
.gear .tiny{font-size:10px;line-height:1}
.rack.left .gear{flex-direction:row-reverse;text-align:right}
.rack .style{color:#ffff00;font-size:12px;overflow-wrap:anywhere;line-height:1.2;text-align:center;min-height:48px;display:grid;align-items:center}
.nearby .area{width:100%;aspect-ratio:8/3;object-fit:contain;display:block;border:2px solid #15120d;image-rendering:pixelated}
.nearby,.quests{gap:6px;padding:8px}
.nearby .groups{display:grid;grid-template-columns:1.08fr 1fr;gap:6px}
.nearby .others{display:flex;flex-direction:column;gap:6px;min-width:0}
.nearby .spread>.well{grid-column:1/-1}
.nearby .spread>.well .rows{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:16px}
.nearby .spread .others{display:contents}
.nearby .well{padding:5px 7px;gap:4px}
.nearby .label img{width:12px;height:15px;vertical-align:middle;margin-right:6px;image-rendering:pixelated}
.nearby .rows{gap:2px}
.nearby .label,.nearby .r,.nearby .meta{font-size:15px}
.nearby .r{height:20px;gap:5px}
.nearby .r img{height:18px}
.nearby .r .bar{flex:none;width:32px}
.nearby .r .d{color:#c9b98f;min-width:51px}
.nearby .bearing{display:inline-block;width:12px;height:12px;background:#f8d788;margin-left:7px;clip-path:polygon(50% 0,100% 100%,50% 75%,0 100%)}
.nearby .places{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 18px}
.nearby .places .r{height:25px;gap:8px}
.nearby .places img{height:24px;width:24px}
.nearby .places .d{font-size:14px;padding-right:3px}
.nearby .places .r:nth-child(even){border-left:1px solid #594b39;padding-left:6px}
.nearby .places .nm{color:#ffedba}
.nearby .level{color:#ffff00;white-space:nowrap}
.nearby .r.npc{height:36px;gap:7px}
.r.npc .nm{line-height:1.15}
.r.npc .npc-meta{display:flex;align-items:center;gap:6px;font-size:12px;margin-top:2px;color:#dfcca6}
.r.npc .npc-meta .bar{width:50px;height:7px}
.r.npc img,.opponent img{width:34px;height:34px;image-rendering:pixelated;object-fit:contain;flex:none;filter:drop-shadow(1px 1px 0 #000) drop-shadow(0 0 2px #ad906988)}
.npc .tackle{width:34px;height:34px;position:relative;flex:none}
.npc .tackle img{position:absolute;width:24px;height:24px;left:0;top:0}
.npc .tackle img+img{left:11px;top:10px}
.nearby .spread .r.npc{height:26px;font-size:14px}
.spread .npc .nm{line-height:1}
.spread .npc .npc-meta{font-size:11px;margin-top:1px}
.spread .npc>img{width:26px;height:26px}
.spread .npc .tackle{transform:scale(.76)}
.nearby .spread>.well{padding-block:3px}
.nearby .spread .rows{row-gap:1px}
.opponent{display:flex;align-items:center;gap:9px;padding:4px 8px;background:#2b251e;border:1px solid #14110d}
.opponent img{width:44px;height:44px}
.opponent .target{flex:1;min-width:0}
.opponent .label{font-size:16px;margin-bottom:4px}
.opponent .v{white-space:nowrap}
.pt .pn{font-size:12px;color:#ff981f;line-height:1.1;overflow:hidden;min-height:27px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.pt .pl{font-size:11px;color:#c9b98f}
.pt.on{background:#4a4220;border-color:#ffff00;box-shadow:0 0 6px rgba(255,255,0,.5)}
.pt.on .pn{color:#ffff00}.pt.on .pl{color:#00ff00}
.pt.lock{background:#251f19}
.pt.lock .pn{color:#b9a98e}
.pt.lock img{filter:brightness(2.2)}
.ghost{font-size:9.5px;color:#a3947a;text-shadow:none}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;padding:0 4px;font-size:13px}
.legend span{display:inline-flex;align-items:center;gap:6px;color:#fff;white-space:nowrap}
.legend b{color:#ffff00}
.xp_chart svg text{fill:#c9b98f;font-size:12.5px}
.xp_chart svg .best{fill:#fff;font-size:14px}
.dot{display:inline-block;width:10px;height:10px;border:1px solid #000}
.quests .head{align-items:center}
.quests .meta{color:#ffff00;font-size:16px}
.quests .bar{flex:none;height:6px}
.qgrid{display:grid;grid-template-columns:repeat(2,1fr);gap:1px 6px}
.quests.dense .qgrid{grid-template-columns:repeat(3,1fr)}
.quests.dense .qt{gap:2px;padding:0 3px}
.quests.dense .qt .qn,.quests.dense .qt .qp{font-size:12px}
.qt{display:flex;align-items:center;gap:4px;padding:0 5px;background:#2b251e;min-width:0;height:21px}
.qt .qn{flex:1;min-width:0;font-size:15px;color:#78ff64;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qt .qp{font-size:14px;color:#ffff00;white-space:nowrap;flex:none}
.quests .kicker,.quests .recorded{display:flex;align-items:center;gap:6px}
.quests img,.quest-win img{object-fit:contain;image-rendering:pixelated;filter:drop-shadow(1px 1px 0 #130f0b)}
.quests .kicker img{width:19px;height:21px}
.quests .qt img,.quests .qt .gap{flex:none;width:19px;height:19px}
.quests .qt.recent{background:#423724;box-shadow:inset 2px 0 #ffb340}
.quests .recorded{justify-content:center;font-size:13px;color:#f4ce80;gap:7px}
.quests .recorded:before{content:'';width:3px;height:13px;background:#ffb340}
.page{padding:7px 14px 10px;border:1px solid #1a1208;color:#2a1a0a;text-shadow:none;background:radial-gradient(ellipse at 50% 40%,#e3cf9f,#d3ba84 68%,#b2935c);box-shadow:inset 0 0 0 1px #f0e0b6,inset 0 0 16px rgba(94,60,20,.5)}
.page-top{display:flex;align-items:center;gap:8px;border-bottom:1px solid rgba(94,60,20,.45);padding-bottom:4px;margin-bottom:5px}
.page-top img{width:26px;height:26px}
.page-name{flex:1;min-width:0;font-size:19px;color:#7a120c;overflow-wrap:anywhere}
.page-read,.step-count{font-size:12px;color:#6a4d26}
.step{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;font-size:15px;line-height:1.3;overflow-wrap:anywhere;padding-left:15px;position:relative}
.step:before{content:'';position:absolute;left:2px;top:7px;width:6px;height:6px;background:#7a120c;transform:rotate(45deg)}
.step.done{color:#6a4d26;text-decoration:line-through 1px rgba(106,77,38,.6);font-size:13.5px}
.step.done:before{background:#8f7446}
.step-count{padding-left:15px}
.quest-win{display:flex;align-items:center;gap:10px;padding:5px 10px;border:1px solid #16100a;background:linear-gradient(100deg,#433525,#292118 72%);box-shadow:inset 0 0 0 1px #a5803f}
.quest-win img{width:45px;height:45px;flex:none}
.quest-win .title{font-size:18px;line-height:1.2;color:#86f872;overflow-wrap:anywhere}
.quest-win .caption{color:#ffb544;font-size:13px}
.quest-win .value{flex:none;color:#ffff00;font-size:17px}
.quest-wins{display:flex;flex-direction:column;gap:4px}
.quest-wins.compact .quest-win{padding:2px 7px;gap:7px}
.quest-wins.compact .quest-win img{width:26px;height:26px}
.quest-wins.compact .caption{display:inline;margin-right:8px}
.quest-wins.compact .title{display:inline;font-size:14px}
.quest-wins.compact .value{font-size:14px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:3px 11px;border:1px solid #000;font-size:16px;line-height:1.2;flex:none;text-shadow:none}
.pdot{width:9px;height:9px;border-radius:50%;flex:none;background:currentColor}
.pill.live{background:#183318;color:#3dff3d}.pill.idle{background:#2b2418;color:#ffb340}.pill.resting{background:#26221c;color:#c9b98f}
.pill.paused{background:#332b14;color:#ffff00}.pill.offline{background:#361816;color:#ff7a6c}
.live_status{gap:8px}
.live_status .head{align-items:center;padding:0 3px}
.live_status .kicker{font-size:30px}
.live_status .view{line-height:1.2;margin-bottom:3px}
.live_status .shot{height:288px;object-fit:cover}
.live_status.resting .shot,.live_status.offline .shot{filter:saturate(.5) brightness(.78)}
.panel-icon{image-rendering:pixelated;object-fit:contain;flex:none;filter:drop-shadow(1px 1px 0 #000)}
.hud{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;width:512px;background:linear-gradient(#352e24,#1f1a14)}
.gauge{position:relative;display:flex;align-items:center;justify-content:center;gap:8px;height:47px;padding-bottom:7px;border-top:2px solid #000}
.gauge + .gauge{border-left:2px solid #000}
.gauge .panel-icon{width:28px;height:28px}
.gauge .l{font-size:15px;color:#ff981f}
.gauge .v{font-size:21px;color:#ffff00;white-space:nowrap}
.gauge.warning .v{color:#ff7250}
.gauge .bar{position:absolute;left:0;right:0;bottom:0;height:7px;border:0}
.now{gap:3px;padding:9px 14px 10px}
.now .ask{font-size:20px;line-height:1.28}
.now .doing{font-size:17px;line-height:1.3;color:#1c1108;font-weight:500}
.now .doing .k{font-weight:700}
.turn{display:flex;align-items:center;gap:9px;font-size:16px;line-height:1.3;min-width:0;color:#3a2710}
.turn.first{border-top:1px solid #b29e74;margin-top:5px;padding-top:6px}
.turn .k{flex:none;width:35px;color:#7a1a10;font-weight:500}
.turn .tx{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.turn .votes{flex:none;display:inline-flex;align-items:center;gap:4px}
.turn .votes svg{width:16px;height:16px;fill:#7a1a10}
.goal{gap:6px;padding:7px 10px 9px}
.goal .name{font-size:17px;line-height:1.25}
.goal .name .k{color:#ff981f}
.goal .bar{height:22px}
.bar>.in{position:absolute;inset:0;display:flex;align-items:center;justify-content:space-between;padding:0 9px;font-size:15px;text-shadow:1px 1px 0 #000,0 0 3px #000}
.facts{display:flex;flex-wrap:wrap;gap:5px 18px;padding:0 5px 1px;font-size:16px;color:#c9b98f}
.facts>span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.facts .panel-icon{width:22px;height:22px}
.facts .v{color:#ffff00}.facts .up{color:#3dff3d}
.facts .praying{color:#fff}.facts .praying .panel-icon{filter:drop-shadow(0 0 3px #fa4)}
.notice{background:#2b251e;border:1px solid #14110d;border-left:4px solid #ff981f;box-shadow:inset 1px 1px 0 #000,1px 1px 0 #5c5244;padding:7px 11px;font-size:16px;line-height:1.3;color:#f5e6c4}
.notice.error{border-left-color:#ff3a2a;color:#ffd4cf}.notice.info{border-left-color:#c9b98f;color:#e6dcc4}
.story{padding:9px}
.sheet{position:relative;padding:14px 20px 16px;color:#2b1a0a;text-shadow:none;border:2px solid #000;display:flex;flex-direction:column;gap:12px;
background:radial-gradient(110% 80% at 50% 45%,transparent 60%,rgba(104,62,16,.42)),repeating-linear-gradient(91deg,rgba(110,72,24,.035) 0 1px,transparent 1px 5px),linear-gradient(#ecdfbd,#dccba0);
box-shadow:inset 0 0 0 2px #a8946a,inset 0 0 0 5px #e6d8b2,inset 0 0 0 6px #b0894a}
.sheet h1{font:700 45px/.95 Chronicle,Ledger,Arial,sans-serif;color:#7a1a10;text-align:center}
.sheet .day{text-align:center;font-size:14px;color:#5a3d1c}
.rule{display:flex;align-items:center;gap:9px;font:700 21px/1 Chronicle,Ledger,Arial,sans-serif;color:#7a1a10}
.rule:before,.rule:after{content:'';flex:1;height:5px;border:solid #9c7434;border-width:1px 0}
.crew{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px 12px}
.nearby .kicker{font-size:19px}
.crew.one{grid-template-columns:auto;justify-content:center}
.crew.two{grid-template-columns:repeat(2,minmax(0,1fr))}
.hero{display:flex;align-items:center;gap:9px;min-width:0;line-height:1.16}
.hero svg{flex:none;width:40px;height:47px;filter:drop-shadow(1px 2px 1px rgba(40,20,0,.45))}
.hero svg text{fill:#ffe9a8;font:700 25px Chronicle,Ledger,Arial,sans-serif;text-shadow:none}
.hero .words{min-width:0;flex:1}
.hero .hn{font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero .hd{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;font-weight:500;color:#5a3d1c}
.feats{display:flex;flex-direction:column}
.feat{display:flex;align-items:center;gap:10px;min-height:31px;padding:3px 2px;border-bottom:1px solid rgba(122,80,30,.32)}
.feat:last-child{border-bottom:0}
.feat>img{width:24px;height:24px;object-fit:contain;image-rendering:pixelated;flex:none;filter:drop-shadow(1px 1px 0 rgba(40,20,0,.6))}
.feat .mark{width:10px;height:10px;margin:0 7px;flex:none;background:#7a1a10;transform:rotate(45deg)}
.feat .fn{font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.feat .fb{flex:1;min-width:0;font-weight:500;font-size:14px;color:#5a3d1c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.feat .fw{font-size:13px;font-weight:500;color:#5a3d1c;white-space:nowrap}
.well .feat{border-color:#4a4135}.well .feat .fn{color:#fff}.well .feat .fb{color:#c9b98f}
.sheet .blank{text-align:center;font-weight:500;font-size:16px;padding:6px 0}
.proof{position:relative;padding:8px 14px 9px;gap:5px;color:#2b1a0a;text-shadow:none;border:2px solid #000;display:flex;flex-direction:column;background:linear-gradient(#ecdfbd,#dccba0);box-shadow:inset 0 0 0 2px #a8946a}
.proof .rule{font-size:18px}
.fact{display:flex;align-items:flex-start;gap:9px;font-size:14px;line-height:1.3}
.fact svg{flex:none;width:17px;height:17px;margin-top:1px}
.fact.unknown{font-weight:500;color:#5a3d1c}
.fact span{min-width:0;overflow-wrap:anywhere}
.proof.sealed{padding-right:92px;min-height:86px}
.seal{position:absolute;right:13px;top:50%;width:70px;height:70px;transform:translateY(-50%) rotate(-11deg);filter:drop-shadow(1px 2px 1px rgba(40,20,0,.55))}
.seal text{fill:#ffd9c2;font:700 17px Chronicle,Ledger,Arial,sans-serif;text-anchor:middle}
.plank{position:relative;padding:14px 16px 20px;border:2px solid #000;display:flex;flex-direction:column;gap:14px;
background:repeating-linear-gradient(0deg,transparent 0 62px,rgba(0,0,0,.5) 62px 64px,rgba(255,220,160,.09) 64px 65px),repeating-linear-gradient(1deg,rgba(0,0,0,.1) 0 1px,transparent 1px 5px,rgba(255,205,140,.05) 5px 6px,transparent 6px 11px),linear-gradient(#6b4a28,#54381d);
box-shadow:inset 0 0 0 2px #8a6337,inset 0 0 0 5px #3a2612,inset 0 0 26px rgba(0,0,0,.55)}
.plank h1{font:700 38px/1 Chronicle,Ledger,Arial,sans-serif;color:#ffe9a8;text-align:center;text-shadow:2px 2px 0 #000}
.pins{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px 18px;padding:4px 6px 0}
.pin{position:relative;display:flex;align-items:center;gap:11px;min-height:92px;min-width:0;padding:15px 13px 11px;color:#2b1a0a;text-shadow:none;background:radial-gradient(120% 120% at 50% 30%,transparent 55%,rgba(104,62,16,.36)),linear-gradient(#f0e4c4,#dccba0);box-shadow:3px 5px 7px rgba(0,0,0,.6),inset 0 0 0 1px #a8946a}
.pin:nth-child(2n){transform:rotate(1deg)}.pin:nth-child(2n+1){transform:rotate(-.8deg)}
.pin.wide{grid-column:1/-1;transform:rotate(-.3deg)}
.pin:before{content:'';position:absolute;top:-6px;left:50%;width:14px;height:14px;margin-left:-7px;border-radius:50%;background:radial-gradient(circle at 36% 30%,#ff9a86 0 12%,#c02a1c 40%,#5e0f08 78%);box-shadow:1px 3px 3px rgba(0,0,0,.6)}
.pin .no{align-self:flex-start;font:700 30px/.9 Chronicle,Ledger,Arial,sans-serif;color:#7a1a10;flex:none}
.pin>img{width:34px;height:34px;object-fit:contain;image-rendering:pixelated;flex:none;filter:drop-shadow(1px 1px 0 rgba(40,20,0,.6))}
.pin .words{min-width:0;flex:1}
.pin .want{font-size:16px;line-height:1.2;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow-wrap:anywhere}
.pin .why{margin-top:3px;font-weight:500;font-size:13px;line-height:1.25;color:#5a3d1c;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
.well .hero .hn{color:#fff}.well .hero .hd{color:#c9b98f}
svg text{fill:#ff981f;font-size:11px;font-family:inherit;font-weight:bold}
`;

export const MAX_ICON_CACHE = 256;

// Plain JavaScript that runs in the card page. It must never parse a string as HTML.
export const CARD_PAGE_SCRIPT = `
(function(){
  // The SVG namespace; built in parts so the page holds no URL.
  var NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
  function cleanClamp(s){
    return String(s).replace(/\\r\\n?/g, '\\n').replace(/\\n{2,}/g, '\\n').replace(/^\\n+|\\n+$/g, '');
  }
  function el(tag, cls, text){
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = cls && cls.indexOf('clamp') !== -1 ? cleanClamp(text) : String(text);
    return e;
  }
  function svgEl(tag, attrs){
    var e = document.createElementNS(NS, tag);
    Object.keys(attrs).forEach(function(k){ e.setAttribute(k, String(attrs[k])); });
    return e;
  }
  function css(e, text){ e.style.cssText = text; return e; }
  function fmt(n){ return Number(n).toLocaleString('en-US'); }
  function signed(n){ return (n > 0 ? '+' : n < 0 ? '\\u2212' : '') + fmt(Math.abs(n)); }
  var ARROW = ' \\u2192 ';
  var DOT = ' \\u00b7 ';

  // The skill icons of the game client, cut from its sprite sheets by loadSkillIcons. By skill key.
  var SKILL_IMG = Object.create(null);
  var SKILL_COLORS = Object.assign(Object.create(null), {
    attack: '#e65a4f', strength: '#4fc46a', defence: '#5b8fe6', hitpoints: '#e8566f', ranged: '#9cc44f',
    prayer: '#efe6bf', magic: '#7a86f0', cooking: '#bb63d8', woodcutting: '#c08447', fletching: '#3fb3aa',
    fishing: '#5fb0ea', firemaking: '#f2903a', crafting: '#d2a273', smithing: '#a3a9b4', mining: '#b0937a',
    herblore: '#52c452', agility: '#6474e0', thieving: '#b073d4', runecraft: '#e0bb4c', slayer: '#c0504a',
    farming: '#78b544', construction: '#d0a878'
  });

  function skillKey(name){ return String(name).toLowerCase().replace(/[^a-z]/g, ''); }
  function skillColor(name){ var c = SKILL_COLORS[skillKey(name)]; return typeof c === 'string' ? c : '#9aa0aa'; }
  function badge(name, size){
    var b = el('span','badge');
    b.style.setProperty('--sk', skillColor(name));
    b.style.width = size + 'px'; b.style.height = size + 'px';
    var src = SKILL_IMG[skillKey(name)];
    if (typeof src === 'string' && src) b.appendChild(img(src, name));
    else { var ini = el('span','ini',String(name).charAt(0).toUpperCase()); ini.style.fontSize = Math.round(size * 0.55) + 'px'; b.appendChild(ini); }
    return b;
  }
  function head(c, label, right){
    var h = el('div','head');
    h.appendChild(el('div','kicker',label));
    if (right) h.appendChild(el('div','meta',right));
    c.appendChild(h);
  }
  function stat(v, l){ var s = el('div','stat'); s.appendChild(el('div','v',v)); s.appendChild(el('div','l',l)); return s; }
  // At most four tiles in a row. The tiles of a short last row are wider, so no row has a hole.
  function stats(list){
    var g = el('div','stats'), n = list.length, cols = n < 5 ? n : n < 7 ? 3 : 4, rest = n % cols;
    g.style.gridTemplateColumns = 'repeat(' + (rest ? cols * rest : cols) + ',1fr)';
    list.forEach(function(x, i){
      var tile = g.appendChild(stat(x[0], x[1]));
      if (rest) tile.style.gridColumn = 'span ' + (i < n - rest ? rest : cols);
    });
    return g;
  }
  function dayText(iso, options){
    var at = new Date(iso + 'T00:00:00Z');
    return isNaN(at.getTime()) ? iso : at.toLocaleDateString('en-GB', Object.assign({ day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }, options));
  }
  function bar(pct, fill, cls){
    var b = el('div', 'bar' + (cls ? ' ' + cls : ''));
    var f = el('div'); f.style.width = Math.max(0, Math.min(100, pct)) + '%';
    if (fill) b.style.setProperty('--fill', fill);
    b.appendChild(f); return b;
  }
  function well(label, value){
    var p = el('div','well');
    if (label) { var l = el('div','label'); l.appendChild(el('span','',label)); if (value !== undefined) l.appendChild(el('span','v',value)); p.appendChild(l); }
    return p;
  }
  var ICON_CACHE = Object.create(null);
  var ICON_KEYS = [];
  var MAX_ICON_CACHE = ${MAX_ICON_CACHE};
  var MERGED_ICONS = null;
  function isPngDataUrl(src){
    return typeof src === 'string' && src.indexOf('data:image/png;base64,') === 0;
  }
  function touchIcon(key){
    var idx = ICON_KEYS.indexOf(key);
    if (idx !== -1) ICON_KEYS.splice(idx, 1);
    ICON_KEYS.push(key);
  }
  function cacheIcon(key, src){
    if (!isPngDataUrl(src)) return;
    ICON_CACHE[key] = src;
    touchIcon(key);
  }
  function evictIcons(){
    while (ICON_KEYS.length > MAX_ICON_CACHE) {
      delete ICON_CACHE[ICON_KEYS.shift()];
    }
  }
  function mergeIcons(icons){
    var keys = Object.keys(icons);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = icons[k];
      if (v === 1) {
        if (Object.hasOwn(ICON_CACHE, k)) touchIcon(k);
      } else {
        cacheIcon(k, v);
      }
    }
  }
  function iconSrc(icons, id){
    if (id === undefined || !icons) return null;
    var key = String(id);
    if (!Object.hasOwn(icons, key)) return null;
    var src = icons[key];
    if (src === 1) {
      if (!Object.hasOwn(ICON_CACHE, key)) return null;
      var cached = ICON_CACHE[key];
      if (!isPngDataUrl(cached)) return null;
      if (!MERGED_ICONS || !Object.hasOwn(MERGED_ICONS, key)) touchIcon(key);
      return cached;
    }
    return isPngDataUrl(src) ? src : null;
  }
  function img(src, alt){ var i = document.createElement('img'); i.alt = alt; i.src = src; return i; }
  function unlockRows(c, d, icons){
    if (!d.unlocks || !d.unlocks.length) return;
    var future = d.unlocks[0].remaining !== undefined;
    var box = well(future ? (d.unlocks.length > 1 ? 'Closest unlocks' : 'Next unlock') : 'Unlocked');
    box.classList.add('unlocks');
    d.unlocks.forEach(function(u){
      var r = el('div','unlock');
      var art = el('div','art');
      var sources = u.symbols.map(function(key){ return SKILL_IMG[key]; })
        .concat(u.items.map(function(id){ return iconSrc(icons, id); })).filter(Boolean);
      sources.forEach(function(src){ art.appendChild(img(src, u.label)); });
      if (!sources.length) art.appendChild(badge(u.name, 30));
      r.appendChild(art);
      var detail = el('div','detail');
      var title = el('div','label');
      var skill = el('span');
      if (sources.length) skill.appendChild(badge(u.name, 17));
      skill.appendChild(document.createTextNode(u.name + ' ' + u.level));
      title.appendChild(skill);
      if (future) title.appendChild(el('span','v',fmt(u.remaining) + ' XP left'));
      detail.appendChild(title);
      detail.appendChild(el('div','action',u.label));
      r.appendChild(detail);
      box.appendChild(r);
    });
    c.appendChild(box);
    // A long reply or many drops take priority over optional unlocks.
    while (window.innerHeight && c.getBoundingClientRect().height > window.innerHeight) {
      if (box.children.length <= 2) { box.remove(); break; }
      box.lastElementChild.remove();
    }
  }
  // The stack sizes of the game: yellow below 100K, white in K, green in M.
  function stack(n){
    if (n >= 10000000) return { t: Math.floor(n / 1000000) + 'M', c: 'c m' };
    if (n >= 100000) return { t: Math.floor(n / 1000) + 'K', c: 'c k' };
    return { t: String(n), c: 'c' };
  }
  function slot(it, icons){
    var cell = el('div','slot');
    var src = iconSrc(icons, it.id);
    if (src) cell.appendChild(img(src, it.name)); else cell.appendChild(el('div','nm',it.name));
    if (it.count > 1) { var s = stack(it.count); cell.appendChild(el('div', s.c, s.t)); }
    return cell;
  }
  function slots(list, icons, cols, fill){
    var g = el('div','items');
    g.style.gridTemplateColumns = 'repeat(' + cols + ',44px)';
    list.forEach(function(it){ g.appendChild(slot(it, icons)); });
    for (var i = list.length; i < fill; i++) g.appendChild(el('div','slot empty'));
    return g;
  }
  function drop(lead, parts){
    var d = el('span','drop');
    if (lead) d.appendChild(lead);
    parts.forEach(function(p){ d.appendChild(el('span', p[1], p[0])); });
    return d;
  }
  function more(box, n){ if (n > 0) box.appendChild(el('div','more','and ' + n + ' more')); }
  function line(cls, parts){
    var l = el('div', cls);
    parts.forEach(function(p){ l.appendChild(el('span', p[1], cls && cls.indexOf('clamp') !== -1 ? cleanClamp(p[0]) : p[0])); });
    return l;
  }

  // The arms of a player: the name picks the colour and the pattern, so they stay the same.
  var TINCTURES = ['#8c1f1a', '#1f4480', '#23613a', '#5c2d6b', '#332c28', '#94541a'];
  var CHARGES = ['M20 1V46', 'M4 9L30 37', 'M8 31L20 19L32 31', 'M1 21H39', 'M20 1V46M1 21H39'];
  function arms(name){
    var sum = 7;
    Array.from(name).forEach(function(ch){ sum = (sum * 31 + ch.codePointAt(0)) % 1000003; });
    var svg = svgEl('svg', { viewBox: '0 0 40 47' });
    var shape = 'M2 2H38V22C38 34 30 41 20 45.5C10 41 2 34 2 22Z';
    svg.appendChild(svgEl('path', { d: shape, fill: TINCTURES[sum % TINCTURES.length] }));
    svg.appendChild(svgEl('path', { d: CHARGES[Math.floor(sum / 7) % CHARGES.length], stroke: '#d9a441', 'stroke-width': 6, 'stroke-opacity': .38, fill: 'none' }));
    svg.appendChild(svgEl('path', { d: shape, fill: 'none', stroke: '#1a1208', 'stroke-width': 3.6 }));
    svg.appendChild(svgEl('path', { d: shape, fill: 'none', stroke: '#d9a441', 'stroke-width': 1.7 }));
    var letter = svgEl('text', { x: 20, y: 29, 'text-anchor': 'middle' });
    letter.textContent = (Array.from(name)[0] || '?').toUpperCase();
    svg.appendChild(letter);
    return svg;
  }
  function plural(n, word){ return n ? [fmt(n) + ' ' + word + (n === 1 ? '' : 's')] : []; }
  function crew(list, cls){
    var g = el('div', 'crew' + (cls || ''));
    list.forEach(function(p){
      var h = el('div','hero'), words = el('div','words');
      h.appendChild(arms(p.name));
      words.appendChild(el('div','hn',p.name));
      var feats = plural(p.levels, 'level').concat(plural(p.quests, 'quest'));
      if (feats.length) words.appendChild(el('div','hd',feats.join(DOT)));
      if (p.requests) words.appendChild(el('div','hd',plural(p.requests, 'request')[0]));
      h.appendChild(words);
      g.appendChild(h);
    });
    return g;
  }

  // One row for each feat: its icon, what we reached, whose request did it, and the day.
  function featRows(feats, icons, dated){
    var list = el('div','feats');
    feats.forEach(function(f){
      var row = el('div','feat');
      var tab = SKILL_IMG['tab:' + (f.kind === 'total' ? 'skills' : f.kind === 'death' ? 'combat' : 'quests')];
      var src = (f.kind === 'quest' && iconSrc(icons, 'quest:' + f.name)) || tab;
      if (f.kind === 'level') row.appendChild(badge(f.name || '?', 24));
      else row.appendChild(src ? img(src, f.kind) : el('span','mark'));
      row.appendChild(el('span','fn', f.kind === 'level' ? f.name + ' ' + (f.from ? f.from + ARROW : '') + f.value : f.kind === 'total' ? 'Total level ' + fmt(f.value || 0) : f.kind === 'quest' ? f.name || 'A quest' : 'Oh dear, we died'));
      row.appendChild(el('span','fb', f.by ? 'thanks to ' + f.by : ''));
      if (dated) row.appendChild(el('span','fw', f.when));
      list.appendChild(row);
    });
    return list;
  }

  var MARKS = { yes: ['M2 9.5 6.5 14 15 3.5', '#1f7a1a'], no: ['M3 3 14 14M14 3 3 14', '#b3200f'], unknown: ['M3 8.5h11', '#8a6a3a'] };
  function mark(state){
    var svg = svgEl('svg', { viewBox: '0 0 17 17' });
    svg.appendChild(svgEl('path', { d: MARKS[state][0], fill: 'none', stroke: MARKS[state][1], 'stroke-width': 3.4 }));
    return svg;
  }
  function seal(){
    var svg = svgEl('svg', { viewBox: '0 0 70 70', 'class': 'seal' }), edge = '';
    for (var i = 0; i < 40; i++) { var a = i * Math.PI / 20, r = i % 2 ? 33 : 30.5 + (i % 3); edge += (i ? 'L' : 'M') + (35 + r * Math.cos(a)).toFixed(1) + ' ' + (35 + r * Math.sin(a)).toFixed(1); }
    svg.appendChild(svgEl('path', { d: edge + 'Z', fill: '#8e1c10', stroke: '#5e0f08', 'stroke-width': 1.5 }));
    svg.appendChild(svgEl('circle', { cx: 35, cy: 35, r: 25.5, fill: '#a32616', stroke: '#6d140a', 'stroke-width': 1.6 }));
    svg.appendChild(svgEl('path', { d: 'M14 27a23 23 0 0 1 31-14', fill: 'none', stroke: '#e0735f', 'stroke-width': 1.6 }));
    var word = svgEl('text', { x: 35, y: 40.5 });
    word.textContent = 'Proven';
    svg.appendChild(word);
    return svg;
  }
  function proof(d){
    var box = el('div','proof');
    box.appendChild(el('div','rule','The game shows'));
    d.proof.forEach(function(p){
      var row = el('div','fact ' + p.state);
      row.appendChild(mark(p.state));
      row.appendChild(el('span','clamp clamp2',p.text));
      box.appendChild(row);
    });
    if (!d.ended && d.proof.every(function(p){ return p.state === 'yes'; })) { box.classList.add('sealed'); box.appendChild(seal()); }
    return box;
  }

  var R = Object.assign(Object.create(null), {
    board: function(c, d, icons){
      var wood = el('div','plank'), pins = el('div','pins');
      wood.appendChild(el('h1','','What next?'));
      d.notes.forEach(function(n, i){
        var pin = el('div','pin' + (i === 0 && d.notes.length % 2 ? ' wide' : ''));
        pin.appendChild(el('span','no',String(i + 1)));
        var icon = n.icon || {};
        var src = icon.quest ? iconSrc(icons, 'quest:' + icon.quest) || SKILL_IMG['tab:quests'] : SKILL_IMG['tab:' + icon.tab];
        if (icon.skill) pin.appendChild(badge(icon.skill, 34));
        else if (src) pin.appendChild(img(src, ''));
        var words = el('div','words');
        words.appendChild(el('div','want',n.title));
        words.appendChild(el('div','why',n.why));
        pin.appendChild(words);
        pins.appendChild(pin);
      });
      wood.appendChild(pins);
      c.appendChild(wood);
    },
    story: function(c, d, icons){
      var sheet = el('div','sheet');
      sheet.appendChild(el('h1','','Our Story'));
      var facts = ['Day ' + fmt(d.day)];
      if (d.totalLevel) facts.push('Total level ' + fmt(d.totalLevel));
      if (d.quests) facts.push(plural(d.quests, 'quest')[0]);
      sheet.appendChild(el('div','day',facts.join(DOT)));
      if (d.party.length) {
        sheet.appendChild(el('div','rule','The party'));
        sheet.appendChild(crew(d.party, d.party.length === 1 ? ' one' : d.party.length === 2 || d.party.length === 4 ? ' two' : ''));
        var rest = d.players - d.party.length;
        if (rest > 0) sheet.appendChild(el('div','day','and ' + fmt(rest) + ' more'));
      }
      if (d.feats.length) {
        sheet.appendChild(el('div','rule','Latest feats'));
        sheet.appendChild(featRows(d.feats, icons, true));
        if (d.moreFeats) sheet.appendChild(el('div','day','and ' + fmt(d.moreFeats) + ' more'));
      }
      if (!d.party.length && !d.feats.length) sheet.appendChild(el('div','blank','The first page is empty. It starts with your first request.'));
      c.appendChild(sheet);
    },
    level_up: function(c, d, icons){
      head(c, 'Level up', d.totalLevel ? 'Total level ' + fmt(d.totalLevel) : null);
      var chat = el('div','chat');
      var top = css(el('div'), 'display:flex;align-items:center;gap:12px');
      top.appendChild(badge(d.skill, 44));
      var words = css(el('div'), 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px');
      words.appendChild(el('div','big clamp clamp2','Congratulations, you just advanced ' + (/^[aeiou]/i.test(d.skill) ? 'an ' : 'a ') + d.skill + ' level.'));
      var lv = d.from && d.from < d.level - 1 ? 'Your ' + d.skill + ' level went from ' + d.from + ' to ' + d.level + '.' : 'Your ' + d.skill + ' level is now ' + d.level + '.';
      words.appendChild(el('div','mid clamp clamp2',lv));
      if (d.by) words.appendChild(el('div','mid clamp clamp2','Thanks to ' + d.by + '.'));
      top.appendChild(words);
      chat.appendChild(top);
      c.appendChild(chat);
      unlockRows(c, d, icons);
      // No progress below the maximum level: the XP is not known, so the card shows no bar.
      if (!d.progress && d.level < 99) return;
      var p = well();
      var l = el('div','label');
      if (d.progress) {
        l.appendChild(el('span','','Next: level ' + (d.level + 1)));
        l.appendChild(el('span','v',fmt(d.progress.toNext) + ' XP to go'));
        p.appendChild(l);
        p.appendChild(bar(Math.max(2, d.progress.pct), null, 'thin'));
      } else {
        l.appendChild(el('span','','Maximum level'));
        l.appendChild(el('span','v',fmt(d.xp) + ' XP'));
        p.appendChild(l);
        p.appendChild(bar(100, null, 'thin'));
      }
      c.appendChild(p);
    },
    death: function(c, d, icons){
      head(c, 'Oh dear, you are dead!', d.time.replace(/^\\d{4}-\\d\\d-\\d\\d/, function(day){ return dayText(day) + ','; }));
      if (d.killer) c.appendChild(el('div','sub o','Probably killed by ' + d.killer));
      c.appendChild(el('div','sub',d.place));
      var list = d.items || [];
      var p = well('Items lost', list.length ? fmt(list.length) : 'none');
      if (list.length) {
        p.appendChild(slots(list, icons, 11, 0));
        var NAMED = 6;
        p.appendChild(el('div','names', list.slice(0, NAMED).map(function(it){ return it.name + (it.count > 1 ? ' x' + fmt(it.count) : ''); }).join(', ')
          + (list.length > NAMED ? ' and ' + (list.length - NAMED) + ' more' : '')));
      } else p.appendChild(el('div','more','Nothing was lost.'));
      c.appendChild(p);
    },
    instruction_receipt: function(c, d, icons, frame){
      var meta = [];
      if (d.durationMs !== undefined) {
        if (d.durationMs < 60000) meta.push(Math.max(1, Math.round(d.durationMs / 1000)) + 's');
        else { var m = Math.round(d.durationMs / 60000); meta.push(m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : Math.max(1, m) + ' min'); }
      }
      if (d.showCost) meta.push(fmt(d.turns) + (d.turns === 1 ? ' turn' : ' turns'), '$' + Number(d.costUsd).toFixed(2));
      var titles = Object.assign(Object.create(null), { failed: 'Request failed', stopped: 'Request stopped', continuing: 'Continuing', blocked: 'Needs your input', incomplete: 'Unfinished', unsuccessful: 'Unsuccessful', unverified: 'Unverified', reply: 'Reply' });
      head(c, titles[d.ended] || 'Request complete', meta.join(DOT));
      if (d.ended === 'failed' || d.ended === 'stopped') c.firstChild.firstChild.classList.add('red');
      if (frame) { var v = el('div','view'); v.appendChild(img(frame, 'Game view')); c.appendChild(v); }
      var chat = el('div','chat');
      chat.appendChild(line('clamp clamp3', [[(d.by || 'Request') + ': ', 'who'], [d.instruction, 'said']]));
      var summary = el('div','game clamp clamp11',d.summary);
      var reply = el('div','reply');
      var portrait = iconSrc(icons, 'portrait');
      if (portrait) {
        reply.appendChild(img(portrait,'Player portrait'));
        reply.appendChild(summary);
        chat.appendChild(reply);
      } else chat.appendChild(summary);
      c.appendChild(chat);
      // Keep the full width for long replies. Never let optional art hide the outcome.
      if (portrait && summary.scrollHeight > 116) reply.replaceWith(summary);
      if (d.proof && d.proof.length) c.appendChild(proof(d));
      var MAX = 8;
      var list = [];
      (d.skills || []).forEach(function(x){
        var parts = [[x.name, 'nm']];
        if (x.after > x.before) parts.push([x.before + ARROW + x.after, 'lv']); else parts.push([String(x.after), 'lv']);
        if (x.xp > 0) parts.push(['+' + fmt(x.xp) + ' XP', 'up']);
        list.push(drop(badge(x.name, 22), parts));
      });
      (d.inventory || []).forEach(function(x){
        var src = iconSrc(icons, x.id);
        var n = x.after - x.before;
        list.push(drop(src ? img(src, x.name) : null, [[x.name, 'nm'], [signed(n), n > 0 ? 'up' : n < 0 ? 'down' : '']]));
      });
      if (list.length) {
        var box = el('div','drops');
        list.slice(0, MAX).forEach(function(x){ box.appendChild(x); });
        if (list.length > MAX) box.appendChild(css(el('span','drop more','and ' + (list.length - MAX) + ' more'), 'padding:0 9px'));
        c.appendChild(box);
      }
      var wins = el('div','quest-wins');
      var rosette = iconSrc(icons, 'rosette');
      (d.questCompletions || []).forEach(function(q){
        var row = el('div','quest-win');
        var src = iconSrc(icons, 'quest:' + q.name);
        if (src) row.appendChild(img(src, q.name));
        var words = css(el('div'), 'flex:1;min-width:0');
        words.appendChild(el('div','caption','Quest complete'));
        words.appendChild(el('div','title',q.name));
        row.appendChild(words);
        if (q.qp) row.appendChild(el('span','value','+' + q.qp + ' QP'));
        if (rosette) row.appendChild(img(rosette, 'Quest seal'));
        wins.appendChild(row);
      });
      if (wins.children.length) {
        c.appendChild(wins);
        if (window.innerHeight && c.getBoundingClientRect().height > window.innerHeight) wins.classList.add('compact');
        if (window.innerHeight && c.getBoundingClientRect().height > window.innerHeight) wins.remove();
      }
      unlockRows(c, d, icons);
    },
    daily_recap: function(c, d, icons){
      head(c, dayText(d.date, { weekday: 'long' }), 'Daily recap');
      // A tile holds nine digits. A longer number gets the short form of the game.
      if (d.counts.length) c.appendChild(stats(d.counts.map(function(x){ return [x.display || (x.value < 1e9 ? fmt(x.value) : stack(x.value).t), x.label]; })));
      if (d.feats) {
        var feats = well('Feats of the day');
        feats.appendChild(featRows(d.feats, icons));
        c.appendChild(feats);
      }
      if (d.party && d.party.length) {
        var heroes = well('Heroes of the day');
        heroes.appendChild(crew(d.party, ' two'));
        c.appendChild(heroes);
      }
      if (d.xp && d.xp.length) {
        var list = d.xp.slice().sort(function(a, b){ return b.xp - a.xp; });
        var top = list[0].xp || 1;
        var p = well('XP by skill');
        var rs = el('div','rows');
        var MAX = 6;
        list.slice(0, MAX).forEach(function(x){
          var r = el('div','r');
          r.appendChild(badge(x.skill, 22));
          r.appendChild(css(el('span','nm',x.skill), 'flex:none;width:110px'));
          r.appendChild(bar(Math.max(2, x.xp / top * 100), null, 'thin'));
          r.appendChild(css(el('span','d up','+' + fmt(x.xp)), 'min-width:72px'));
          rs.appendChild(r);
        });
        more(rs, list.length - MAX);
        p.appendChild(rs); c.appendChild(p);
      }
    }
  });

  // The places of the wear slots on the 2004 equipment screen: column and row, from 1.
  var EQUIP_POS = {
    head: [2, 1], cape: [1, 2], neck: [2, 2], ammo: [3, 2], weapon: [1, 3], body: [2, 3],
    shield: [3, 3], legs: [2, 4], hands: [1, 5], feet: [2, 5], ring: [3, 5]
  };
  var EQUIP_ORDER = ['head', 'cape', 'neck', 'ammo', 'weapon', 'body', 'shield', 'legs', 'hands', 'feet', 'ring'];
  function cap(s){ return s.charAt(0).toUpperCase() + s.slice(1); }

  R.equipment = function(c, d, icons, frame){
    var right = [];
    if (d.combatLevel) right.push('Combat level ' + d.combatLevel);
    head(c, 'Worn equipment', right.join(DOT));
    var by = {};
    d.worn.forEach(function(it){ by[it.slot] = it; });
    function cellFor(s){
      var it = by[s];
      if (it && (!frame || iconSrc(icons, it.id))) return slot(it, icons);
      var cell = el('div',it ? 'slot unavailable' : 'slot empty'), ghost = SKILL_IMG['slot:' + s];
      cell.appendChild(ghost ? img(ghost, cap(s)) : el('div','ghost',cap(s)));
      return cell;
    }
    if (frame) {
      var outfit = well();
      outfit.classList.add('outfit');
      function rack(side, slots){
        var column = el('div','rack ' + side);
        slots.forEach(function(s){
          var row = el('div','gear'), detail = el('div'), it = by[s];
          row.appendChild(cellFor(s));
          detail.appendChild(el('div', it ? 'pos' : 'free', cap(s) + (it && it.count > 1 ? ' x' + fmt(it.count) : '')));
          if (it) detail.appendChild(el('div',it.name.length > 32 ? 'item tiny' : it.name.length > 24 ? 'item small' : 'item',it.name));
          row.appendChild(detail);
          column.appendChild(row);
        });
        outfit.appendChild(column);
        return column;
      }
      rack('left',['head','neck','body','hands','legs','feet']);
      var figure = el('div','figure');
      figure.appendChild(elPortrait(frame));
      outfit.appendChild(figure);
      var other = rack('right',['cape','ammo','weapon','shield','ring']);
      if (d.style) other.appendChild(el('div','style',d.style));
      c.appendChild(outfit);
      return;
    }
    var cols = el('div','cols');
    var doll = css(well(), 'flex:none');
    var g = el('div','doll');
    EQUIP_ORDER.forEach(function(s){
      var cell = cellFor(s);
      cell.style.gridColumn = String(EQUIP_POS[s][0]); cell.style.gridRow = String(EQUIP_POS[s][1]);
      g.appendChild(cell);
    });
    doll.appendChild(g);
    cols.appendChild(doll);
    var list = well(null);
    var rs = el('div','rows');
    var worn = EQUIP_ORDER.filter(function(s){ return by[s]; });
    worn.forEach(function(s){
      var it = by[s];
      var r = el('div','r');
      r.appendChild(css(el('span','',cap(s)), 'color:#ff981f;width:58px;flex:none'));
      r.appendChild(el('span','nm',it.name));
      if (it.count > 1) r.appendChild(css(el('span','d',fmt(it.count)), 'color:#ffff00'));
      rs.appendChild(r);
    });
    if (!worn.length) rs.appendChild(el('div','more','Nothing is worn.'));
    list.appendChild(rs);
    if (d.style) list.appendChild(css(el('div','label'), 'margin-top:4px')).appendChild(el('span','','Style: ' + d.style));
    cols.appendChild(list);
    c.appendChild(cols);
  };

  function elPortrait(src) {
    var face = img(src, 'Player portrait');
    face.className = 'portrait';
    return face;
  }

  R.dialogue = function(c, d, icons){
    head(c, 'Recent dialogue', d.lines.length + (d.lines.length === 1 ? ' page' : ' pages'));
    d.lines.forEach(function(line){
      var row = el('div', line.player ? 'chat player' : 'chat');
      var src = line.player ? iconSrc(icons, 'portrait') : iconSrc(icons, 'npc:' + line.npcId);
      if (src) row.appendChild(img(src,line.speaker));
      var words = el('div','words');
      words.appendChild(el('div','speaker',line.speaker));
      words.appendChild(el('div','speech',line.text));
      row.appendChild(words);
      c.appendChild(row);
    });
  };

  function supplyPanel(skill, title, value){
    var panel = well(), row = el('div','supply-title');
    row.appendChild(badge(skill,22));
    row.appendChild(el('span','',title));
    row.appendChild(el('span','v',value));
    panel.appendChild(row);
    return panel;
  }

  R.inventory = function(c, d, icons){
    head(c, 'Inventory', d.items.length + ' / 28' + DOT + (28 - d.items.length) + ' free');
    var supplies = d.supplies;
    var cells = [];
    d.items.forEach(function(it){ cells[it.slot] = it; });
    var cols = el('div','cols');
    var grid = css(well(), 'flex:none');
    var g = el('div','items tight');
    g.style.gridTemplateColumns = 'repeat(4,44px)';
    for (var i = 0; i < 28; i++) g.appendChild(cells[i] ? slot(cells[i], icons) : el('div','slot empty'));
    grid.appendChild(g);
    var left = el('div','bag-side bag-grid'), right = el('div','bag-side');
    left.appendChild(grid);
    cols.appendChild(left);
    var list = well(null);
    var rs = el('div','rows');
    var grouped = Object.create(null);
    var order = [];
    for (var s = 0; s < 28; s++) {
      var it = cells[s];
      if (!it) continue;
      var key = (it.id === undefined ? '' : String(it.id)) + '|' + it.name;
      if (!grouped[key]) {
        grouped[key] = { id: it.id, name: it.name, count: 0 };
        order.push(key);
      }
      grouped[key].count += it.count;
    }
    if (order.length > 18) rs.classList.add('dense');
    order.forEach(function(k){
      var entry = grouped[k];
      var r = el('div','r');
      var src = iconSrc(icons, entry.id);
      r.appendChild(src ? img(src, entry.name) : el('span','ph'));
      r.appendChild(el('span','nm',entry.name));
      var meal = supplies && supplies.meals[entry.id];
      if (meal) r.appendChild(el('span','heal',(meal.bites > 1 ? meal.bites + ' × ' : '+') + meal.heal + ' HP' + (entry.count > 1 ? ' each' : '')));
      if (entry.count > 1) r.appendChild(css(el('span','d',fmt(entry.count)), 'color:#ffff00'));
      rs.appendChild(r);
    });
    if (!order.length) rs.appendChild(el('div','more','The inventory is empty.'));
    list.appendChild(rs);
    right.appendChild(list);
    cols.appendChild(right);
    c.appendChild(cols);
    if (supplies && supplies.bites) {
      var food = supplyPanel('Hitpoints','Food',stack(supplies.healing).t + ' HP');
      var h = d.health;
      if (h) {
        var life = el('div','food-hp',h.hp + ' / ' + h.maxHp + ' HP');
        life.appendChild(bar(h.hp / h.maxHp * 100, null, 'hp thin'));
        food.appendChild(life);
      }
      var bites = stack(supplies.bites).t + (supplies.bites === 1 ? ' bite' : ' bites');
      if (h) bites += DOT + (h.hp >= h.maxHp ? 'Full health' : (h.maxHp - h.hp) + ' HP missing');
      food.appendChild(el('div','more',bites));
      (order.length > 7 ? left : right).appendChild(food);
    }
    if (supplies && supplies.routes.length) {
      var travel = supplyPanel('Magic','Teleport runes','Magic ' + d.magic);
      if (supplies.staffId !== undefined) {
        var note = el('span','more',supplies.membersStaff ? 'With members-only staff' : 'With equipped staff');
        var staff = iconSrc(icons, supplies.staffId);
        if (staff) note.prepend(img(staff, 'Staff'));
        travel.firstChild.insertBefore(note, travel.firstChild.lastChild);
      }
      var choices = el('div','teleports');
      supplies.routes.forEach(function(route){
        var row = el('div','r'), symbol = SKILL_IMG[route.symbol];
        if (symbol) row.appendChild(img(symbol, route.name));
        var label = el('span','nm',route.name);
        if (route.requirement) label.appendChild(el('span','more',route.requirement));
        row.appendChild(label);
        row.appendChild(el('span','d','×' + stack(route.casts).t));
        choices.appendChild(row);
      });
      travel.appendChild(choices);
      travel.appendChild(el('div','more','Casts per destination using the same runes. Area restrictions apply.'));
      c.appendChild(travel);
    }
  };

  R.bank = function(c, d, icons){
    head(c, 'Bank', 'Seen ' + d.seen);
    var p = well(fmt(d.total) + (d.total === 1 ? ' item' : ' items'));
    if (d.items.length) p.appendChild(slots(d.items, icons, 11, 0));
    else p.appendChild(el('div','more','The bank was empty.'));
    more(p, d.total - d.items.length);
    c.appendChild(p);
  };

  R.skills = function(c, d, icons){
    var total = d.skills.reduce(function(a, s){ return a + s.base; }, 0);
    head(c, 'Skills', d.combatLevel ? 'Combat level ' + d.combatLevel : null);
    var closest = null;
    d.skills.forEach(function(s){
      if (s.progress && s.xp > 0 && (!closest || s.progress.toNext < closest.progress.toNext)) closest = s;
    });
    if (closest) {
      var next = el('div','next');
      next.appendChild(badge(closest.name, 38));
      var goal = well('Closest level' + DOT + closest.name + ' ' + (closest.base + 1), fmt(closest.progress.toNext) + ' XP left');
      goal.appendChild(bar(closest.progress.pct, skillColor(closest.name), 'thin'));
      next.appendChild(goal);
      c.appendChild(next);
    }
    var p = well();
    var g = el('div','sk');
    d.skills.forEach(function(s){
      var t = el('div','skt');
      t.appendChild(badge(s.name, 22));
      t.appendChild(el('span','nm',s.name));
      var lv = el('span','lv');
      var cur = el('span','',s.level);
      if (s.level > s.base) cur.className = 'up'; else if (s.level < s.base) cur.className = 'down';
      lv.appendChild(cur); lv.appendChild(document.createTextNode('/' + s.base));
      t.appendChild(lv);
      if (s.progress) {
        t.classList.add('training');
        t.appendChild(bar(s.progress.pct, skillColor(s.name)));
      }
      g.appendChild(t);
    });
    p.appendChild(g);
    c.appendChild(p);
    var foot = el('div','label');
    css(foot, 'padding:0 4px;font-size:15px');
    foot.appendChild(el('span','','Total level'));
    foot.appendChild(el('span','v',fmt(total)));
    c.appendChild(foot);
    unlockRows(c, d, icons);
  };

  R.ge = function(c, d, icons){
    head(c, 'Grand Exchange', 'Seen ' + d.seen);
    if (!d.offers.length) { var e = well(); e.appendChild(el('div','more','No offers.')); c.appendChild(e); return; }
    d.offers.forEach(function(o){
      var p = css(well(), 'flex-direction:row;align-items:center;gap:10px');
      var src = iconSrc(icons, o.id);
      var ic = el('div','slot');
      if (src) ic.appendChild(img(src, o.name)); else ic.appendChild(el('div','nm',o.name));
      p.appendChild(ic);
      var mid = css(el('div'), 'flex:1;min-width:0;display:flex;flex-direction:column;gap:5px');
      var top = el('div','label');
      top.appendChild(css(el('span','',(o.side === 'buy' ? 'Buy ' : 'Sell ') + o.name), 'color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'));
      top.appendChild(el('span','v',fmt(o.price) + ' gp each'));
      mid.appendChild(top);
      var fill = o.state === 'cancelled' ? '#b40000' : o.state === 'completed' ? '#00b400' : '#ff981f';
      var row = css(el('div'), 'display:flex;align-items:center;gap:10px');
      row.appendChild(bar(o.filled / o.quantity * 100, fill, 'thin'));
      row.appendChild(css(el('span','',fmt(o.filled) + ' / ' + fmt(o.quantity)), 'font-size:13px;color:#fff;white-space:nowrap'));
      mid.appendChild(row);
      p.appendChild(mid);
      var st = el('span','', o.state === 'open' ? 'Open' : cap(o.state));
      st.style.cssText = 'font-size:13px;min-width:74px;text-align:right;color:' + (o.state === 'cancelled' ? '#ff3a2a' : o.state === 'completed' ? '#00ff00' : '#ffff00');
      p.appendChild(st);
      c.appendChild(p);
    });
  };

  function price(n){
    if (n >= 10000000) return Math.floor(n / 1000000) + 'M';
    if (n >= 100000) return Math.floor(n / 1000) + 'K';
    return fmt(n);
  }

  R.shop = function(c, d, icons){
    head(c, d.title, 'Seen ' + d.seen);
    var p = well();
    if (!d.items.length) p.appendChild(el('div','more','The shop had nothing.'));
    var g = el('div','goods');
    d.items.forEach(function(it){
      var row = el('div', it.count ? 'ware' : 'ware out'), box = el('div','slot'), words = el('div','words');
      var src = iconSrc(icons, it.id);
      if (src) box.appendChild(img(src, it.name));
      row.appendChild(box);
      words.appendChild(el('div','wn',it.name));
      words.appendChild(el('div','stock', it.count ? stack(it.count).t + ' in stock' : 'Sold out'));
      row.appendChild(words);
      row.appendChild(el('span','gp',price(it.price) + ' gp'));
      g.appendChild(row);
    });
    p.appendChild(g);
    c.appendChild(p);
  };

  R.prayer = function(c, d){
    head(c, 'Prayer', d.points + ' / ' + d.level + ' points');
    var b = css(el('div'), 'display:flex;align-items:center;gap:10px;padding:0 4px');
    b.appendChild(badge('Prayer', 24));
    b.appendChild(bar(d.points / Math.max(1, d.level) * 100, '#5fb0ff'));
    c.appendChild(b);
    var p = well();
    var g = el('div','pray');
    d.prayers.forEach(function(x){
      var t = el('div','pt' + (x.active ? ' on' : x.level > d.level ? ' lock' : ''));
      var symbol = SKILL_IMG[(x.active || x.level <= d.level ? 'prayeron:' : 'prayeroff:') + skillKey(x.name)];
      if (symbol) t.appendChild(img(symbol, x.name));
      t.appendChild(el('div','pn',x.name));
      t.appendChild(el('div','pl', x.active ? 'Active' : x.level > d.level ? 'Unlock at ' + x.level : 'Level ' + x.level));
      g.appendChild(t);
    });
    p.appendChild(g);
    c.appendChild(p);
    var on = d.prayers.filter(function(x){ return x.active; }).length;
    var summary = on ? on + (on === 1 ? ' prayer is on.' : ' prayers are on.') : 'No prayer is on.';
    if (!d.points) summary = 'Out of Prayer points. Recharge at an altar.';
    c.appendChild(css(el('div','more', summary), 'padding:0 4px' + (d.points ? '' : ';color:#ffb456')));
  };

  function npcPortrait(icons, n){
    var src = n.npcId === undefined ? null : iconSrc(icons, 'npc:' + n.npcId);
    return src ? img(src, n.name) : null;
  }

  var landmarkNames = ${JSON.stringify(MAP_FUNCTIONS)};
  R.nearby = function(c, d, icons, frame){
    head(c, frame && d.area ? 'Nearby' + DOT + d.area : 'Nearby', frame ? 'North up' + DOT + 'Red pin = you' : null);
    if (frame) {
      var area = img(frame, 'Map of the current area');
      area.className = 'area';
      c.appendChild(area);
      if (d.landmarks && d.landmarks.length) {
        var panel = well('Map landmarks','Tile distance');
        var places = el('div','places');
        d.landmarks.forEach(function(place){
          var row = el('div','r'), symbol = SKILL_IMG['landmark:' + place.icon];
          if (symbol) row.appendChild(img(symbol, ''));
          row.appendChild(el('span','nm',landmarkNames[place.icon]));
          row.appendChild(range(place));
          places.appendChild(row);
        });
        panel.appendChild(places);
        c.appendChild(panel);
      }
    }
    var groups = el('div','groups'), others = el('div','others');
    if (d.npcs.length >= 6 && d.players.length + d.items.length <= 4) groups.classList.add('spread');
    c.appendChild(groups);
    function list(parent, kind, label, rowsIn, draw){
      var p = well(label, rowsIn.length ? String(rowsIn.length) : 'none');
      var dot = frame && SKILL_IMG['dot:' + kind];
      if (dot) p.querySelector('.label span').prepend(img(dot, ''));
      if (rowsIn.length) {
        var rs = el('div','rows');
        rowsIn.forEach(function(x){ rs.appendChild(draw(x)); });
        p.appendChild(rs);
      }
      parent.appendChild(p);
    }
    function range(row){
      var n = row.distance;
      var label = el('span','d',n === 0 ? 'Here' : n + (n === 1 ? ' tile' : ' tiles'));
      if (row.bearing !== undefined) {
        var arrow = el('span','bearing');
        arrow.style.transform = 'rotate(' + row.bearing + 'deg)';
        label.appendChild(arrow);
      }
      return label;
    }
    function character(n){
      var r = el('div','r');
      r.appendChild(el('span','nm',n.name));
      if (n.level > 0) r.appendChild(el('span','level','Lv ' + n.level));
      if (n.hpPct !== undefined) r.appendChild(bar(n.hpPct, '#00b400', 'hp thin'));
      r.appendChild(range(n));
      return r;
    }
    list(groups, 'npc', 'NPCs', d.npcs, function(n){
      var face = npcPortrait(icons, n);
      if (n.tackle) {
        var tools = n.tackle.map(function(id){ return iconSrc(icons, id); });
        if (tools.every(Boolean)) {
          face = el('span','tackle');
          tools.forEach(function(src){ face.appendChild(img(src, '')); });
        } else face = badge('Fishing', 34);
      }
      if (!face && !n.service) return character(n);
      var row = el('div','r npc');
      if (face) row.appendChild(face);
      var name = el('div','nm',n.name);
      var meta = el('div','npc-meta');
      if (n.level > 0) meta.appendChild(el('span','level','Lv ' + n.level));
      if (n.service) meta.appendChild(el('span','',n.service));
      if (n.hpPct !== undefined) meta.appendChild(bar(n.hpPct, '#00b400', 'hp thin'));
      if (meta.childElementCount) name.appendChild(meta);
      row.appendChild(name);
      row.appendChild(range(n));
      return row;
    });
    groups.appendChild(others);
    list(others, 'player', 'Players', d.players, character);
    list(others, 'item', 'On the ground', d.items, function(it){
      var r = el('div','r');
      var src = iconSrc(icons, it.id);
      r.appendChild(src ? img(src, it.name) : el('span','ph'));
      r.appendChild(el('span','nm',it.name + (it.count > 1 ? ' x' + fmt(it.count) : '')));
      r.appendChild(range(it));
      return r;
    });
  };

  R.trade = function(c, d, icons){
    head(c, 'Trading with ' + d.partner, (d.screen === 'confirm' ? 'Second screen' : 'First screen') + DOT + 'Seen ' + d.seen);
    var cols = el('div','cols');
    function side(label, list, ok){
      var p = well(label, ok ? 'Accepted' : 'Not accepted');
      p.lastChild.lastChild.style.color = ok ? '#00ff00' : '#ff3a2a';
      if (list.length) p.appendChild(slots(list, icons, 5, 0));
      else p.appendChild(el('div','more','Nothing offered.'));
      cols.appendChild(p);
    }
    side('You offer', d.mine, d.myAccepted);
    side(d.partner + ' offers', d.theirs, d.theirAccepted);
    c.appendChild(cols);
  };

  // Three hues that stay apart for colour-blind eyes on this ground. Grey is the XP of every other skill.
  var PARTS = ['#c78f2e','#5f8fe6','#3da56e'], REST = '#8a8070';
  // One column for each hour. Its height is the total, its parts are the skills.
  R.xp_chart = function(c, d){
    function sum(list){ return list.reduce(function(a, v){ return a + v; }, 0); }
    var total = d.series[0].values, n = d.labels.length;
    var layers = d.series.slice(1).map(function(s, k){ return { name: s.name, values: s.values, color: PARTS[k % PARTS.length] }; });
    var rest = total.map(function(v, i){ return Math.max(0, v - sum(layers.map(function(s){ return s.values[i]; }))); });
    if (sum(rest)) layers.push({ name: layers.length ? 'Other skills' : 'All skills', values: rest, color: REST });
    head(c, 'XP per hour', d.title);
    var leg = el('div','legend');
    leg.appendChild(el('b','',fmt(sum(total)) + ' XP'));
    layers.forEach(function(s){
      var x = el('span'), dot = el('span','dot');
      dot.style.background = s.color;
      x.appendChild(dot);
      x.appendChild(document.createTextNode(s.name));
      if (layers.length > 1) x.appendChild(el('b','',fmt(sum(s.values))));
      leg.appendChild(x);
    });
    c.appendChild(leg);
    var box = well();
    var W = 554, H = 216, L = 48, T = 22, B = 22, slotW = (W - L) / n, barW = Math.min(24, Math.floor(slotW) - 4);
    var best = total.indexOf(Math.max.apply(null, total)), top = Math.max(2, total[best]);
    // A round top for the axis, close above the best hour, with a round half.
    var mag = Math.pow(10, Math.floor(Math.log10(top)));
    var max = [1, 2, 4, 6, 8, 10].map(function(f){ return f * mag; }).filter(function(v){ return v >= top; })[0];
    var svg = svgEl('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H });
    function X(i){ return L + slotW * i + (slotW - barW) / 2; }
    function Y(v){ return T + (H - B - T) * (1 - v / max); }
    function write(text, x, y, anchor, cls){
      var t = svgEl('text', { x: x, y: y, 'text-anchor': anchor, 'class': cls || '' });
      t.textContent = text;
      svg.appendChild(t);
    }
    function axisVal(v){
      if (!v || max < 10000) return fmt(v);
      return max < 1000000 ? v / 1000 + 'K' : v / 1000000 + 'M';
    }
    [0, 0.5, 1].forEach(function(f){
      var y = Math.round(Y(max * f)) + 0.5;
      svg.appendChild(svgEl('line', { x1: L, x2: W, y1: y, y2: y, stroke: f ? '#453c30' : '#7d6f58' }));
      write(axisVal(max * f), L - 8, y + 4, 'end');
    });
    // Every third hour has its name, counted back from now.
    d.labels.forEach(function(l, i){ if ((n - 1 - i) % 3 === 0) write(l, X(i) + barW / 2, H - 5, 'middle'); });
    for (var i = 0; i < n; i++) {
      var y0 = Y(0), parts = layers.filter(function(s){ return s.values[i] > 0; });
      parts.forEach(function(s, k){
        var last = k === parts.length - 1, full = (H - B - T) * s.values[i] / max;
        // A gap of 2 px keeps the parts apart. The top of the column is round.
        var h = Math.max(1, last ? full : full - 2), r = last ? Math.min(4, h) : 0, x = X(i), y = y0 - h;
        svg.appendChild(svgEl('path', { d: 'M' + x + ' ' + y0 + 'V' + (y + r) + 'Q' + x + ' ' + y + ' ' + (x + r) + ' ' + y + 'H' + (x + barW - r) + 'Q' + (x + barW) + ' ' + y + ' ' + (x + barW) + ' ' + (y + r) + 'V' + y0 + 'Z', fill: s.color }));
        y0 -= full;
      });
    }
    if (total[best]) {
      var edge = best < 2 ? 'start' : best > n - 3 ? 'end' : 'middle';
      write(fmt(total[best]), X(best) + (edge === 'start' ? 0 : edge === 'end' ? barW : barW / 2), Y(total[best]) - 6, edge, 'best');
    }
    box.appendChild(svg);
    c.appendChild(box);
  };

  // A page of the quest journal: finished steps struck out, the open steps in dark ink.
  function journalPage(q, icons){
    var page = el('div','page');
    var top = el('div','page-top');
    var src = iconSrc(icons, 'quest:' + q.name);
    if (src) top.appendChild(img(src, q.name));
    top.appendChild(el('span','page-name',q.name));
    if (q.read) top.appendChild(el('span','page-read','read ' + q.read));
    page.appendChild(top);
    var hidden = (q.doneCount || 0) - (q.done || []).length;
    if (hidden > 0) page.appendChild(el('div','step-count',hidden + ' earlier step' + (hidden === 1 ? '' : 's') + ' done'));
    (q.done || []).forEach(function(s){ page.appendChild(el('div','step done',s)); });
    (q.next || []).forEach(function(s){ page.appendChild(el('div','step',s)); });
    if (!q.next && !q.done) page.appendChild(el('div','step-count','Started. I have not read this page yet.'));
    return page;
  }

  R.quests = function(c, d, icons){
    var count = d.completed.length;
    var right = d.totalQuests ? count + ' / ' + d.totalQuests + ' done' : count + ' done';
    if (d.questPoints !== undefined) {
      right += DOT + fmt(d.questPoints) + (d.totalQp ? ' / ' + fmt(d.totalQp) : '') + ' quest points';
    }
    head(c, 'Quest journal', right);
    var rosette = iconSrc(icons, 'rosette');
    if (rosette) c.firstChild.firstChild.prepend(img(rosette, 'Quest seal'));
    if (count > 72) c.classList.add('dense');
    if (d.totalQuests) {
      c.appendChild(bar(count / Math.max(1, d.totalQuests) * 100, '#00b400', 'thin'));
    }
    (d.active || []).forEach(function(q){ c.appendChild(journalPage(q, icons)); });
    if (d.moreActive) c.appendChild(el('div','more','Also in progress: ' + d.moreActive.join(', ')));
    var latest = d.completed.map(function(q){ return q.date; }).filter(function(s){ return /^\\d{4}-\\d{2}-\\d{2}$/.test(s); }).sort().pop();
    if (!count) {
      c.appendChild(el('div','more',d.active ? 'No finished quests yet. The first one is on its way.' : 'No finished quests yet. Ask me: "start Sheep Shearer".'));
    } else {
      var g = el('div','qgrid');
      var art = function(q){ return count <= 72 && iconSrc(icons, 'quest:' + q.name); };
      var anyArt = d.completed.some(art);
      d.completed.forEach(function(q){
        var t = el('div',latest && q.date === latest ? 'qt recent' : 'qt');
        var src = art(q);
        // A quest without an icon keeps its place, so all names start on one line.
        if (anyArt) t.appendChild(src ? img(src, q.name) : el('span','gap'));
        t.appendChild(el('span','qn',q.name));
        if (q.qp !== undefined && q.qp > 0) t.appendChild(el('span','qp','+' + q.qp + (count > 72 ? '' : ' QP')));
        g.appendChild(t);
      });
      c.appendChild(g);
      // Keep the complete name: first with smaller letters, then in the place of the icon.
      Array.prototype.forEach.call(g.querySelectorAll('.qt'), function(t){
        var label = t.querySelector('.qn'), art = t.querySelector('img,.gap');
        if (label.scrollWidth > label.clientWidth) label.style.fontSize = '13px';
        if (art && label.scrollWidth > label.clientWidth) art.remove();
      });
    }
    var foot = [];
    if (latest) foot.push('Newest: ' + dayText(latest));
    if (d.notStarted) foot.push(d.notStarted + ' not started');
    if (d.read) foot.push('Quest list read ' + d.read);
    if (foot.length) c.appendChild(el('div','recorded',foot.join(DOT)));
  };

  var STATE_LABELS = Object.assign(Object.create(null), { live: 'Playing', idle: 'Ready', resting: 'Resting', paused: 'Paused', offline: 'Offline' });
  var THUMB = 'M1 10h5v12H1zM8 10l4.2-8.6c2 .1 3 1.5 2.7 3.3L14.3 9h6.2c1.5 0 2.5 1.3 2.1 2.7l-2.3 8.3c-.3 1.2-1.3 2-2.6 2H8z';
  function panelIcon(parent, key, name){
    var src = SKILL_IMG[key];
    if (!src) return false;
    var icon = img(src, name);
    icon.className = 'panel-icon';
    parent.appendChild(icon);
    return true;
  }
  // Discord shows this card small. So the card has few parts: where we are and what we see, whose
  // request runs and who is next, the goal, and one line of facts.
  R.live_status = function(c, d, icons, frame){
    var state = STATE_LABELS[d.state] ? d.state : 'idle';
    c.classList.add(state);
    var h = el('div','head');
    h.appendChild(el('div','kicker',d.place || 'Our adventurer'));
    var pill = el('span','pill ' + state);
    pill.appendChild(el('span','pdot'));
    pill.appendChild(el('span','',STATE_LABELS[state]));
    h.appendChild(pill);
    c.appendChild(h);

    var view = el('div','view');
    if (frame) {
      var shot = img(frame, 'Game view');
      shot.className = 'shot';
      view.appendChild(shot);
    }
    var hud = el('div','hud');
    // The game icons name the gauges. Without the game files a word does.
    function gauge(key, name, value, pct, color, warn){
      var g = el('div', warn ? 'gauge warning' : 'gauge');
      if (!panelIcon(g, key, name)) g.appendChild(el('span','l',name));
      g.appendChild(el('span','v',value));
      g.appendChild(bar(pct, color, key === 'hitpoints' ? 'hp' : ''));
      hud.appendChild(g);
    }
    if (d.hp) gauge('hitpoints', 'Health', d.hp.hp + '/' + d.hp.maxHp, 100 * d.hp.hp / d.hp.maxHp, '#00b400', d.hp.hp * 4 <= d.hp.maxHp);
    if (d.prayer) gauge('prayer', 'Prayer', d.prayer.points + '/' + d.prayer.level, 100 * d.prayer.points / d.prayer.level, '#5fb0ff', !d.prayer.points);
    if (d.runEnergy !== undefined) gauge('tab:run', 'Run', d.runEnergy + '%', d.runEnergy, '#f4bc39', !d.runEnergy);
    if (d.inventory) {
      var free = d.inventory.max - d.inventory.used;
      gauge('tab:inventory', 'Bag', free > 0 ? free + ' free' : 'Full', 100 * d.inventory.used / d.inventory.max, '#b98a4a', free <= 0);
    }
    if (hud.firstChild) view.appendChild(hud);
    if (view.firstChild) c.appendChild(view);

    if (d.opponent) {
      var npc = d.opponent;
      var opponent = el('div','opponent');
      var face = npcPortrait(icons, npc);
      if (face) opponent.appendChild(face);
      var target = el('div','target');
      var title = el('div','label');
      title.appendChild(el('span','','Fighting' + DOT + npc.name + (npc.level ? ' (level ' + npc.level + ')' : '')));
      title.appendChild(el('span','v',npc.hpPct + '% HP'));
      target.appendChild(title);
      target.appendChild(bar(npc.hpPct, '#00b400', 'hp thin'));
      opponent.appendChild(target);
      c.appendChild(opponent);
    }

    var now = el('div','chat now');
    now.appendChild(line('ask clamp clamp2', d.by ? [[d.by + ': ', 'who'], [d.headline, 'said']] : [[d.headline, d.state === 'live' ? 'said' : 'who']]));
    if (d.detail) now.appendChild(line('doing clamp clamp2', (d.detailLabel ? [[d.detailLabel + ': ', 'k']] : []).concat([[d.detail, '']])));
    (d.queue || []).slice(0, 3).forEach(function(q, i){
      var turn = el('div', i ? 'turn' : 'turn first');
      turn.appendChild(el('span','k',i ? 'Then' : 'Next'));
      turn.appendChild(el('span','tx',(q.user ? q.user + ': ' : '') + q.text));
      if (q.votes) {
        var votes = el('span','votes');
        var thumb = svgEl('svg', { viewBox: '0 0 24 24' });
        thumb.appendChild(svgEl('path', { d: THUMB }));
        votes.appendChild(thumb);
        votes.appendChild(el('span','',fmt(q.votes)));
        turn.appendChild(votes);
      }
      now.appendChild(turn);
    });
    var waiting = d.queueLength - (d.queue ? d.queue.length : 0);
    if (waiting > 0) now.appendChild(el('div','turn', d.queue ? 'and ' + fmt(waiting) + ' more' : fmt(waiting) + ' waiting'));
    c.appendChild(now);

    if (d.note) {
      var note = el('div','notice' + (d.noteTone === 'error' || d.noteTone === 'info' ? ' ' + d.noteTone : ''));
      note.appendChild(el('div','clamp clamp3',d.note));
      c.appendChild(note);
    }

    if (d.goal) {
      var gp = d.goal, goal = well();
      goal.classList.add('goal');
      // A request can be the goal itself. Its words are above then.
      if (gp.title !== d.headline) goal.appendChild(line('name clamp clamp2', [[gp.autopilot ? 'Autopilot: ' : 'Goal: ', 'k'], [gp.title, '']]));
      if (gp.pct !== undefined) {
        var track = bar(gp.pct, gp.met ? '#00a51e' : gp.autopilot ? '#b57f00' : '#00882c');
        var tail = [], inside = el('span','in');
        if (gp.current !== undefined && gp.target !== undefined) tail.push(fmt(gp.current) + ' / ' + fmt(gp.target));
        if (gp.met) tail.push('reached');
        else if (gp.eta) tail.push('about ' + gp.eta + ' left');
        inside.appendChild(el('span','',Math.floor(gp.pct) + '%'));
        inside.appendChild(el('span','',tail.join(DOT)));
        track.appendChild(inside);
        goal.appendChild(track);
      }
      c.appendChild(goal);
    }

    var facts = el('div','facts');
    function fact(icon, name, value, gain){
      var f = el('span');
      if (icon.indexOf('tab:') === 0) panelIcon(f, icon, name); else f.appendChild(badge(icon, 22));
      f.appendChild(el('span','',name));
      f.appendChild(el('span','v',value));
      if (gain) f.appendChild(el('span','up',gain));
      facts.appendChild(f);
    }
    if (d.training) fact(d.training.name, d.training.name, fmt(d.training.level), '+' + fmt(d.training.xpPerHour) + ' xp/h');
    if (d.slayer) fact('Slayer', d.slayer.name, fmt(d.slayer.left) + ' left');
    if (d.combatLevel !== undefined) fact('tab:combat', 'Combat', fmt(d.combatLevel));
    if (d.totalLevel !== undefined) fact('tab:skills', 'Total', fmt(d.totalLevel));
    if (d.quests) fact('tab:quests', 'Quests', d.quests.total !== undefined ? d.quests.done + '/' + d.quests.total : fmt(d.quests.done));
    if (d.prayer && d.prayer.points) {
      d.prayer.active.slice(0, 2).forEach(function(name){
        var praying = el('span','praying');
        panelIcon(praying, 'prayeron:' + skillKey(name), name);
        praying.appendChild(el('span','',name));
        facts.appendChild(praying);
      });
      if (d.prayer.active.length > 2) facts.appendChild(el('span','praying','+' + (d.prayer.active.length - 2)));
    }
    if (d.spend) facts.appendChild(el('span','','$' + Number(d.spend.usedUsd).toFixed(2) + ' of $' + Number(d.spend.capUsd).toFixed(2) + ' this month'));
    if (facts.firstChild) c.appendChild(facts);
  };

  // Cut the skill, prayer, equipment and map icons once per card tab. Magenta is transparent.
  // Returns the number of icons. Runs once, when the card tab opens.
  window.loadSkillIcons = function(sheets, cells, defaultSize){
    var cache = {};
    function load(src){
      if (!cache[src]) cache[src] = new Promise(function(res){ var i = new Image(); i.onload = function(){ res(i); }; i.onerror = function(){ res(null); }; i.src = src; });
      return cache[src];
    }
    return Promise.all(Object.keys(cells).map(function(name){
      var c = cells[name];
      var size = c.size || defaultSize;
      var height = c.height || size;
      var src = sheets[c.sheet];
      if (typeof src !== 'string' || src.indexOf('data:image/png;base64,') !== 0) return null;
      return load(src).then(function(im){
        if (!im) return;
        var cols = im.naturalWidth / size;
        if (!Number.isInteger(cols) || cols < 1 || (Math.floor(c.index / cols) + 1) * height > im.naturalHeight) return;
        var cv = document.createElement('canvas'); cv.width = size; cv.height = height;
        var g = cv.getContext('2d');
        g.drawImage(im, (c.index % cols) * size, Math.floor(c.index / cols) * height, size, height, 0, 0, size, height);
        var px = g.getImageData(0, 0, size, height), d = px.data, seen = 0;
        for (var k = 0; k < d.length; k += 4) {
          if (d[k] === 255 && d[k + 1] === 0 && d[k + 2] === 255) d[k + 3] = 0;
          else if (d[k + 3]) seen++;
        }
        if (!seen) return;
        g.putImageData(px, 0, 0);
        SKILL_IMG[name] = cv.toDataURL('image/png');
      });
    })).then(function(){ return Object.keys(SKILL_IMG).length; });
  };

  // Some cards measure their text while they draw, so the page needs its fonts before the first card.
  // A font that fails to load leaves the system font.
  var fontsReady = document.fonts
    ? Promise.all(Array.from(document.fonts, function(f){ return f.load().catch(function(){}); })) : Promise.resolve();

  // Draws the card and returns the height of its content in CSS pixels.
  // Optional PNG data URL for the game view, equipment portrait or nearby map.
  window.renderCard = function(kind, data, icons, frame){
    var draw = R[kind];
    if (!draw) throw new Error('unknown card kind');
    return fontsReady.then(function(){ return paint(draw, kind, data, icons, frame); });
  };

  function paint(draw, kind, data, icons, frame){
    var root = document.getElementById('root');
    root.replaceChildren();
    var card = el('div','card ' + kind);
    root.appendChild(card);
    var view = typeof frame === 'string' && frame.indexOf('data:image/png;base64,') === 0 ? frame : null;
    var iconMap = icons || {};
    var prevMerged = MERGED_ICONS;
    MERGED_ICONS = iconMap;
    try {
      mergeIcons(iconMap);
      draw(card, data, iconMap, view);
    } finally {
      evictIcons();
      MERGED_ICONS = prevMerged;
    }
    var imgs = Array.prototype.slice.call(card.querySelectorAll('img'));
    return Promise.all(imgs.map(function(i){ return i.decode().catch(function(){}); })).then(function(){
      return Math.ceil(card.getBoundingClientRect().height);
    });
  }

  window.clearCard = function(){
    var root = document.getElementById('root');
    if (!root) return;
    var imgs = root.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) imgs[i].removeAttribute('src');
    root.replaceChildren();
  };
})();
`;

// The CSP blocks every load except inline style, inline script, data: images and data: fonts.
export const CARD_PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>${CSS}</style></head><body><div id="root" style="width:100vw"></div>
<script>${CARD_PAGE_SCRIPT}</script></body></html>`;
