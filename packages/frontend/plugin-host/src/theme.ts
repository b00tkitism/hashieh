/**
 * The theme variables that plugins can use in their own styles, each with the
 * AFFiNE variable that it follows and its value without one. The SDK names them
 * as `ThemeToken`. When AFFiNE renames a variable, test/seams.test.mjs fails
 * and only this table has to change.
 */
export const themeTokens = {
  '--hashieh-ext-surface': ['--affine-v2-dialog-background-primary', 'Canvas'],
  '--hashieh-ext-subtle': ['--affine-v2-layer-background-secondary', '#8881'],
  '--hashieh-ext-text': ['--affine-v2-text-primary', 'CanvasText'],
  '--hashieh-ext-muted': ['--affine-v2-text-secondary', '#767676'],
  '--hashieh-ext-line': ['--affine-v2-layer-insideBorder-border', '#8884'],
  '--hashieh-ext-hover': ['--affine-v2-layer-background-hoverOverlay', '#8882'],
  '--hashieh-ext-accent': ['--affine-v2-button-primary', '#1e96eb'],
  '--hashieh-ext-on-accent': ['--affine-v2-button-pureWhiteText', '#fff'],
  '--hashieh-ext-danger': ['--affine-v2-button-error', '#c64a4a'],
  '--hashieh-ext-radius': [undefined, '7px'],
  '--hashieh-ext-font': ['--affine-font-family', 'system-ui'],
} as const;
export type ThemeToken = keyof typeof themeTokens;

// Plugins that were built under the kit's first name use these. Never remove them.
const firstName = (name: string) => name.replace('--hashieh-', '--affine-');

// AFFiNE sets data-theme on the page, and on parts that have their own theme.
// Without the second selector those would keep the colours of the page.
export const themeStyle = `:root,[data-theme]{${Object.entries(themeTokens)
  .flatMap(([name, [source, fallback]]) =>
    [name, firstName(name)].map(
      variable =>
        `${variable}:${source ? `var(${source},${fallback})` : fallback}`
    )
  )
  .join(';')}}`;

/**
 * Appended to the element rules of host panels and settings, so that they leave
 * the shared controls alone and these look the same everywhere.
 */
export const notControls =
  ':where(:not(.ext-button,.ext-accept,.ext-field,.ext-check,.ext-menu>*,.ext-toolbar>*,.ext-menu-trigger,[role=tab]))';
