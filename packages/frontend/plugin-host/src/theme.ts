/**
 * The theme variables that plugins can use in their own styles, each with the
 * AFFiNE variable that it follows and its value without one. The SDK names them
 * as `ThemeToken`. When AFFiNE renames a variable, test/seams.test.mjs fails
 * and only this table has to change.
 */
export const themeTokens = {
  '--affine-ext-surface': ['--affine-v2-dialog-background-primary', 'Canvas'],
  '--affine-ext-subtle': ['--affine-v2-layer-background-secondary', '#8881'],
  '--affine-ext-text': ['--affine-v2-text-primary', 'CanvasText'],
  '--affine-ext-muted': ['--affine-v2-text-secondary', '#767676'],
  '--affine-ext-line': ['--affine-v2-layer-insideBorder-border', '#8884'],
  '--affine-ext-hover': ['--affine-v2-layer-background-hoverOverlay', '#8882'],
  '--affine-ext-accent': ['--affine-v2-button-primary', '#1e96eb'],
  '--affine-ext-on-accent': ['--affine-v2-button-pureWhiteText', '#fff'],
  '--affine-ext-danger': ['--affine-v2-button-error', '#c64a4a'],
  '--affine-ext-radius': [undefined, '7px'],
  '--affine-ext-font': ['--affine-font-family', 'system-ui'],
} as const;
export type ThemeToken = keyof typeof themeTokens;

// AFFiNE sets data-theme on the page, and on parts that have their own theme.
// Without the second selector those would keep the colours of the page.
export const themeStyle = `:root,[data-theme]{${Object.entries(themeTokens)
  .map(
    ([name, [source, fallback]]) =>
      `${name}:${source ? `var(${source},${fallback})` : fallback}`
  )
  .join(';')}}`;

/**
 * Appended to the element rules of host panels and settings, so that they leave
 * the shared controls alone and these look the same everywhere.
 */
export const notControls =
  ':where(:not(.ext-button,.ext-accept,.ext-field,.ext-check,.ext-menu>*,.ext-toolbar>*,.ext-menu-trigger,[role=tab]))';
