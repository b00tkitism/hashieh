import keywords from '@blocksuite/icons/keywords/en.json';
import { cssVarV2 } from '@toeverything/theme/v2';

export type Icon = {
  name: string;
  keywords: string[];
};

export const icons = keywords['Emoji Panel'] as Icon[];
const colors = cssVarV2.block.callout.icon;
export const iconColors = {
  red: colors.red,
  orange: colors.orange,
  yellow: colors.yellow,
  green: colors.green,
  teal: colors.teal,
  blue: colors.blue,
  purple: colors.purple,
  magenta: colors.magenta,
  grey: colors.grey,
} as const;
