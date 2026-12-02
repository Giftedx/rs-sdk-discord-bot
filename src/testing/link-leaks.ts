// Test helper: finds masked links ("[text](url)", whose shown text can name another site) and
// URLs outside <...> (which Discord previews) in text the bot posts.

export interface LinkLeaks {
  masked: boolean;
  bare: string[];
}

export const linkLeaks = (s: string): LinkLeaks => ({
  masked: s.includes(']('),
  bare: (s.match(/<https?:\/\/[^\s<>]+>|https?:\/\/[^\s<>]+/gi) ?? []).filter((m) => !m.startsWith('<')),
});
