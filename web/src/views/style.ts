/**
 * The one style sheet: the main app's dark colours, and its light ones when the device
 * asks for light. Made for a phone first.
 */
export const STYLE = `
:root {
  color-scheme: dark light;
  --background: hsl(215 27% 4%);
  --card: hsl(220 30% 8%);
  --raised: hsl(220 25% 11%);
  --border: hsl(220 20% 18%);
  --foreground: hsl(210 20% 92%);
  --muted: hsl(218 15% 65%);
  --primary: hsl(187 82% 53%);
  --on-primary: hsl(220 30% 6%);
  --bar: hsl(188 82% 40%);
  --good: hsl(160 60% 52%);
  --warn: hsl(38 92% 55%);
  --bad: hsl(0 85% 68%);
  --info: hsl(263 90% 76%);
}
@media (prefers-color-scheme: light) {
  :root {
    --background: hsl(240 5% 96%);
    --card: hsl(0 0% 100%);
    --raised: hsl(240 5% 95%);
    --border: hsl(240 6% 86%);
    --foreground: hsl(240 10% 4%);
    --muted: hsl(240 4% 38%);
    --primary: hsl(189 90% 25%);
    --on-primary: hsl(0 0% 100%);
    --bar: hsl(188 85% 32%);
    --good: hsl(150 80% 22%);
    --warn: hsl(30 90% 30%);
    --bad: hsl(0 72% 40%);
    --info: hsl(263 65% 45%);
  }
}
* { box-sizing: border-box; }
/* A linked part of a page stops below the tabs, which stay at the top. */
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; scroll-padding-top: 60px; }
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font: 15px/1.5 Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
  overflow-wrap: anywhere;
}
a { color: var(--primary); text-underline-offset: 2px; }
:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
main:focus { outline: none; }
h1 { font-size: 22px; margin: 16px 0 8px; }
h2 { font-size: 16px; margin: 0 0 8px; }
h3 { font-size: 15px; margin: 0 0 6px; }
p { margin: 8px 0; }
ul { padding-left: 20px; }
.skip { position: absolute; left: -9999px; }
.skip:focus { left: 8px; top: 8px; z-index: 2; background: var(--card); padding: 8px 12px; border-radius: 6px; }

header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 16px; }
.brand { font-weight: 700; margin: 0; }
header form { margin: 0; }
body > nav { border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 1; background: var(--background); }
body > nav ul { display: flex; list-style: none; margin: 0 auto; padding: 0 8px; max-width: 992px; }
body > nav li { flex: 1; }
body > nav a {
  display: block; text-align: center; padding: 11px 2px; font-size: 14px; text-decoration: none;
  color: var(--muted); border-bottom: 2px solid transparent; white-space: nowrap;
}
body > nav a[aria-current] { color: var(--foreground); border-bottom-color: var(--primary); font-weight: 600; }
main { max-width: 992px; margin: 0 auto; padding: 0 16px 48px; }

.freshness { list-style: none; padding: 0; margin: 0 0 16px; font-size: 13px; }
.freshness li { display: flex; gap: 8px; }
.freshness .live > span:first-child { color: var(--good); }
.freshness .stale > span:first-child { color: var(--warn); }
.note { color: var(--muted); font-size: 13px; }
.alert { border: 1px solid var(--warn); border-radius: 8px; padding: 8px 12px; font-size: 14px; }

section { margin: 16px 0; }
.count { color: var(--muted); font-weight: 400; }
.cards { list-style: none; padding: 0; margin: 8px 0; display: grid; gap: 8px; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px; min-width: 0; }
.card.highlight { border-color: var(--warn); }
.card > :first-child { margin-top: 0; }
.card > :last-child { margin-bottom: 0; }
.claim { font-size: 15px; margin: 6px 0; }
.untitled { color: var(--muted); font-weight: 400; }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 8px; }
.badge { font-size: 12px; font-weight: 600; border: 1px solid var(--border); border-radius: 5px; padding: 1px 8px; background: var(--raised); }
.badge.good { color: var(--good); border-color: currentColor; }
.badge.warn { color: var(--warn); border-color: currentColor; }
.badge.bad { color: var(--bad); border-color: currentColor; }
.badge.info { color: var(--info); border-color: currentColor; }
dl { margin: 0; }
dt { color: var(--muted); font-size: 12px; }
dd { margin: 0; }
.cards .card > dl:not(.figures) { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; font-size: 14px; }

.tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 12px 0; }
.tile { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px; min-width: 0; }
.tile dd { font-size: 22px; font-weight: 700; }
.tile.lead { grid-column: 1 / -1; }
.tile.lead dd:not(.detail) { font-size: 34px; }
.tile dd.detail { font-size: 12px; font-weight: 400; color: var(--muted); }
.figures { display: flex; flex-wrap: wrap; gap: 8px 28px; margin: 10px 0; }
.figures dd { font-size: 18px; font-weight: 600; }
.total { font-size: 28px; font-weight: 700; margin: 4px 0 8px; }
.counts { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 18px; font-size: 14px; }

.choices ul { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; padding: 0; margin: 10px 0; }
.choices a, .button, button {
  display: inline-block; font: inherit; font-size: 14px; border-radius: 6px; padding: 7px 14px;
  border: 1px solid var(--border); background: var(--card); color: var(--foreground); text-decoration: none; cursor: pointer;
}
button { background: var(--primary); border-color: var(--primary); color: var(--on-primary); font-weight: 600; }
button.quiet, .button.quiet { background: transparent; border-color: var(--border); color: var(--foreground); font-weight: 400; }
button.danger { background: transparent; border-color: var(--bad); color: var(--bad); }
.choices a[aria-current] { background: var(--primary); border-color: var(--primary); color: var(--on-primary); font-weight: 600; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
.confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.confirm p { flex-basis: 100%; margin: 4px 0; }
.confirm form { margin: 0; }

label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 4px; }
input:not([type=hidden]) {
  display: block; width: 100%; max-width: 420px; font: inherit; font-size: 16px; padding: 8px 10px; margin-bottom: 10px;
  border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground);
}
textarea {
  display: block; width: 100%; resize: none; padding: 8px 10px; margin-bottom: 10px; word-break: break-all;
  border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground);
}
.mono { font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 13px; }

.signin { max-width: 340px; padding-top: 15vh; }

.ranked { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
.ranked .line { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; font-size: 14px; }
.ranked .label { min-width: 0; }
.ranked .value { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ranked .detail { color: var(--muted); font-size: 12px; }
.ranked svg { display: block; margin-top: 4px; }
.parts { list-style: none; padding: 0; margin: 4px 0 0; font-size: 12px; color: var(--muted); }
.parts li { display: flex; justify-content: space-between; gap: 12px; font-variant-numeric: tabular-nums; }
.track { fill: var(--raised); }
.bar { fill: var(--bar); }
.grid { stroke: var(--border); stroke-width: 1; }
.hit { fill: transparent; }
.columns { margin: 8px 0; }
.columns .plot { display: flex; gap: 8px; }
.columns .plot svg { flex: 1; min-width: 0; display: block; }
.scale { display: flex; flex-direction: column; justify-content: space-between; text-align: right; font-size: 11px; line-height: 1; color: var(--muted); min-width: 34px; }
figcaption { display: flex; justify-content: space-between; margin: 6px 0 0 42px; font-size: 11px; color: var(--muted); }
.project { padding: 0; margin: 12px 0; }
.project > summary { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; padding: 12px 14px; font-size: 16px; font-weight: 700; color: var(--foreground); list-style: none; }
.project > summary::-webkit-details-marker { display: none; }
.project > summary::before { content: "\\25B8"; color: var(--muted); }
.project[open] > summary::before { content: "\\25BE"; }
.project > div { padding: 0 14px 14px; }
.tasks h3 { font-size: 12px; margin: 12px 0 4px; color: var(--muted); }
.tasks ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; font-size: 14px; }
.tasks p { margin: 2px 0; font-size: 14px; }
.issues { display: grid; gap: 0 16px; }
.small { color: var(--muted); font-size: 12px; font-weight: 400; }
.long summary { font-size: 14px; padding: 0; list-style: none; color: var(--foreground); }
.long summary::-webkit-details-marker, .long[open] .short, .long:not([open]) .full { display: none; }
.working { margin-top: 12px; }
.working > summary { font-size: 14px; color: var(--foreground); padding: 8px 0; }
/* No scripts here: a box that is ticked hides its notice, and the totals leave by themselves. */
.notice { position: relative; border: 1px solid var(--primary); border-radius: 8px; padding: 10px 44px 10px 12px; margin: 12px 0; font-size: 14px; }
.notice.warn { border-color: var(--warn); }
.notice p { margin: 0; }
.notice:has(input:checked) { display: none; }
.notice input:not([type=hidden]) { position: absolute; top: 0; right: 0; width: 44px; height: 40px; margin: 0; opacity: 0; cursor: pointer; }
.notice span[aria-hidden] { position: absolute; top: 9px; right: 16px; color: var(--muted); pointer-events: none; }
.notice input:focus-visible + span { outline: 2px solid var(--primary); outline-offset: 2px; }
.brief { animation: leave 0.4s 10s forwards; }
@keyframes leave { to { opacity: 0; visibility: hidden; height: 0; margin: 0; padding: 0; border-width: 0; } }
details summary { cursor: pointer; font-size: 13px; color: var(--muted); padding: 4px 0; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 4px 0; border-bottom: 1px solid var(--border); }
th { color: var(--muted); font-weight: 500; font-size: 12px; }
.number { text-align: right; font-variant-numeric: tabular-nums; }

@media (min-width: 720px) {
  header { max-width: 992px; margin: 0 auto; }
  body > nav li { flex: 0 0 auto; }
  body > nav a { padding: 11px 16px; }
  .cards { grid-template-columns: 1fr 1fr; }
  .tiles { grid-template-columns: repeat(4, 1fr); }
  .tile.lead { grid-column: auto; }
  .tile.lead dd:not(.detail) { font-size: 22px; }
  .issues { grid-template-columns: 1fr 1fr; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
  .pair section { margin: 0; }
}
`
