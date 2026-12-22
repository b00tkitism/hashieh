import { fallbackVar, style } from '@vanilla-extract/css';

import { globalVars } from '../../../styles/variables.css';

export const dialog = style({
  position: 'fixed',
  inset: '0',
  margin: '0 auto',
  padding: 0,
  width: '100%',
  maxWidth: 720,
  height: `calc(100dvh - ${fallbackVar(globalVars.appKeyboardHeight, '0px')})`,
  maxHeight: '100dvh',
  border: 0,
  zIndex: 'var(--affine-z-index-modal, 1000)',
  boxShadow: '0 0 0 100vmax rgba(0,0,0,.35)',
  color: 'var(--affine-text-primary-color)',
  background: 'var(--affine-background-primary-color)',
  overflow: 'hidden',
  selectors: {
    '&[open]': { display: 'flex', flexDirection: 'column' },
  },
});

export const header = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flexShrink: 0,
  minHeight: 52,
  padding:
    'max(4px, var(--safe-area-inset-top, env(safe-area-inset-top, 0px))) 12px 4px',
  fontSize: 16,
  fontWeight: 600,
  borderBottom: '1px solid var(--affine-border-color, #ddd)',
});

export const close = style({
  minWidth: 44,
  minHeight: 44,
  border: 0,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  display: 'grid',
  placeItems: 'center',
});

export const body = style({
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
  paddingBottom:
    'var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))',
});

export const loading = style({ padding: 24 });
