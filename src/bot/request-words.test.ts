import { describe, expect, test } from 'bun:test';
import { requestParts } from './request-words';

describe('requestParts', () => {
  test('a request splits at its steps and not inside a name', () => {
    expect(requestParts('chop oak logs, then bank them; walk to falador and look around')).toEqual(['chop oak logs', 'bank them', 'walk to falador', 'look around']);
    expect(requestParts('go to the bank and check the time')).toEqual(['go to the bank', 'check the time']);
    expect(requestParts('go to falador, chop and bank oak logs')).toEqual(['go to falador', 'chop oak logs', 'bank oak logs']);
    expect(requestParts('kill the black knight and white knight')).toEqual(['kill the black knight and white knight']);
  });
});
