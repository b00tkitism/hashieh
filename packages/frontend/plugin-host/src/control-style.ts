// The look of ctx.ui.controls, in one sheet for the whole page, so that a control
// is the same in panels, sidebars, settings and blocks. It is keyed on classes
// that only the host uses. Plugins style their own elements with the variables
// of theme.ts, and their rules win over these with one class and one element.
import { themeStyle } from './theme';

const button = 'button:is(.ext-button,.ext-accept)';
const field = ':is(input,textarea,select).ext-field';

export const controlStyle = `${themeStyle}
${button} {
  box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  max-inline-size:100%; min-block-size:32px; margin:0; padding:5px 12px;
  border:1px solid var(--affine-ext-line); border-radius:var(--affine-ext-radius);
  background:transparent; color:var(--affine-ext-text); font:400 14px/20px var(--affine-ext-font);
  text-align:center; overflow-wrap:anywhere; cursor:pointer; touch-action:manipulation }
button.ext-button:enabled:hover { background:var(--affine-ext-hover) }
button.ext-accept { border-color:transparent; background:var(--affine-ext-accent);
  color:var(--affine-ext-on-accent); font-weight:500; min-inline-size:70px }
button.ext-accept.ext-danger { background:var(--affine-ext-danger); color:var(--affine-ext-on-accent) }
button.ext-button.ext-danger { color:var(--affine-ext-danger) }
button.ext-accept:enabled:hover { filter:brightness(.94) }
${button}:disabled { opacity:.55; cursor:default }
${button}:focus-visible { outline:2px solid var(--affine-ext-accent); outline-offset:2px }
${field} {
  box-sizing:border-box; inline-size:100%; max-inline-size:100%; min-inline-size:0; min-block-size:36px;
  margin:0; padding:7px 10px; border:1px solid var(--affine-ext-line); border-radius:var(--affine-ext-radius);
  background:var(--affine-v2-input-background,var(--affine-ext-surface)); color:var(--affine-ext-text);
  font:400 14px/20px var(--affine-ext-font); outline:none; text-align:start }
textarea.ext-field { display:block; resize:vertical; min-block-size:72px }
/* AFFiNE takes their own look from all inputs, and with it their pickers. */
select.ext-field, input:is([type=date],[type=time],[type=datetime-local],[type=month]).ext-field {
  -webkit-appearance:auto; appearance:auto }
${field}:focus { border-color:var(--affine-ext-accent); box-shadow:var(--affine-active-shadow,0 0 0 2px #1e96eb33) }
${field}[aria-invalid=true] { border-color:var(--affine-ext-danger) }
[data-theme=dark] ${field} { color-scheme:dark }
:is(.ext-button,.ext-accept,.ext-field,.ext-footer)[hidden] { display:none }
.ext-form-field { display:block; min-inline-size:0; margin-block-end:12px;
  font:400 14px/20px var(--affine-ext-font); color:var(--affine-ext-text); text-align:start }
.ext-form-field > .ext-label { display:block; margin-block-end:4px; font-weight:500; overflow-wrap:anywhere }
.ext-required { margin-inline-start:2px; color:var(--affine-ext-danger) }
.ext-description, .ext-error { font-size:13px; line-height:18px; margin-block-start:4px; overflow-wrap:anywhere }
.ext-description { color:var(--affine-ext-muted) }
.ext-error { color:var(--affine-ext-danger) }
/* Kept in the tree: a live region that appears with its text is not read. */
.ext-error:empty { margin:0 }
.ext-footer { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; margin-block-start:20px }
@media (pointer:coarse), (max-width:600px) {
  ${button}, ${field} { min-block-size:44px }
  /* A smaller field makes iOS zoom the page. */
  ${field} { font-size:16px }
}`;

const installed = new WeakMap<Document, HTMLStyleElement>();
/**
 * Add the sheet to the page once. It goes first, so that the styles of plugins,
 * which come later, win where they are as specific.
 */
export function installControlStyle() {
  // The host also runs without a page, as in tests of plugins.
  const head = typeof document === 'undefined' ? undefined : document.head;
  if (!head) {
    return;
  }
  let style = installed.get(document);
  if (!style?.isConnected) {
    style = document.createElement('style');
    style.dataset.affineExt = 'controls';
    style.textContent = controlStyle;
    head.prepend(style);
    installed.set(document, style);
  }
}
