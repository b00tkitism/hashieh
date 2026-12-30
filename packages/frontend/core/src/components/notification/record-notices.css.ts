import { cssVarV2 } from '@toeverything/theme/v2';
import { style } from '@vanilla-extract/css';

export const section = style({
  padding: '4px 8px 10px',
  borderBottom: '1px solid ' + cssVarV2('layer/insideBorder/border'),
  fontSize: 14,
  lineHeight: '20px',
  textAlign: 'start',
  color: cssVarV2('text/primary'),
  overflowWrap: 'anywhere',
});
export const heading = style({
  fontSize: 14,
  fontWeight: 600,
  margin: '0 0 4px',
});
export const row = style({
  paddingBlock: 6,
  display: 'grid',
  gap: 4,
  borderBlockStart: '1px solid ' + cssVarV2('layer/insideBorder/border'),
});
export const actions = style({ display: 'flex', flexWrap: 'wrap', gap: 4 });
export const button = style({
  font: 'inherit',
  color: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  padding: '6px 10px',
  border: '1px solid ' + cssVarV2('layer/insideBorder/border'),
  borderRadius: 8,
  minBlockSize: 36,
  maxInlineSize: '100%',
  selectors: {
    '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 1 },
    '&:hover': { background: cssVarV2('layer/background/hoverOverlay') },
    '&:disabled': { cursor: 'default', opacity: 0.55 },
    '&[data-unread=true]': { fontWeight: 600 },
    '[data-mobile] &': { minBlockSize: 44 },
  },
});
export const time = style({ color: cssVarV2('text/secondary'), fontSize: 12 });
export const detail = style({
  background: cssVarV2('layer/background/secondary'),
  borderRadius: 8,
  padding: 10,
  display: 'grid',
  gap: 6,
});
export const value = style({
  margin: 0,
  whiteSpace: 'pre-wrap',
  userSelect: 'text',
});

// The full-width Sonner container is transparent to touch. Only the visible
// alert can handle a tap, keeping the header buttons reachable in both layouts.
export const mobileAlert = style({
  minBlockSize: 44,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  maxInlineSize: '100%',
  color: cssVarV2('text/primary'),
  backgroundColor: cssVarV2('layer/background/primary'),
  border: '1px solid ' + cssVarV2('layer/insideBorder/border'),
  borderRadius: 22,
  padding: '8px 14px',
  textAlign: 'start',
  fontSize: 15,
  selectors: {
    '[data-sonner-toast][data-visible="true"][data-removed="false"] &': {
      pointerEvents: 'auto',
    },
    '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 1 },
  },
});
export const alertTitle = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});
