import { describe, expect, test } from 'bun:test';
import { amount, bare, hasLimit, placesIn, plainWords, requestParts, requestSteps } from './request-words';

const steps = (request: string) => requestSteps(plainWords(request));

describe('the words of a request', () => {
  test('a request splits at its steps and not inside a name', () => {
    expect(requestParts('chop oak logs, then bank them; walk to falador and look around')).toEqual(['chop oak logs', 'bank them', 'walk to falador', 'look around']);
    expect(requestParts('go to the bank and check the time')).toEqual(['go to the bank', 'check the time']);
    expect(requestParts('go to falador, chop and bank oak logs')).toEqual(['go to falador', 'chop oak logs', 'bank oak logs']);
    expect(requestParts('kill the black knight and white knight')).toEqual(['kill the black knight and white knight']);
    expect(requestParts('kill 5 cows and bank, and after that loot the hides')).toEqual(['kill 5 cows', 'bank', 'loot the hides']);
  });

  test('each way to write "and then" starts a new step', () => {
    for (const join of [' and ', ', ', '. ', '; ', '! ', '\n', ' - ', ' -> ', ' & ', ' + ', ' n ', ' plus ', ' then ', ' and then ', ', later ', ' and finally ', ' when done ', " once you're done ", ' followed by ', ' but first ',
      ' and please ', ' and can u ', ' and maybe ', ' and dont forget to ', ' and i want you to ', ' for me and ']) {
      expect([join, ...steps('fish at draynor' + join + 'kill 5 cows')]).toEqual([join, 'train fishing at draynor', 'kill 5 cows']);
    }
  });

  test('polite words, short forms and number words', () => {
    for (const [request, plain] of [
      ['Hey bot, can u go kill 5 cows for me pls!', 'go kill 5 cows'],
      ['i want you to go to Falador', 'go to falador'],
      ["I'd like you to quickly chop 10 logs", 'chop 10 logs'],
      ['chop 10 logs fast, bot', 'chop 10 logs'],
      ['chop 10 logs as soon as possible', 'chop 10 logs'],
      ['We need to get twenty-five fishing', 'get 25 fishing'],
      ['chop twenty oak logs & bank them', 'chop 20 oak logs and bank them'],
      ['kill a couple of goblins', 'kill 2 goblins'],
      ['kill a dozen goblins', 'kill 12 goblins'],
      ['collect two hundred feathers', 'collect 200 feathers'],
      ['make 2.5k gp', 'make 2500 gp'],
      ['make 500gp', 'make 500 gp'],
      ['chop 20x oak logs', 'chop 20 oak logs'],
      ['get lvl 40 attack', 'get level 40 attack'],
      ['chop at least ten oak logs', 'chop 10 oak logs'],
      ['nice, now chop oak logs (near draynor) when you can, thx :)', 'chop oak logs near draynor'],
      ['chop 10 logs in total, by the way', 'chop 10 logs'],
      ['dont forget to feed the cat', 'feed the cat'],
      ['drink the super strength(3)', 'drink the super strength(3)'],
      // These are no numbers.
      ['wield the two-handed sword', 'wield the two-handed sword'],
      ['do that one again', 'do that one again'],
    ] as const) expect([request, plainWords(request)]).toEqual([request, plain]);
  });

  test('each step gets the words that the rules know', () => {
    for (const [request, ...known] of [
      ['go kill 5 cows, bank and go to falador', 'kill 5 cows', 'bank', 'go to falador'],
      ['can u chop at least ten oak logs nd bank em', 'chop 10 oak logs', 'bank them'],
      ['walk to the bank and open it', 'walk to the bank', 'open the bank'],
      ['take 5 lobsters and a knife from the bank', 'withdraw 5 lobsters', 'withdraw a knife from the bank'],
      ['put my logs in the bank', 'bank my logs in the bank'],
      ['mine 5 copper, 5 tin and 5 iron', 'mine 5 copper', 'mine 5 tin', 'mine 5 iron'],
      ['kill 5 cows, then 5 goblins, then kill 5 more', 'kill 5 cows', 'kill 5 goblins', 'kill 5 more goblins'],
      ['complete a quest and then complete another', 'complete a quest', 'complete another quest'],
      ['kill cows and goblins', 'kill cows', 'kill goblins'],
      ['fish for 2 hours and 30 minutes', 'train fishing for 2 hours and 30 minutes'],
      ['fish until level 40', 'get fishing to 40'],
      ['chop until we are 40', 'get woodcutting to 40'],
      ['chop until 20', 'chop until 20'],
      ['mine until you have 28', 'mine until you have 28'],
      ['fish for lobsters', 'fish for lobsters'],
      ['cut some willows', 'chop some willows'],
      ['cut a ruby', 'cut a ruby'],
      ['i need 20 logs', 'get 20 logs'],
      ['fill the bag with iron ore', 'get iron ore until the bag is full'],
      ['chop a full bag of oak logs', 'chop oak logs until the bag is full'],
      ['chop oak logs until ur bag is full, bank them, then chop 10 more', 'chop oak logs until the bag is full', 'bank them', 'chop 10 more oak logs'],
      ['go fishing at draynor until lvl 40', 'get fishing to 40 at draynor'],
      ['train attack on goblins until level 20', 'get attack to 20', 'fight goblins'],
      ['train woodcutting on oaks', 'train woodcutting for oaks'],
      ['visit falador', 'go to falador'],
      ['visit falador, then fish there', 'go to falador', 'train fishing at falador'],
      ['go to varrock, chop 5 logs there until the bag is full and bank them there', 'go to varrock', 'chop 5 logs at varrock until the bag is full', 'bank them at varrock'],
      ['go to falador and wait there', 'go to falador', 'wait there'],
      ['cook all of the lobsters', 'cook the lobsters'],
      ['cook all of them', 'cook all of them'],
      ['hunt and kill 5 cows', 'kill 5 cows'],
      ['chop down and collect 5 logs', 'chop 5 logs'],
      // A skill and a place are no verbs.
      ['train attack and kill goblins', 'train attack', 'kill goblins'],
      ['go to the mine and collect 5 coal', 'go to the mine', 'collect 5 coal'],
      ['bank and get 5 eggs', 'bank', 'get 5 eggs'],
      ['kill cows and all the goblins', 'kill cows', 'kill all the goblins'],
      ['make a fire', 'light the fire'],
      // One wish, and not two steps.
      ['bank everything except the axe and the tinderbox', 'bank everything except the axe and the tinderbox'],
      ['walk to 3200, 3400', 'walk to 3200, 3400'],
      ['talk to hans again', 'talk to hans again'],
    ] as const) expect([request, ...steps(request)]).toEqual([request, ...known]);
  });

  test('the number and the name of the items', () => {
    for (const [words, min, name] of [['20 oak logs', 20, 'oak logs'], ['some oak logs', 1, 'oak logs'], ['a few oak logs', 3, 'oak logs'], ['several of the cows', 3, 'cows'], ['another cow', 1, 'cow'], ['a bag of the oak logs', 20, 'oak logs'], ['2 inventories of iron ore', 40, 'iron ore']] as const) {
      expect([words, amount(words)]).toEqual([words, expect.objectContaining({ min, name })]);
    }
    // Nobody can say how many "a lot" is, so the words stay and no rule knows them.
    for (const words of ['a lot of oak logs', 'lots of cows']) expect(amount(words).name).toContain('lot');
    for (const words of ['5 logs near draynor', '5 logs on karamja', '5 logs near (3200, 3400)', '5 logs without dying', "5 logs for doric's quest", '5 logs until we drop']) expect([words, bare(words)]).toEqual([words, '5 logs']);
    // A number or an action behind the place is no part of it, so the words stay and no rule knows them.
    for (const words of ['logs near draynor 10', 'logs at draynor dance', 'logs for me 10', 'logs near draynor twice']) expect([words, bare(words)]).toEqual([words, words]);
  });

  test('the check of the place gets each word that a rule does not see', () => {
    for (const [step, ...places] of [
      ['chop 5 logs near draynor', 'near draynor'], ['kill 5 cows in full rune near lumbridge', 'in full rune', 'near lumbridge'], ['mine near (3285, 3365)', 'near (3285, 3365)'],
      ['fish at draynor next to the river', 'next to the river', 'at draynor'], ['cook them on the range', 'on the range'], ['wear the hat'], ['put on the hat'],
      ['get 5 logs for bob', 'for bob'], ['fish for shrimps near draynor for bob', 'near draynor', 'for bob'], ['chop 5 logs for my firemaking training'],
    ] as const) expect([step, ...placesIn(step)]).toEqual([step, ...places]);
  });

  test('a price is no limit on the work, and "do not forget" is none', () => {
    for (const text of ['buy a tinderbox for up to 5 coins', "don't forget to bank the logs", 'do not forget to bank the logs', 'keep fishing', 'keep on killing cows', 'keep the logs in the bank']) expect([text, hasLimit(text)]).toEqual([text, false]);
    for (const text of ['kill 5 cows without dying', "don't sell the logs", 'bank everything except the axe', 'keep the key']) expect([text, hasLimit(text)]).toEqual([text, true]);
  });

  test('a limit is no part of its step, and no step hides behind the words of a limit', () => {
    for (const [request, ...parts] of [
      ['kill 5 cows but keep the key', 'kill 5 cows'], ['chop 5 logs, do not bank them', 'chop 5 logs'], ["kill 5 cows and don't die, then bank everything", 'kill 5 cows', 'bank everything'],
      ['kill 5 cows with no food, never eat', 'kill 5 cows'], ['only use magic and kill 5 cows', 'kill 5 cows'], ['kill 5 cows, avoid the bull and never go to the bank', 'kill 5 cows'], ['keep the key'],
      ['chop 5 logs and keep them in the bank', 'chop 5 logs', 'keep them in the bank'], ['kill 5 cows, keep fishing', 'kill 5 cows', 'keep fishing'],
      ...["but don't forget to", ', but do not forget to', 'but remember to', 'but also'].map(but => ['chop 5 logs ' + but + ' bank them', 'chop 5 logs', 'bank them']),
      ...["kill cows but don't stop before we have 20 hides", "kill cows and don't stop until we have 20 hides", 'kill 5 cows and avoid the guards while you fish',
        'chop 5 logs but keep some logs to burn them', "chop 5 logs and don't come back without a pot"].map(request => [request, request]),
    ]) expect([request, ...steps(request!)]).toEqual([request, ...parts]);
  });

  test('a long message without sense is read quickly', () => {
    const started = performance.now();
    for (const word of ['a ', '5 ', 'get a ', 'and ', 'the bank ', 'for me ', 'go and ', 'kill 5 more ', 'to ', 'until ', 'twenty ', ', ', 'take x from ', "a'", 'at ', 'near the ', 'for a ', 'then ', 'kill x, y, ', 'mine 5 x and 5 y ', '(', ':)', ' ']) steps(word.repeat(Math.ceil(4000 / word.length)));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
