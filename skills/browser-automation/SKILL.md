---
name: browser-automation
description: Drive a real browser page by page — open a URL, snapshot the page to get refs, then click, fill, select, hover, press keys, screenshot or evaluate JavaScript against what the snapshot numbered. Use for filling in a form, walking a multi-step flow, checking what a page actually renders, or debugging why a click did nothing.
tags: browser click form fill navigate webpage screenshot automate
---

# Driving a page with the `browser` tool

The loop is: **snapshot, act on a ref, snapshot again.** Everything else is a
variation on it.

```
browser action=start
browser action=goto url=https://example.com/form
browser action=snapshot
browser action=fill  ref=e1 text="user@example.com"
browser action=fill  ref=e2 text="password123"
browser action=click ref=e3
browser action=snapshot
browser action=stop
```

## Why refs and not selectors

A snapshot numbers every control it can act on and returns a compact listing:

```
- e1 heading "Sign in"
- e2 textbox "Email address" [type=email]
- e3 textbox "Password" [type=password]
- e4 combobox "Plan"
- e5 checkbox "Accept terms" [unchecked]
- e6 button "Continue"
- e7 link "Forgot password?" -> /reset
```

Pass `ref=e6` to act on that node. Prefer this over `selector`, because the ref
is stamped on the element you were actually shown. A selector you write from a
description is a guess about markup you cannot see, and when it matches nothing
the error looks identical to "there is no such button".

A ref that no longer exists fails with *"the page changed since that snapshot;
take a new one"*. That is not a transient error — it means the DOM moved under
you. Take a fresh snapshot and use the new ref; never retry the old one.

`selector` still works when you need it: `[data-testid=submit]`, `#main button`,
or `x`/`y` coordinates for canvas and map content.

## Actions

| Goal | Call |
|---|---|
| Start / stop the browser | `action=start` / `action=stop` |
| Navigate | `action=goto url=…` (http/https only) |
| List controls with refs | `action=snapshot` (`limit` caps the list) |
| Find a control by its text | `action=find query="Sign in"` or `regex="/button \"(Save\|Cancel)\"/"` |
| Click / double-click | `action=click ref=e6` / `action=dblclick ref=e6` |
| Hover to open a menu | `action=hover ref=e4` |
| Type into a field | `action=type ref=e2 text=…` (keystroke events) |
| Set a field in one shot | `action=fill ref=e2 text=…` (`submit=true` presses Enter after) |
| Choose an option | `action=select ref=e4 value="Pro plan"` |
| Tick / untick | `action=check ref=e5` / `action=uncheck ref=e5` |
| Press keys or a combo | `action=press key=Enter`, `key=ctrl+a`, `key=shift+Tab` |
| Answer a JS dialog | `action=dialog accept=true` (or `accept=false` to dismiss) |
| Screenshot | `action=screenshot` (`fullPage=false` for the viewport only) |
| Read the text / HTML | `action=text` / `action=html` |
| Run JavaScript | `action=eval expression="document.title"` |
| History | `action=back` / `forward` / `reload` |
| Tabs | `action=tabs` / `newtab url=…` / `activate id=…` / `closetab id=…` |
| Raw pointer / wheel | `action=mouse type=down x=… y=…` / `action=wheel` |

`type` and `fill` are not interchangeable. `type` sends real keystrokes, so it
triggers key handlers and autocomplete — use it when the page reacts as you type.
`fill` sets the value directly and fires one `input`/`change`, which is faster
and safer for long text but skips anything that watches individual keys.

## A dialog stops everything

`alert`, `confirm` and `prompt` block the page's JavaScript until they are
answered, and every later action will fail or hang. When an action starts
failing for no visible reason after a click, call `action=dialog` before
anything else. The error when nothing is open says so plainly.

## Reading a page

- `snapshot` is for acting: it lists controls with refs, and costs tokens
  proportional to the controls on the page.
- `text` is for reading: prose without markup, much cheaper for "what does this
  page say".
- `html` is for structure you need to parse yourself.

Start with `text` when the question is "what does it say", and `snapshot` when
the question is "what can I click".

## Without a browser engine

On a machine with no Chrome/Chromium/Edge, `goto`, `open`, `text` and `html`
still work — they fall back to a plain HTTP fetch, and the result carries
`fetched: true`. That answers "what does this URL say" for most pages. It cannot
answer anything about the live DOM: there are no refs, no computed visibility,
and no clicks. `snapshot`, `find` and every interaction need the engine and say
so when it is missing.

## What this tool cannot do

Named here so a plan does not quietly depend on it:

- **iframes.** Evaluation and snapshots run in the main frame only. Content
  inside an `<iframe>` is invisible to `snapshot` and unreachable by ref or
  selector. If the content has its own URL, `goto` it directly.
- **Cookies, localStorage, sessionStorage.** Read or set them through
  `action=eval` (`localStorage.getItem('theme')`), not through a dedicated
  action.
- **Network interception and mocking.** The assessment runtime has a recording
  proxy with interception rules for that; this tool has none.
- **Tracing, video, PDF, storage-state files, browser choice.** Chromium only,
  no recording. Use `action=screenshot` for a visual record.
- **File upload.** A file input cannot be driven from page JavaScript; there is
  no action for it.

## Discipline

- **Snapshot after anything that changes the page.** Refs are renumbered from
  scratch on every snapshot, so an old ref is not "probably still right" — it
  may now name a different element. Never carry a ref across a navigation or a
  submit.
- **One action per call, and read the result.** A click that returns without
  error still may not have done anything: check with a snapshot or `text`
  instead of assuming the flow advanced.
- **Prefer `find` over a full snapshot** on a large page. It takes a snapshot
  internally and returns only the nodes that matched, so it costs less and
  gives you fresh refs.
- **Stop the browser when the task ends.** A headless browser is a process and a
  temporary profile; leaving it running holds both.
