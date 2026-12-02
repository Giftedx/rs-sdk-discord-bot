import { describe, expect, test } from 'bun:test';
import { linkLeaks } from './link-leaks';

describe('linkLeaks', () => {
  test('reports a masked link and each URL outside <...>, so a post check cannot pass by accident', () => {
    expect(linkLeaks('[runescape.com](<https://evil.invalid/p>)')).toEqual({ masked: true, bare: [] });
    expect(linkLeaks('[x]\u200b(<https://evil.invalid/p>) and https://evil.invalid/b')).toEqual({
      masked: false,
      bare: ['https://evil.invalid/b'],
    });
    expect(linkLeaks('see HTTP://EVIL.INVALID/x')).toEqual({ masked: false, bare: ['HTTP://EVIL.INVALID/x'] });
  });

  test('a URL wrapped in <...>, a broken masked link and a dangling "<htt" are not leaks', () => {
    expect(linkLeaks('[x]\u200b(<https://evil.invalid/p>) <http://evil.invalid/q>. <htt')).toEqual({ masked: false, bare: [] });
  });
});
