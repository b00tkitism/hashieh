import { cssVarV2 } from '@toeverything/theme/v2';
import { style } from '@vanilla-extract/css';

export const items = style({
  overflowY: 'auto',
  maxHeight: '65dvh',
  overscrollBehavior: 'contain',
});
export const label = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  textAlign: 'start',
  flex: 1,
  minWidth: 0,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});
export const owner = style({
  fontSize: 12,
  lineHeight: '16px',
  color: cssVarV2.text.secondary,
});
export const shortcuts = style({
  display: 'flex',
  gap: 8,
  overflowX: 'auto',
  padding: '8px 16px',
  maxWidth: '100%',
});
const button = style({
  minHeight: 44,
  color: cssVarV2.text.primary,
  touchAction: 'manipulation',
  ':focus-visible': {
    outline: '2px solid ' + cssVarV2.button.primary,
    outlineOffset: -2,
  },
  ':disabled': { opacity: 0.6 },
});
export const shortcut = style([
  button,
  {
    display: 'flex',
    alignItems: 'center',
    flex: '0 0 auto',
    maxWidth: '70vw',
    padding: '6px 12px',
    fontSize: 15,
    borderRadius: 12,
    border: '1px solid ' + cssVarV2.layer.insideBorder.border,
    background: cssVarV2.layer.background.primary,
  },
]);
export const trigger = style([
  button,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 24,
    width: 44,
    padding: 0,
    border: 0,
    borderRadius: 10,
    background: 'transparent',
  },
]);
