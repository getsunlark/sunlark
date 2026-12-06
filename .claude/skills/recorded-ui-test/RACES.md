# Races that recording amplifies

Reached from [`SKILL.md`](SKILL.md) when an action appears to happen but nothing changes. `slowMo` changes the timing that was masking these, so they surface in runs that were green before.

The shared shape: **none of them report failure.** The action appears to succeed, the widget just sits there, and the run carries on green. So key any retry off the observable outcome, never off the action having been performed.

- **A modal's keyboard handler is usually bound to its input, not the page.** `page.keyboard.press` silently does nothing when focus is elsewhere; `locator.press` focuses first.
- **`locator.fill` is not idempotent against React.** Re-filling the same string dispatches no change event, because the value tracker has already latched it — so retrying a fill that missed hydration never recovers. `fill('')` then `pressSequentially`.
- **A debounced list re-renders under you.** A click lands on a detached row; a keypress reads state that has not committed.
- **A detail pane read straight after clicking a list row returns the previous row's data.** Wait for the row to report selected, and assert that what opened matches what you meant to open.

Not here: a `beat` missing from the finished video. That is not a race — the screencast emits frames only on visual change, so a motionless hold records nothing. See step 6 of [`SKILL.md`](SKILL.md).

- **A hover opened it, not your click.** Pointer movement — `glideTo`, `hover`, even a click's own approach — activates hover menus. The click gets the credit; removing it changes nothing. See step 4 of [`SKILL.md`](SKILL.md).
