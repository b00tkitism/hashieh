export const sidebarTreeStyle = `
.ext-sidebar-tree {
  --tree-button: 28px;
  --tree-hover: var(--affine-v2-layer-background-hoverOverlay, #8882);
  --tree-muted: var(--affine-v2-text-secondary, currentColor);
  --tree-accent: var(--affine-v2-button-primary, #1e96eb);
  grid-column: 1 / -1;
  min-inline-size: 0;
  margin: 8px 0;
  padding-inline: 8px;
  font: 400 14px/1.35 var(--affine-font-family,system-ui);
  color: var(--affine-v2-text-primary, CanvasText);
  text-align: start;
  overflow-wrap: anywhere;
  -webkit-app-region: no-drag;
}
.ext-sidebar-tree :is(ul,li) { list-style:none; margin:0; padding:0; min-inline-size:0 }
.ext-sidebar-tree li ul {
  margin-inline-start: 5px;
  padding-inline-start: 5px;
  border-inline-start: 1px solid var(--affine-v2-layer-insideBorder-border,#8884);
}
.ext-sidebar-tree h4 {
  display:flex;
  flex-wrap:wrap;
  align-items:baseline;
  justify-content:space-between;
  column-gap:6px;
  color:var(--tree-muted);
  font-size:12px;
  font-weight:600;
  margin:3px 4px;
}
.ext-sidebar-tree h4 small { font-size:11px; font-weight:400; opacity:.82 }
.ext-sidebar-tree .ext-tree-row {
  display:flex; align-items:center; gap:1px;
  min-inline-size:0;
  border-radius:6px;
}
.ext-sidebar-tree .ext-tree-row:hover,
.ext-sidebar-tree .ext-tree-actions { background:var(--tree-hover) }
.ext-sidebar-tree .ext-tree-row[data-over=true],
.ext-sidebar-tree [data-dragged-over=true] > .ext-tree-row {
  background:color-mix(in srgb,var(--tree-accent) 15%,transparent);
  outline:2px solid var(--tree-accent);
  outline-offset:-2px;
}
.ext-sidebar-tree button {
  margin:0; padding:3px;
  min-inline-size:var(--tree-button);
  min-block-size:var(--tree-button);
  display:flex; align-items:center; gap:4px;
  justify-content:center;
  text-align:start;
  font:inherit;
  color:inherit; background:none; border:0; border-radius:6px;
  cursor:pointer;
  -webkit-tap-highlight-color:transparent;
}
.ext-sidebar-tree button:disabled { cursor:default }
.ext-sidebar-tree button:is(:hover:enabled,:active,[aria-pressed=true]) { background:var(--tree-hover) }
.ext-sidebar-tree button:focus-visible { outline:2px solid var(--tree-accent); outline-offset:-2px }
.ext-sidebar-tree [data-tree-pick][draggable=true] { cursor:grab }
.ext-sidebar-tree svg { flex:none; width:17px; height:17px; pointer-events:none; color:var(--tree-muted) }
.ext-sidebar-tree:dir(rtl) .ext-tree-arrow svg { transform:scaleX(-1) }
.ext-sidebar-tree .ext-tree-main {
  flex:1; min-inline-size:0; display:flex; justify-content:start;
  flex-wrap:wrap; padding-inline:5px;
}
.ext-sidebar-tree .ext-tree-name { flex:1; min-inline-size:min(100%,4em); overflow-wrap:anywhere; font-weight:500; }
.ext-sidebar-tree .ext-tree-count {
  color:var(--tree-muted); font-size:12px;
  font-variant-numeric:tabular-nums;
}
.ext-sidebar-tree .ext-tree-badge {
  padding:1px 5px;
  border-radius:4px;
  background:color-mix(in srgb,var(--tree-accent) 14%,transparent);
  font-size:12px;
  max-inline-size:100%;
}
.ext-sidebar-tree .ext-tree-actions { padding:3px; border-radius:6px; margin-block:3px }
.ext-sidebar-tree .ext-tree-actions button { inline-size:100%; justify-content:start; padding-inline:8px }
.ext-sidebar-tree .ext-tree-status {
  display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between;
  font-size:12px; color:var(--tree-muted);
}
.ext-sidebar-tree .ext-tree-status button { color:var(--tree-accent) }
.ext-sidebar-tree [data-tree-drop] { color:var(--tree-accent); background:var(--tree-hover) }
.ext-sidebar-tree [data-tree-drop] svg { color:inherit }
.affine-ext-sheet .ext-sidebar-tree { padding-inline:0; --tree-button:44px }
@media (pointer:coarse) {
  .ext-sidebar-tree { --tree-button:44px }
}
`;
