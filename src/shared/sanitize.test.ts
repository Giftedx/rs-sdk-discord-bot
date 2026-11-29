import { describe, expect, test } from 'bun:test';
import {
  DISCORD_MAX,
  redactLabeledSecrets,
  redactNames,
  redactSecrets,
  sanitizeDiscordText,
  sanitizeForDiscord,
} from './sanitize';

describe('redactSecrets', () => {
  test('redacts longest-first, deduplicates, and matches case-insensitively', () => {
    const out = redactSecrets('toke toke-long TOKE-LONG ToKe', ['toke', 'toke-long', 'toke']);
    expect(out).toBe('<secret> <secret> <secret> <secret>');
  });

  test('does not re-match replacement marker when a secret is "secret"', () => {
    expect(redactSecrets('my secret value', ['secret'])).toBe('my <secret> value');
  });

  test('supports dynamic secret provider functions', () => {
    let current = 'alpha-1111';
    const provider = () => [current, 'beta-2222'];
    expect(redactSecrets('alpha-1111 and beta-2222', provider)).toBe('<secret> and <secret>');
    current = 'gamma-3333';
    expect(redactSecrets('gamma-3333 stays hidden, alpha-1111 old', provider)).toBe('<secret> stays hidden, alpha-1111 old');
  });

  test('redactLabeledSecrets applies per-secret labels longest-first and case-insensitively', () => {
    const out = redactLabeledSecrets('a TOK_LONG b tok1 c TOK_LONG', [
      { secret: 'tok1', replacement: '<short>' },
      { secret: 'tok_long', replacement: '<long>' },
    ]);
    expect(out).toBe('a <long> b <short> c <long>');
  });
});

describe('sanitizeForDiscord', () => {
  test('breaks mass and entity mentions and caps length with well-formed UTF-16', () => {
    const out = sanitizeForDiscord('hi @everyone @here <@123> <@!456> <#789> tok-secret', ['tok-secret']);
    expect(out).not.toContain('@everyone');
    expect(out).not.toContain('@here');
    expect(out).not.toContain('<@123>');
    expect(out).toContain('<secret>');

    const emojiPrefix = `${'a'.repeat(DISCORD_MAX - 16)}😀${'b'.repeat(20)}`;
    const cut = sanitizeForDiscord(emojiPrefix, [], DISCORD_MAX);
    expect(cut.length).toBeLessThanOrEqual(DISCORD_MAX);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut).toContain('[... cut ...]');

    const tiny = sanitizeForDiscord(`${'x'.repeat(9)}😀`, [], 10);
    expect(tiny.length).toBeLessThanOrEqual(10);
    expect(tiny.isWellFormed()).toBe(true);
  });
});

describe('sanitizeDiscordText', () => {
  test('strips secrets before whole-word name replacement and handles >= 3 char embedNames', () => {
    // Short 3-char name "ant" must not corrupt "sk-ant-12345" before secret redaction.
    const out = sanitizeDiscordText('key sk-ant-12345 for ant and ant_1', ['sk-ant-12345'], ['ant'], 'my character', 2000, true);
    expect(out).toBe('key <secret> for my character and <secret>_1');
  });

  test('does not corrupt replacement string when a 3-char name is a substring of replacement', () => {
    const out = sanitizeDiscordText('char walked past char_alt', [], ['char'], 'my character', 2000, true);
    expect(out).toBe('my character walked past <secret>_alt');
  });

  test('redactNames ignores names shorter than 3 chars', () => {
    expect(redactNames('ab and abc', ['ab', 'abc'], 'X')).toBe('ab and X');
  });
});
