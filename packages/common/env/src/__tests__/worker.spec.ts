import { afterEach, describe, expect, test, vi } from 'vitest';

import { canShareWorker } from '../worker.js';

afterEach(() => vi.unstubAllGlobals());

const browser = (vendor: string, userAgent: string) => {
  vi.stubGlobal('SharedWorker', class {});
  vi.stubGlobal('navigator', { vendor, userAgent });
};

describe('canShareWorker', () => {
  const apple = 'Apple Computer, Inc.';
  const webkit = 'AppleWebKit/605.1.15 (KHTML, like Gecko)';
  const iPhone = `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${webkit}`;
  const mac = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit}`;

  // WebKit bugs 318873 and 324094
  test.each([
    ['Safari on a Mac', `${mac} Version/27.3 Safari/605.1.15`],
    [
      'Safari on an iPhone',
      `${iPhone} Version/27.3 Mobile/15E148 Safari/604.1`,
    ],
    ['Chrome on an iPhone', `${iPhone} CriOS/143.0 Mobile/15E148 Safari/604.1`],
    ['Chrome on an iPad', `${mac} CriOS/143.0 Mobile/15E148 Safari/604.1`],
    ['Firefox on an iPad', `${mac} FxiOS/146.0 Mobile/15E148 Safari/605.1.15`],
  ])('is false in %s', (_, userAgent) => {
    browser(apple, userAgent);
    expect(canShareWorker()).toBe(false);
  });

  const blink = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0';
  test.each([
    ['Chrome', 'Google Inc.', `Mozilla/5.0 (Macintosh) ${blink} Safari/537.36`],
    [
      'Edge',
      'Google Inc.',
      `Mozilla/5.0 (Windows NT 10.0) ${blink} Safari/537.36 Edg/143.0.0.0`,
    ],
    [
      'Firefox on a Mac',
      '',
      'Mozilla/5.0 (Macintosh; rv:146.0) Gecko/20100101 Firefox/146.0',
    ],
  ])('is true in %s', (_, vendor, userAgent) => {
    browser(vendor, userAgent);
    expect(canShareWorker()).toBe(true);
  });

  test('is false without SharedWorker, as in Chrome on Android', () => {
    vi.stubGlobal('navigator', { vendor: 'Google Inc.' });
    expect(canShareWorker()).toBe(false);
  });
});
