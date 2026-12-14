// Shadow roots inherit ZCode tokens; the isolated MCP page receives their standard MCP Apps aliases.
export const css = `
.za {
  --fg:var(--color-foreground,var(--color-text-primary,CanvasText)); --muted:var(--color-foreground-subtle,var(--color-text-secondary,GrayText));
  --bg:var(--color-background,var(--color-background-primary,Canvas)); --surface:var(--color-surface,var(--color-background-tertiary,ButtonFace));
  --line:var(--color-border,var(--color-border-primary,ButtonBorder)); --hover:var(--color-hover,var(--color-background-ghost,ButtonFace));
  --focus:var(--color-brand,var(--color-ring-primary,Highlight)); --primary:var(--color-primary,var(--color-background-inverse,CanvasText));
  --sm:var(--text-ui-sm,var(--font-text-sm-size,calc(var(--ui-font-size,14px) - 2px)));
  --lg:var(--radius-lg,var(--border-radius-lg,8px)); --xl:var(--radius-xl,var(--border-radius-xl,12px));
  font:var(--text-ui-base,var(--font-text-md-size,var(--ui-font-size,14px)))/1.5 var(--font-sans,system-ui,sans-serif);
  color:var(--fg); background:var(--bg); accent-color:var(--primary); text-align:start; white-space:normal;
  overflow-wrap:anywhere; font-variant-numeric:tabular-nums; max-width:48rem; margin:auto; padding:16px; min-width:0;
}
.za.compact { padding:12px; background:var(--color-popover,var(--bg)) }
.za, .za * { box-sizing:border-box; min-width:0 }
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
.za .tag { background:var(--color-tag,var(--surface)); padding:2px 8px; border-radius:var(--lg); font-size:var(--sm) }
.za .busy { color:var(--color-progress-surface-foreground,var(--fg)); background:var(--color-progress-surface,var(--surface)) }
.za .warning, .za .error { padding:8px; border-radius:var(--lg); border-inline-start:2px solid var(--color-warning,var(--color-border-warning,CanvasText)); color:var(--color-warning-surface-foreground,var(--fg)); background:var(--color-warning-surface,var(--surface)) }
.za .error { border-color:var(--color-destructive,var(--color-border-danger,CanvasText)); color:var(--color-destructive-surface-foreground,var(--fg)); background:var(--color-destructive-surface,var(--surface)) }
.za button, .za summary, .za :where(select,input[type=range],.check) { cursor:pointer }
.za button { background:transparent; min-height:28px; padding:2px 8px; border:1px solid var(--line); border-radius:var(--lg) }
.za button.ghost { border-color:transparent; color:var(--muted); font-size:var(--sm) }
.za button:enabled:hover, .za summary:hover, .za .segments label:hover { background:var(--hover); color:var(--fg) }
.za button.primary { background:var(--primary); color:var(--color-primary-foreground,var(--color-text-inverse,Canvas)); border-color:var(--primary) }
.za button.primary:enabled:hover { text-decoration:underline }
.za :disabled, .za :disabled + label { color:var(--color-foreground-subtlest,var(--color-text-disabled,GrayText)); cursor:not-allowed }
.za :focus-visible, .za .segments input:focus-visible + label { outline:2px solid var(--focus); outline-offset:2px }
.za .field { display:grid; gap:4px; grid-template-columns:minmax(0,1fr) }
.za :where(select,input:not([type=range],[type=checkbox],[type=radio])) { width:100%; padding:4px 8px; min-height:32px; border-radius:var(--lg); border:1px solid var(--color-input-border,var(--line)); background:var(--color-input,var(--bg)) }
.za :where(input,select):hover { border-color:var(--color-input-border-hover,var(--color-border-secondary,var(--muted))) }
.za :where(input,select):focus { border-color:var(--color-input-border-focused,var(--focus)); background-color:var(--color-input-focused,var(--bg)) }
.za input[type=number].short { width:7em }
.za input[type=range] { width:100%; min-height:28px }
.za .check { display:inline-flex; align-items:center; gap:4px; min-height:28px }
.za .segments { display:flex; flex-wrap:wrap; gap:4px; padding:4px; background:var(--surface); border-radius:var(--xl) }
.za .segments input { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden }
.za .segments label { text-align:center; padding:4px; min-height:28px; border:1px solid transparent; border-radius:var(--lg); flex:1 0 auto; cursor:pointer }
.za .segments :checked + label { font-weight:600; background:var(--color-selected,var(--bg)); border-color:var(--line) }
.za summary { padding:4px 0; min-height:28px; border-radius:var(--lg) }
.za details[open] > summary { margin-bottom:8px }
.za .card { border:1px solid var(--color-card-border,var(--line)); border-radius:var(--xl); padding:8px 12px; background:var(--color-card,var(--bg)) }
.za .card .card { border-radius:var(--lg) }
.za li { border-top:1px solid var(--line); padding:4px 0 }
.za li summary .hint { display:block }
.za .advice { white-space:pre-wrap; user-select:text; padding-block:4px }
.za .preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden }
@media (forced-colors:active) { .za .segments :checked + label { border-color:Highlight; text-decoration:underline } }
@media (pointer:coarse) { .za :is(button,summary,select,.check,.segments label,input:not([type=checkbox],[type=radio])) { min-height:48px } }
`
