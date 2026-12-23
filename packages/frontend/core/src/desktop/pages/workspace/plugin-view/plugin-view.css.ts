import { cssVar } from '@toeverything/theme';
import { style } from '@vanilla-extract/css';

export const title = style({
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '0 8px',
  fontWeight: 600,
  minWidth: 0,
  userSelect: 'none',
});

export const icon = style({
  display: 'flex',
  flexShrink: 0,
  color: cssVar('iconColor'),
});

export const name = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const body = style({
  width: '100%',
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
});
