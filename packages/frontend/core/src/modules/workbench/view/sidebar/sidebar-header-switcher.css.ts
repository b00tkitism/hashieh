import { style } from '@vanilla-extract/css';

export const iconContainer = style({
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  pointerEvents: 'none',
});

export const scroller = style({
  minWidth: 0,
  overflowX: 'auto',
  scrollbarWidth: 'none',
  borderRadius: 8,
});

export const tabs = style({
  width: 'max-content',
});
