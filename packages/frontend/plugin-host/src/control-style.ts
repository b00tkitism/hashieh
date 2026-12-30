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
  border:1px solid var(--hashieh-ext-line); border-radius:var(--hashieh-ext-radius);
  background:transparent; color:var(--hashieh-ext-text); font:400 14px/20px var(--hashieh-ext-font);
  text-align:center; overflow-wrap:anywhere; cursor:pointer; touch-action:manipulation }
button.ext-button:enabled:hover { background:var(--hashieh-ext-hover) }
button.ext-accept { border-color:transparent; background:var(--hashieh-ext-accent);
  color:var(--hashieh-ext-on-accent); font-weight:500; min-inline-size:70px }
button.ext-accept.ext-danger { background:var(--hashieh-ext-danger); color:var(--hashieh-ext-on-accent) }
button.ext-button.ext-danger { color:var(--hashieh-ext-danger) }
button.ext-accept:enabled:hover { filter:brightness(.94) }
${button}:disabled { opacity:.55; cursor:default }
${button}:focus-visible { outline:2px solid var(--hashieh-ext-accent); outline-offset:2px }
${field} {
  box-sizing:border-box; inline-size:100%; max-inline-size:100%; min-inline-size:0; min-block-size:36px;
  margin:0; padding:7px 10px; border:1px solid var(--hashieh-ext-line); border-radius:var(--hashieh-ext-radius);
  background:var(--affine-v2-input-background,var(--hashieh-ext-surface)); color:var(--hashieh-ext-text);
  font:400 14px/20px var(--hashieh-ext-font); outline:none; text-align:start }
textarea.ext-field { display:block; resize:vertical; min-block-size:72px }
/* AFFiNE takes their own look from all inputs, and with it their pickers. */
select.ext-field, input:is([type=date],[type=time],[type=datetime-local],[type=month]).ext-field {
  -webkit-appearance:auto; appearance:auto }
${field}:focus { border-color:var(--hashieh-ext-accent); box-shadow:var(--affine-active-shadow,0 0 0 2px #1e96eb33) }
${field}[aria-invalid=true] { border-color:var(--hashieh-ext-danger) }
[data-theme=dark] ${field} { color-scheme:dark }
:is(.ext-button,.ext-accept,.ext-field,.ext-footer,.ext-toolbar,.ext-picker,.ext-layout,.ext-menu-trigger,.ext-form-field,
  .ext-check-row,.ext-tabs,.ext-tabs > [role=tabpanel],.ext-progress)[hidden],
:is(.ext-toolbar,.ext-menu) > [hidden] { display:none }
.ext-toolbar,.ext-menu,.ext-picker,.ext-layout {
  box-sizing:border-box; min-inline-size:0; max-inline-size:100%;
  color:var(--hashieh-ext-text); font:400 14px/20px var(--hashieh-ext-font); overflow-wrap:anywhere;
}
.ext-layout { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--ext-column)),1fr)) }
.ext-layout > * { min-inline-size:0 }
.ext-toolbar { display:flex; flex-wrap:wrap; gap:4px; align-items:center }
.ext-toolbar > [role=separator] { align-self:stretch; inline-size:1px; margin-inline:2px; background:var(--hashieh-ext-line) }
.ext-menu { position:fixed; inset:auto; margin:0; padding:4px; z-index:1000; text-align:start;
  background:var(--hashieh-ext-surface); border:1px solid var(--hashieh-ext-line); border-radius:10px;
  box-shadow:var(--affine-menu-shadow,0 8px 32px #0002);
  inline-size:max-content; max-inline-size:min(360px,calc(100vw - 16px)); max-block-size:min(50dvh,360px);
  overflow:auto; overscroll-behavior:contain }
.ext-menu > [role=separator] { block-size:1px; margin:4px 6px; background:var(--hashieh-ext-line) }
.ext-picker [role=listbox] { max-block-size:min(40dvh,320px); overflow:auto; overscroll-behavior:contain; margin-block-start:6px }
:is(.ext-toolbar,.ext-menu) > button,.ext-picker [role=option],button.ext-menu-trigger {
  box-sizing:border-box; display:flex; align-items:center; gap:8px; min-inline-size:0; max-inline-size:100%;
  min-block-size:34px; margin:0; border:0; color:inherit; font:inherit; background:none; padding:6px 10px;
  text-align:start; white-space:normal; overflow-wrap:anywhere; cursor:pointer; border-radius:6px }
.ext-menu > button,.ext-picker [role=option] { inline-size:100% }
.ext-picker .ext-separated { border-block-start:1px solid var(--hashieh-ext-line); border-start-start-radius:0; border-start-end-radius:0 }
:is(.ext-toolbar,.ext-menu) > button > .ext-text,.ext-picker [role=option] > .ext-text { min-inline-size:0 }
:is(.ext-toolbar,.ext-menu,.ext-picker) small { color:var(--hashieh-ext-muted); font-size:.88em }
:is(.ext-menu,.ext-picker) small { margin-inline-start:auto; text-align:end }
:is(.ext-toolbar,.ext-menu,.ext-picker) kbd { color:var(--hashieh-ext-muted); font:inherit; font-size:.88em; white-space:nowrap }
.ext-menu kbd,.ext-picker kbd { margin-inline-start:auto }
.ext-menu small + kbd,.ext-picker small + kbd { margin-inline-start:0 }
svg.ext-icon { flex:none; inline-size:16px; block-size:16px; fill:none; stroke:currentColor;
  stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round }
:is(.ext-toolbar > button,button.ext-menu-trigger).ext-icon-only { justify-content:center; min-inline-size:34px; padding:6px }
.ext-icon-only > :is(.ext-text,small,kbd) { position:absolute; inline-size:1px; block-size:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap }
.ext-menu-trigger:not(.ext-icon-only)::after,.ext-menu > [aria-haspopup]::after,.ext-toolbar > [aria-haspopup]::after {
  content:''; flex:none; display:inline-block; inline-size:6px; block-size:6px;
  border-inline-end:1.5px solid; border-block-end:1.5px solid; transform:translateY(-2px) rotate(45deg); margin-inline-start:4px }
.ext-menu-trigger:dir(rtl):not(.ext-icon-only)::after,.ext-toolbar > [aria-haspopup]:dir(rtl)::after { transform:translateY(-2px) rotate(-45deg) }
/* The arrow of a submenu points to where it opens. */
.ext-menu > [aria-haspopup]::after { margin-inline-start:auto; transform:rotate(-45deg) }
.ext-menu > [aria-haspopup]:dir(rtl)::after { transform:rotate(45deg) }
.ext-menu > [aria-haspopup] > :is(small,kbd) ~ ::after,.ext-menu > [aria-haspopup] > :is(small,kbd) { margin-inline-end:0 }
/* The mark is not part of the name: the item already says that it is checked. */
.ext-checkable > :is(button,[role=option])::before { content:''; flex:none; inline-size:14px; text-align:center }
.ext-checkable > :is(button,[role=option])[aria-checked=true]::before { content:'\\2713'; content:'\\2713' / '' }
.ext-toolbar > [aria-pressed=true] { background:var(--hashieh-ext-hover); box-shadow:inset 0 0 0 1px var(--hashieh-ext-accent) }
:is(.ext-toolbar,.ext-menu,.ext-picker) .ext-danger { color:var(--hashieh-ext-danger) }
:is(.ext-toolbar,.ext-menu) > button:disabled,.ext-picker [aria-disabled=true] { opacity:.55; cursor:default }
:is(.ext-toolbar,.ext-menu) > button:enabled:hover,button.ext-menu-trigger:enabled:hover,
.ext-menu > [aria-expanded=true],.ext-picker [role=option]:hover,.ext-picker [aria-selected=true] { background:var(--hashieh-ext-hover) }
:is(.ext-toolbar,.ext-menu) > button:focus-visible,button.ext-menu-trigger:focus-visible,.ext-picker [aria-selected=true] {
  outline:2px solid var(--hashieh-ext-accent); outline-offset:-2px }
.ext-picker [role=status] > :not(:empty) { display:block; padding:12px; text-align:center; color:var(--hashieh-ext-muted) }
@media (forced-colors:active) {
  .ext-toolbar > [aria-pressed=true] { background:Highlight; color:HighlightText; forced-color-adjust:none }
}
label.ext-check-row { display:flex; align-items:center; gap:8px; min-block-size:32px; margin:0;
  color:var(--hashieh-ext-text); font:400 14px/20px var(--hashieh-ext-font); cursor:pointer; text-align:start }
/* AFFiNE takes the box away from all inputs. */
input.ext-check { -webkit-appearance:checkbox; appearance:auto; flex:none; inline-size:16px; block-size:16px; margin:0;
  accent-color:var(--hashieh-ext-accent) }
input.ext-check[role=switch] { -webkit-appearance:none; appearance:none; inline-size:34px; block-size:20px;
  border-radius:10px; border:1px solid var(--hashieh-ext-line); background:var(--hashieh-ext-subtle); position:relative; cursor:pointer }
input.ext-check[role=switch]::before { content:''; position:absolute; inset-block:2px; inset-inline-start:2px; inline-size:14px;
  border-radius:50%; background:var(--hashieh-ext-muted); transition:inset-inline-start .12s }
input.ext-check[role=switch]:checked { border-color:transparent; background:var(--hashieh-ext-accent) }
input.ext-check[role=switch]:checked::before { inset-inline-start:16px; background:var(--hashieh-ext-on-accent) }
input.ext-check:focus-visible { outline:2px solid var(--hashieh-ext-accent); outline-offset:2px }
input.ext-check:disabled { opacity:.55; cursor:default }
/* A box that a plugin makes itself in a panel. Any class of its own wins. */
body input:where([type=checkbox],[type=radio]):where(.affine-ext-panel *) {
  -webkit-appearance:auto; appearance:auto; accent-color:var(--hashieh-ext-accent) }
[data-theme=dark] input.ext-check { color-scheme:dark }
.ext-tabs { display:block; min-inline-size:0; color:var(--hashieh-ext-text); font:400 14px/20px var(--hashieh-ext-font) }
.ext-tabs > [role=tablist] { display:flex; gap:4px; overflow-x:auto; border-block-end:1px solid var(--hashieh-ext-line) }
.ext-tabs > [role=tablist] > button { box-sizing:border-box; display:inline-flex; flex:none; align-items:center; gap:6px;
  min-block-size:34px; margin:0; padding:6px 10px; border:0; border-block-end:2px solid transparent; border-radius:0;
  background:none; color:var(--hashieh-ext-muted); font:inherit; cursor:pointer }
.ext-tabs > [role=tablist] > button:enabled:hover { background:var(--hashieh-ext-hover) }
.ext-tabs > [role=tablist] > button[aria-selected=true] { color:var(--hashieh-ext-text); border-block-end-color:var(--hashieh-ext-accent); font-weight:500 }
.ext-tabs > [role=tablist] > button:disabled { opacity:.55; cursor:default }
.ext-tabs > [role=tablist] > button:focus-visible, .ext-tabs > [role=tabpanel]:focus-visible { outline:2px solid var(--hashieh-ext-accent); outline-offset:-2px }
.ext-tabs > [role=tabpanel] { padding-block-start:12px }
progress.ext-progress { -webkit-appearance:auto; appearance:auto; display:block; inline-size:100%; block-size:8px;
  accent-color:var(--hashieh-ext-accent) }
.ext-form-field { display:block; min-inline-size:0; margin-block-end:12px;
  font:400 14px/20px var(--hashieh-ext-font); color:var(--hashieh-ext-text); text-align:start }
.ext-form-field > .ext-label { display:block; margin-block-end:4px; font-weight:500; overflow-wrap:anywhere }
.ext-required { margin-inline-start:2px; color:var(--hashieh-ext-danger) }
.ext-description, .ext-error { font-size:13px; line-height:18px; margin-block-start:4px; overflow-wrap:anywhere }
.ext-description { color:var(--hashieh-ext-muted) }
.ext-error { color:var(--hashieh-ext-danger) }
/* Kept in the tree: a live region that appears with its text is not read. */
.ext-error:empty { margin:0 }
.ext-footer { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; margin-block-start:20px }
@media (pointer:coarse), (max-width:600px) {
  ${button}, ${field} { min-block-size:44px }
  :is(.ext-toolbar,.ext-menu) > button,button.ext-menu-trigger,.ext-picker [role=option],label.ext-check-row,
  .ext-tabs > [role=tablist] > button { min-block-size:44px }
  .ext-toolbar > button.ext-icon-only,button.ext-menu-trigger.ext-icon-only { min-inline-size:44px }
  /* A smaller field makes iOS zoom the page. */
  ${field} { font-size:16px }
}/* ctx.ui.sortable. */
.ext-unseen {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
[data-ext-sort] {
  cursor: grab;
  -webkit-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;
}
[data-ext-sort] :is(input, textarea, [contenteditable='true']) {
  -webkit-user-select: text;
  user-select: text;
}
/* A finger that starts on a handle drags. On an item it can still scroll. */
[data-ext-sort='handle'] {
  touch-action: none;
}
[data-ext-sort='item'] {
  touch-action: manipulation;
}
[data-ext-sort]:focus-visible {
  outline: 2px solid var(--hashieh-ext-accent);
  outline-offset: 2px;
}
[data-ext-dragging] {
  opacity: 0.4;
}
:where(.ext-sort-preview) {
  border: 0;
  padding: 0;
  color: inherit;
  background: var(--hashieh-ext-surface);
}
.ext-sort-preview.ext-sort-preview {
  position: fixed !important;
  right: auto;
  bottom: auto;
  margin: 0 !important;
  box-sizing: border-box;
  overflow: hidden;
  pointer-events: none;
  opacity: 0.92;
  box-shadow: 0 8px 24px rgb(0 0 0 / 25%);
  z-index: 2147483647;
}
[data-ext-drop='before'][data-ext-axis='y'] {
  box-shadow: 0 -3px 0 0 var(--hashieh-ext-accent);
}
[data-ext-drop='after'][data-ext-axis='y'] {
  box-shadow: 0 3px 0 0 var(--hashieh-ext-accent);
}
[data-ext-drop='before'][data-ext-axis='x'],
[data-ext-drop='after'][data-ext-axis='x']:dir(rtl) {
  box-shadow: -3px 0 0 0 var(--hashieh-ext-accent);
}
[data-ext-drop='after'][data-ext-axis='x'],
[data-ext-drop='before'][data-ext-axis='x']:dir(rtl) {
  box-shadow: 3px 0 0 0 var(--hashieh-ext-accent);
}
[data-ext-drop='empty'] {
  outline: 2px dashed var(--hashieh-ext-accent);
  outline-offset: -2px;
}
@media (forced-colors: active) {
  [data-ext-drop] {
    outline: 2px dashed Highlight;
  }
}
/* ctx.ui.controls.virtualList. */
.ext-virtual {
  position: relative;
  overflow: auto;
  min-height: 0;
  max-height: 60vh;
  overscroll-behavior: contain;
}
.ext-virtual > [role='list'] {
  position: relative;
}
.ext-virtual-row {
  position: absolute;
  inset-inline: 0;
  display: flow-root;
}
`;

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
