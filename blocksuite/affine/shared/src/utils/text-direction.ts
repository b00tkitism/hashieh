export type Direction = 'ltr' | 'rtl';

/** A letter, or a mark that stands for one, as in the rules for `dir=auto`. */
const strong = /[\p{L}\u200E\u200F\u061C]/u;
const rightToLeft =
  /[\u0590-\u08FF\u200F\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** The direction of the first letter. Digits and signs have none. */
export function getTextDirection(text: string): Direction | null {
  const letter = text.match(strong)?.[0];
  return letter ? (rightToLeft.test(letter) ? 'rtl' : 'ltr') : null;
}
