// Scoped to host dialogs, including those mounted outside the React tree.
// Inherit the active AFFiNE theme without importing the app before boot.
import { notControls } from './theme';

export const panelStyle = `
dialog.affine-ext-panel {
  --ext-surface: var(--affine-v2-dialog-background-primary, Canvas);
  --ext-line: var(--affine-v2-layer-insideBorder-border, #8884);
  --ext-hover: var(--affine-v2-layer-background-hoverOverlay, #8882);
  --ext-muted: var(--affine-v2-text-secondary, #777);
  --ext-accent: var(--affine-v2-button-primary, #1e96eb);
  position: fixed;
  inset: 0;
  margin: auto;
  box-sizing: border-box;
  width: min(var(--panel-width, 480px), calc(100vw - 32px));
  max-width: 100vw;
  max-height: min(85dvh, 800px);
  padding: 0;
  border: 1px solid var(--ext-line);
  border-radius: var(--affine-popover-radius, 12px);
  background: var(--ext-surface);
  color: var(--affine-v2-text-primary, CanvasText);
  box-shadow: var(--affine-menu-shadow, 0 8px 32px #0002);
  font: 400 14px/1.5 var(--affine-font-family, system-ui);
  overflow: hidden;
  overscroll-behavior: contain;
  text-align: start;
}
.affine-ext-panel[open] {
  display: flex;
  flex-direction: column;
  pointer-events: auto;
}
.affine-ext-panel .ext-danger { color:var(--affine-v2-input-border-error,#c64a4a) }
.affine-ext-panel:dir(rtl) .ext-heading { padding-inline:22px 18px }
.affine-ext-panel::backdrop {
  background: rgb(15 22 32 / 22%);
}
dialog.affine-ext-panel.ext-anchored {
  margin: 0;
  inset: var(--panel-top) auto var(--panel-bottom) var(--panel-left);
  max-height: min(65dvh, var(--panel-space));
  box-shadow:
    0 2px 6px #0001,
    0 8px 26px #0002;
}
dialog.affine-ext-panel.ext-anchored::backdrop {
  background: transparent;
}
/* Not modal: above the page, but below menus in the browser's top layer. */
dialog.affine-ext-panel.ext-popover {
  z-index: 2147483000;
  width: min(var(--panel-width, 320px), calc(100vw - 24px));
}
dialog.affine-ext-panel.ext-popover:not(.ext-anchored) {
  margin: 0;
  inset: auto;
  inset-block-end: calc(24px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  inset-inline-end: 12px;
  max-height: 60dvh;
}
dialog.affine-ext-panel.ext-away {
  visibility: hidden;
}
dialog.affine-ext-panel.ext-fullscreen {
  width: 100vw;
  height: 100dvh;
  max-height: none;
  margin: 0;
  padding: var(--safe-area-inset-top, env(safe-area-inset-top, 0px)) env(safe-area-inset-right, 0px)
    var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)) env(safe-area-inset-left, 0px);
  border: 0;
  border-radius: 0;
  -webkit-app-region: no-drag;
}
.ext-fullscreen > .ext-content {
  flex: 1;
}
.affine-ext-panel .ext-message {
  margin: 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.affine-ext-panel.ext-review .ext-content {
  display:flex;
  flex-direction:column;
  overflow:hidden;
}
.ext-review .ext-decision {
  overflow:auto;
  min-height:0;
  overscroll-behavior:contain;
}
.ext-review .ext-decision dl { margin:16px 0 0 }
.ext-review .ext-decision dl > div {
  display:grid;
  grid-template-columns:min(27%, 7.5rem) minmax(0, 1fr);
  column-gap:12px;
  padding-block:9px;
  border-top:1px solid var(--ext-line);
}
.ext-review .ext-decision dt { font-weight:500; opacity:.83 }
.ext-review .ext-decision dd { margin:0; font-weight:550; user-select:text; white-space:pre-wrap; overflow-wrap:anywhere }
.ext-review .ext-decision-excerpt { white-space:pre-wrap; overflow-wrap:anywhere }
.ext-review .ext-decision-mention {
  font-weight:650;
  border-radius:4px;
  padding-inline:3px;
  background:color-mix(in srgb,var(--ext-accent) 15%,transparent);
}
.ext-review .ext-decision-id {
  display:block;
  text-align:match-parent;
  font:400 12px/1.5 ui-monospace, monospace;
  opacity:.86;
  margin-top:2px;
}
.ext-review:dir(rtl) .ext-decision bdi { text-align:right }
.ext-review .ext-decision:focus-visible { outline:2px solid var(--ext-accent); outline-offset:-2px }
.ext-review .ext-footer { flex:none; margin-top:14px; flex-wrap:wrap }
.ext-review .ext-footer .ext-accept.ext-danger { color:#fff; background:#b4232a }
@media (max-width:440px) {
  .ext-review .ext-decision dl > div { column-gap:8px }
  .ext-review .ext-decision dd:has(.ext-decision-id) { display:contents }
  .ext-review .ext-decision-id { grid-column:1 / -1; user-select:text }
}
.affine-ext-panel .ext-draft {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-block-end: 12px;
  color: var(--ext-muted);
  font-size: 13px;
}
.affine-ext-panel .ext-draft > span {
  flex: 1 1 180px;
}
.affine-ext-panel .ext-draft > q {
  flex: 1 0 100%;
  max-height: 6em;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ext-anchored .ext-heading {
  padding: 12px 12px 10px 16px;
}
.ext-anchored .ext-heading h3 {
  font-size: 14px;
}
.ext-anchored .ext-content {
  padding: 0 16px 16px;
}
.affine-ext-panel button:disabled {
  opacity: 0.55;
  cursor: default;
}
@media (prefers-reduced-motion: no-preference) {
  .affine-ext-panel[open] {
    animation: ext-open 0.14s ease-out;
  }
  @keyframes ext-open {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
  }
}
.affine-ext-panel .ext-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 18px 14px 22px;
}
.affine-ext-panel .ext-heading h3 {
  margin: 0;
  font: inherit;
  font-size: 16px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.affine-ext-panel .ext-content {
  padding: 0 22px 22px;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  min-height: 0;
}
.affine-ext-panel :is(button, input, textarea)${notControls} {
  font: inherit;
  color: inherit;
  box-sizing: border-box;
}
.affine-ext-panel button${notControls} {
  cursor: pointer;
  border-radius: 6px;
  border: 0;
  background: none;
  min-height: 30px;
  padding: 4px 10px;
  transition: background-color 0.12s;
}
.affine-ext-panel button${notControls}:hover {
  background: var(--ext-hover);
}
.affine-ext-panel button${notControls}:focus-visible,
.affine-ext-panel summary:focus-visible {
  outline: 2px solid var(--ext-accent);
  outline-offset: -2px;
}
.affine-ext-panel .ext-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  min-height: 28px;
  padding: 0;
  font-size: 0;
  color: var(--affine-v2-icon-primary, #777);
}
/* A drawing keeps its colour in forced colours. A coloured box does not. */
.affine-ext-panel .ext-close svg {
  width: 18px;
  height: 18px;
}
.affine-ext-panel .ext-options {
  overflow: auto;
  max-height: 48dvh;
  margin: 0 -6px;
  padding: 0 2px;
  overscroll-behavior: contain;
}
.affine-ext-panel .ext-field + .ext-options {
  margin-top: 12px;
}
.affine-ext-panel .ext-options button:not([hidden]) {
  width: 100%;
  display: flex;
  align-items: baseline;
  gap: 12px;
  text-align: start;
  justify-content: space-between;
  padding: 8px;
  overflow-wrap: anywhere;
}
.affine-ext-panel .ext-options small {
  color: var(--ext-muted);
  font: 12px/1.5 var(--affine-font-code-family, monospace);
  max-width: 38%;
  flex: none;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.affine-ext-panel .ext-empty {
  padding: 24px;
  color: var(--ext-muted);
  text-align: center;
}
.affine-ext-panel iframe {
  max-width: 100%;
}
dialog.affine-ext-sheet {
  margin: auto 0 0;
  width: 100%;
  max-height: 82dvh;
  border: none;
  border-radius: 18px 18px 0 0;
}
button.ext-launcher {
  position: fixed;
  z-index: 5;
  bottom: calc(124px + env(safe-area-inset-bottom));
  inset-inline-end: 12px;
  width: 44px;
  height: 44px;
  border-radius: 14px;
  cursor: pointer;
  display: grid;
  place-items: center;
  color: var(--affine-v2-icon-primary, CanvasText);
  background: var(--affine-v2-dialog-background-primary, Canvas);
  border: 1px solid var(--affine-v2-layer-insideBorder-border, #8883);
  box-shadow:
    0 2px 6px #0001,
    0 4px 16px #0001;
  touch-action: manipulation;
}
button.ext-launcher[hidden] {
  display: none;
}
.affine-ext-sheet .ext-view {
  height: 70dvh;
  min-height: 0;
  padding-bottom: env(safe-area-inset-bottom);
}
.affine-ext-sheet .ext-back {
  flex: none;
  padding: 4px;
  margin-inline-start: -10px;
}
.affine-ext-sheet .ext-back:dir(rtl) svg {
  transform: scaleX(-1);
}
.affine-ext-sheet .ext-back + h3 {
  flex: 1;
}
.affine-ext-sheet section > h4 {
  margin: 10px 4px 6px;
  font: inherit;
  font-weight: 600;
}
.affine-ext-sheet .ext-actions,
.affine-ext-sheet .ext-views,
.affine-ext-sheet .ext-mobile-nav {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.affine-ext-sheet .ext-views {
  padding: 8px 0;
}
.affine-ext-sheet .ext-actions {
  padding: 2px 0 14px;
  border-bottom: 1px solid var(--ext-line);
  margin-bottom: 8px;
}
.affine-ext-sheet :is(.ext-actions, .ext-views) button {
  display: flex;
  text-align: start;
  align-items: center;
  gap: 8px;
  padding: 9px;
  font-size: 13px;
  background: var(--affine-v2-layer-background-secondary, #8881);
  border-radius: 9px;
  line-height: 1.35;
}
.affine-ext-sheet :is(.ext-actions, .ext-views) button:active {
  background: var(--ext-hover);
}
.affine-ext-sheet :is(.ext-actions, .ext-views) svg {
  flex: none;
  color: var(--affine-v2-icon-primary, #777);
}
.affine-ext-sheet .ext-actions > button:first-child svg {
  color: var(--ext-accent);
}
.affine-ext-sheet .ext-actions > :is(hr, [role='group']) {
  grid-column: 1/-1;
  margin: 0;
}
.affine-ext-sheet .ext-actions > hr {
  border: 0;
}
.affine-ext-sheet .ext-actions > [role='group'] {
  display: grid;
  grid-template-columns: inherit;
  gap: inherit;
}
.affine-ext-sheet .ext-actions .ext-caption {
  grid-column: 1/-1;
  margin: 4px;
  font-size: 12px;
  color: var(--ext-muted);
}
.affine-ext-sheet .ext-actions span {
  flex: 1;
}
.affine-ext-sheet .ext-excerpt {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin: 0 4px 12px;
  border-inline-start: 2px solid var(--ext-accent);
  padding-inline-start: 10px;
  color: var(--ext-muted);
}
.affine-ext-sheet .ext-mobile-nav > div > div {
  min-width: 0;
}
.affine-ext-sheet .ext-mobile-nav > div:only-child > div {
  grid-column: 1/-1;
}
.affine-ext-sheet .ext-mobile-nav button {
  gap: 8px;
}
.affine-ext-sheet details .ext-field {
  margin: 4px 0 8px;
}
.affine-ext-sheet .ext-heading {
  padding: 12px 14px 10px 20px;
  border-bottom: 1px solid var(--ext-line);
}
.affine-ext-sheet .ext-content {
  padding: 12px 14px calc(14px + env(safe-area-inset-bottom));
}
.affine-ext-sheet details {
  padding: 8px 0;
  border-top: 1px solid var(--ext-line);
  margin-top: 10px;
}
.affine-ext-sheet summary {
  padding: 10px 6px;
  cursor: pointer;
  font-weight: 500;
}
.affine-ext-sheet details button {
  display: block;
  width: 100%;
  text-align: start;
  padding: 11px 6px;
}
@media (pointer: coarse), (max-width: 600px) {
  .affine-ext-panel .ext-heading {
    padding: 12px 12px 12px 18px;
  }
  .affine-ext-panel .ext-content {
    padding-inline: 16px;
  }
  .affine-ext-panel button${notControls} {
    min-height: 44px;
  }
  .affine-ext-panel .ext-close {
    width: 44px;
    min-height: 44px;
  }
}
`;
