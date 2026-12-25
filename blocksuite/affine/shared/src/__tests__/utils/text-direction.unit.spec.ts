import { describe, expect, test } from 'vitest';

import { getTextDirection } from '../../utils/text-direction';

describe('the direction of a text', () => {
  test.each([
    ['سلام دنیا', 'rtl'],
    ['مرحبا', 'rtl'],
    ['שלום', 'rtl'],
    ['اردو', 'rtl'],
    ['Hello سلام', 'ltr'],
    ['سلام Hello', 'rtl'],
    ['Привет', 'ltr'],
    ['你好', 'ltr'],
    ['(۱۲) - «سلام»', 'rtl'],
    ['1. (2) "Hello"', 'ltr'],
    ['\u200Fabc', 'rtl'],
    ['\u200Eسلام', 'ltr'],
  ])('%s', (text, direction) => {
    expect(getTextDirection(text)).toBe(direction);
  });

  test.each(['', ' ', '123', '۱۲۳', '(!?)', '\u200C', '😀'])(
    'none without a letter: "%s"',
    text => {
      expect(getTextDirection(text)).toBeNull();
    }
  );
});
