// Shadow roots inherit ZCode tokens; the isolated MCP page receives their standard MCP Apps aliases.
export const css = `
.za {
  --fg:var(--color-foreground,var(--color-text-primary,CanvasText)); --muted:var(--color-foreground-subtle,var(--color-text-secondary,GrayText));
  --bg:var(--color-background,var(--color-background-primary,Canvas)); --surface:var(--color-surface,var(--color-background-tertiary,ButtonFace));
  --line:var(--color-border,var(--color-border-primary,ButtonBorder)); --hover:var(--color-hover,var(--color-background-ghost,ButtonFace));
  --focus:var(--color-brand,var(--color-ring-primary,Highlight)); --primary:var(--color-primary,var(--color-background-inverse,CanvasText));
  --success:var(--color-success,light-dark(#1e8a3e,#46bf72)); --max-accent:var(--color-blue-500,#3b82f6);
  --thumb:var(--color-white,#fff); --subtlest:var(--color-foreground-subtlest,color-mix(in oklab,var(--fg) 35%,transparent));
  --sm:var(--text-ui-sm,var(--font-text-sm-size,calc(var(--ui-font-size,14px) - 2px)));
  --lg:var(--radius-lg,var(--border-radius-lg,8px)); --xl:var(--radius-xl,var(--border-radius-xl,12px));
  font:var(--text-ui-base,var(--font-text-md-size,var(--ui-font-size,14px)))/1.5 var(--font-sans,system-ui,sans-serif);
  color:var(--fg); background:var(--bg); accent-color:var(--primary); text-align:start; white-space:normal;
  overflow-wrap:anywhere; font-variant-numeric:tabular-nums; max-width:48rem; margin:auto; padding:16px; min-width:0;
}
.za.compact { padding:12px; background:var(--color-popover,var(--bg)) }
.za, .za * { box-sizing:border-box; min-width:0; scrollbar-width:thin; scrollbar-color:var(--line) transparent }
.za [hidden], .za p:empty { display:none !important }
.za :where(p,h1,h2,ol,fieldset,legend,input,button,select) { margin:0; padding:0; font:inherit; color:inherit }
.za :where(h1,h2,legend,summary) { font-weight:var(--font-weight-medium,500) }
.za :where(fieldset,ol) { border:0; list-style:none }
.za.stack, .za .stack { display:grid; grid-template-columns:minmax(0,1fr); gap:8px }
.za .row { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px }
.za .split { justify-content:space-between }
.za .grow { flex:1 1 10rem }
.za .pair { display:grid; gap:8px; grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr)) }
.za .section { border-top:1px solid var(--line); padding-top:12px; margin-top:4px }
.za .hint { color:var(--muted); font-size:var(--sm) }
.za .mono { font-family:var(--font-mono,ui-monospace,monospace) }
.za .tag { background:var(--color-tag,var(--surface)); padding:2px 8px; border-radius:var(--lg); font-size:var(--sm); transition:background-color 150ms ease-out,color 150ms ease-out }
.za .busy { color:var(--color-progress-surface-foreground,var(--fg)); background:var(--color-progress-surface,var(--surface)) }
.za .warning, .za .error { padding:8px; border-radius:var(--lg); border-inline-start:2px solid var(--color-warning,var(--color-border-warning,CanvasText)); color:var(--color-warning-surface-foreground,var(--fg)); background:var(--color-warning-surface,var(--surface)) }
.za .error { border-color:var(--color-destructive,var(--color-border-danger,CanvasText)); color:var(--color-destructive-surface-foreground,var(--fg)); background:var(--color-destructive-surface,var(--surface)) }
.za button, .za summary, .za :where(select,input[type=range],.check) { cursor:pointer }
.za button { background:transparent; min-height:28px; padding:2px 8px; border:1px solid var(--line); border-radius:var(--lg); transition:background-color 120ms ease-out,color 120ms ease-out,border-color 120ms ease-out }
.za button.ghost { border-color:transparent; color:var(--muted); font-size:var(--sm) }
.za button:enabled:hover, .za summary:hover, .za .segments label:hover { background:var(--hover); color:var(--fg) }
.za button.primary { background:var(--primary); color:var(--color-primary-foreground,var(--color-text-inverse,Canvas)); border-color:var(--primary) }
.za button.primary:enabled:hover { text-decoration:underline }
.za :disabled, .za :disabled + label { color:var(--color-foreground-subtlest,var(--color-text-disabled,GrayText)); cursor:not-allowed }
.za :focus-visible, .za .segments input:focus-visible + label { outline:2px solid var(--focus); outline-offset:2px }
.za .field { display:grid; gap:4px; grid-template-columns:minmax(0,1fr) }
.za :where(select,input:not([type=range],[type=checkbox],[type=radio])) { width:100%; padding:4px 8px; min-height:32px; border-radius:var(--lg); border:1px solid var(--color-input-border,var(--line)); background:var(--color-input,var(--bg)); transition:border-color 120ms ease-out,background-color 120ms ease-out }
.za :where(input,select):hover { border-color:var(--color-input-border-hover,var(--color-border-secondary,var(--muted))) }
.za :where(input,select):focus { border-color:var(--color-input-border-focused,var(--focus)); background-color:var(--color-input-focused,var(--bg)) }
@supports (appearance:base-select) {
  .za select, .za select::picker(select) { appearance:base-select }
  .za select { display:flex; align-items:center; justify-content:space-between; gap:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
  .za select::picker-icon { color:var(--muted); margin-inline-start:auto; flex:none; transition:rotate 150ms ease-out }
  .za select:open::picker-icon { rotate:180deg }
  .za select::picker(select) {
    box-sizing:border-box; min-width:anchor-size(width); max-width:min(360px,calc(100vw - 16px)); max-height:min(320px,50vh);
    overflow-x:hidden; overflow-y:auto; padding:4px; margin-block:4px;
    border:1px solid var(--color-popover-border,var(--line)); border-radius:var(--lg);
    background:var(--color-menu,var(--color-popover,var(--bg))); color:var(--fg);
    box-shadow:0 4px 6px -1px rgb(0 0 0 / 0.16),0 2px 4px -2px rgb(0 0 0 / 0.12);
    scrollbar-width:thin; scrollbar-color:var(--line) transparent;
    opacity:0; transform:translateY(-4px) scale(0.97);
    transition:opacity 100ms cubic-bezier(0.4,0,0.2,1),transform 100ms cubic-bezier(0.4,0,0.2,1),overlay 100ms allow-discrete,display 100ms allow-discrete;
  }
  .za select::picker(select):popover-open { opacity:1; transform:translateY(0) scale(1) }
  @starting-style { .za select::picker(select):popover-open { opacity:0; transform:translateY(-4px) scale(0.97) } }
  .za select optgroup { padding:4px 0 2px; font-size:var(--sm); font-weight:500; color:var(--muted) }
  .za select optgroup + optgroup { margin-top:4px; padding-top:6px; border-top:1px solid color-mix(in oklab,var(--line) 50%,transparent) }
  .za select option { display:flex; align-items:center; gap:6px; padding:5px 8px; border-radius:6px; font-size:var(--text-ui-base,var(--font-text-md-size,var(--ui-font-size,14px))); font-weight:400; color:var(--fg); background:transparent; cursor:pointer; transition:background-color 120ms ease-out,color 120ms ease-out }
  .za select option:disabled { color:var(--subtlest); cursor:default }
  .za select option:not(:disabled):hover, .za select option:not(:disabled):focus-visible { background:var(--color-menu-hover,var(--hover)); color:var(--fg); outline:none }
  .za select option:checked { background:var(--color-selected,var(--hover)); font-weight:500 }
  .za select option::checkmark { order:1; margin-inline-start:auto; color:var(--muted); font-size:0.85em }
}
.za input[type=number].short { width:7em }
.za input[type=range] { width:100%; min-height:28px }
.za .za-slider { position:relative; height:32px; width:100%; border-radius:999px }
.za .za-slider[data-disabled="true"] { opacity:0.5 }
.za .za-slider:has(input:focus-visible) { outline:2px solid var(--color-ring,var(--focus)); outline-offset:2px }
.za .za-slider-visual { pointer-events:none; position:absolute; inset:0 }
.za .za-slider-track { position:absolute; inset-inline:0; top:4px; height:24px; overflow:hidden; border-radius:999px; background:color-mix(in oklab,var(--fg) 10%,transparent) }
.za .za-slider-border { position:absolute; inset:0; border-radius:999px; border:1px solid color-mix(in oklab,var(--fg) 10%,transparent) }
.za .za-slider-fill { position:absolute; inset-block:0; left:0; overflow:hidden; border-radius:999px; background:var(--success); transition:width 120ms ease-out }
.za .za-slider-fill::before { content:""; position:absolute; inset:0; border-radius:inherit; opacity:0; transition:opacity 200ms ease-out; background:linear-gradient(270deg in oklch shorter hue,var(--max-accent) 0%,var(--success) 100%) }
.za .za-slider-fill[data-max="true"]::before { opacity:1 }
.za .za-slider-bubbles { position:absolute; inset:0 }
.za .za-slider-bubble { position:absolute; inset-inline:0; opacity:0; animation:za-bubble-flow linear infinite }
.za .za-slider-bubble > span { display:block; border-radius:999px; background:var(--thumb) }
@keyframes za-bubble-flow { 0%{transform:translateX(104%);opacity:0} 15%,80%{opacity:0.4} 100%{transform:translateX(-4%);opacity:0} }
.za .za-slider-stops { position:absolute; inset-inline:14px; inset-block:0; display:flex; align-items:center; justify-content:space-between }
.za .za-slider-stop { width:4px; height:4px; flex:none; border-radius:999px; background:var(--subtlest); scale:1; transition:scale 120ms ease-out,opacity 120ms ease-out,background-color 120ms ease-out }
.za .za-slider-stop[data-filled="true"] { background:var(--thumb); opacity:0.3 }
.za .za-slider-stop[data-hovered="true"] { scale:1.75; opacity:1 }
.za .za-slider-thumb { position:absolute; top:2px; width:28px; height:28px; border-radius:50%; background:var(--thumb); box-shadow:0 1px 3px rgb(0 0 0 / 0.25); transition:left 120ms ease-out }
.za .za-slider-range { position:absolute; inset:0; margin:0; height:32px; min-height:32px; width:100%; appearance:none; -webkit-appearance:none; background:transparent; outline:none }
.za .za-slider-range::-webkit-slider-runnable-track { height:32px; background:transparent }
.za .za-slider-range::-webkit-slider-thumb { -webkit-appearance:none; appearance:none; width:28px; height:28px; margin-top:2px; border:0; border-radius:50%; background:transparent }
.za .za-slider-range::-moz-range-track { height:32px; background:transparent }
.za .za-slider-range::-moz-range-thumb { width:28px; height:28px; border:0; border-radius:50%; background:transparent }
.za .za-slider-range::-moz-range-progress { background:transparent }
.za .check { display:inline-flex; align-items:center; gap:4px; min-height:28px }
.za .segments { display:flex; flex-wrap:wrap; gap:4px; padding:4px; background:var(--surface); border-radius:var(--xl) }
.za .segments input { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden }
.za .segments label { text-align:center; padding:4px; min-height:28px; border:1px solid transparent; border-radius:var(--lg); flex:1 0 auto; cursor:pointer; transition:background-color 120ms ease-out,color 120ms ease-out,border-color 120ms ease-out }
.za .segments :checked + label { font-weight:600; background:var(--color-selected,var(--bg)); border-color:var(--line); box-shadow:0 1px 2px rgb(0 0 0 / 0.08) }
.za summary { padding:4px 0; min-height:28px; border-radius:var(--lg); transition:background-color 120ms ease-out,color 120ms ease-out }
.za details[open] > summary { margin-bottom:8px }
.za .card { border:1px solid var(--color-card-border,var(--line)); border-radius:var(--xl); padding:8px 12px; background:var(--color-card,var(--bg)) }
.za .card .card { border-radius:var(--lg) }
.za li { border-top:1px solid var(--line); padding:4px 0 }
.za li summary .hint { display:block }
.za .advice { white-space:pre-wrap; user-select:text; padding-block:4px }
.za .preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden }
@media (forced-colors:active) { .za .segments :checked + label { border-color:Highlight; text-decoration:underline } }
@media (prefers-reduced-motion:reduce) {
  .za .za-slider-bubbles { display:none }
  .za .za-slider-bubble { animation:none }
  .za .za-slider-stop, .za .za-slider-thumb, .za .za-slider-fill, .za .za-slider-fill::before,
  .za button, .za summary, .za .segments label, .za .tag, .za :where(input,select),
  .za select::picker(select), .za select::picker-icon, .za select option { transition:none }
  .za select::picker(select) { transform:none }
}
@media (pointer:coarse) { .za :is(button,summary,select,.check,.segments label,input:not([type=range],[type=checkbox],[type=radio])) { min-height:48px } }
`
