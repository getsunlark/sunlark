# Asserting what has no locator

Reached from step 4 of [`SKILL.md`](SKILL.md), when the behaviour you are proving is not a DOM node with a queryable state.

The trap is uniform: with nothing to assert on, it is tempting to assert on the _trigger_ instead ("the row got the selected class") and call it proof. That tests the input, not the outcome, and passes when the feature is entirely broken.

## Canvas

Pixels are the only surface. Sample them with `page.evaluate` and reduce to something assertable — usually a bounding box or a count.

```ts
await page.evaluate(() => {
  const canvas = document.querySelector<HTMLCanvasElement>('canvas.overlay')!;
  const { data, width } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  let minX = Infinity,
    minY = Infinity,
    maxX = -1,
    maxY = -1,
    hits = 0;
  for (let i = 0; i < data.length; i += 4) {
    // Match the fill the feature paints. Read the exact rgba out of the
    // drawing code — eyeballing a colour off a screenshot picks up
    // antialiasing and blend, and the filter then matches nothing.
    if (data[i] > 200 && data[i + 1] > 180 && data[i + 2] < 120 && data[i + 3] > 40) {
      const p = i / 4,
        x = p % width,
        y = (p / width) | 0;
      hits++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return hits ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY, hits } : null;
});
```

**Assert the change: sample before, act, sample after, and compare.** A box that merely exists proves less than a box that moved to where you clicked. Where the action is reversible, undo it and assert the render comes back _identical_ — a round-trip is the strongest form of this.

**The cheapest paint check is `canvas.toDataURL().length`** — a real frame runs to tens of kilobytes, a blank one stays under about one. Note a WebGL canvas cannot be read with a 2D `getImageData` at all; it needs `toDataURL()` and `preserveDrawingBuffer: true`.

**A null result also tells you the surface has not painted**, which is the wait step 6 asks for. Treat it as necessary, not sufficient: a component that measures its container before rendering paints _twice_ on load, so a sized canvas can still be the pre-final pass. Gate on something that distinguishes the states — a changed dimension, or ink where there was none — rather than on any paint at all.

**Exclude the CSS-upscale explanation.** If the same bitmap is stretched by a transform, every ink measurement you can take moves exactly as if it re-rendered. Compare the canvas's backing store (`canvas.width`) against its CSS width: equal means a genuine re-raster, divergent means you are measuring a scaled copy. Pixel counts scaling by the _square_ of a linear factor is corroborating evidence.

**Let a DOM label supply the expected number.** When the feature also reports itself in text — a zoom percentage, a result count — read it and derive what the pixels must do, then assert the pixels against _that_. The text alone is the cheat; the text as the assertion's input is what ties the two together.

Note the box comes back in **canvas coordinates**. Add the canvas's `getBoundingClientRect().left/top` for viewport space, and do not reuse it as an `ffmpeg` crop rectangle when the surface itself resizes between samples — there is then no single box framing both states.

## Scroll position, focus, and other browser state

Assert the property, not a proxy for it:

```ts
await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(400);
await expect(page.locator(':focus')).toHaveAttribute('name', 'email');
```

`expect.poll` is the tool for anything that settles asynchronously without firing a DOM mutation you can wait on.

## Animation and transient state

Something that appears and then decays cannot be caught by a single assertion after the fact.

- Assert the **entry** state immediately after the trigger, then the **resting** state after the duration. Two assertions bracket the transition and prove it happened.
- Have the component expose the phase — a `data-` attribute is enough — and assert on that rather than on a computed style mid-transition.
- Where a class or attribute is the only signal, `toHaveAttribute` beats sampling `getComputedStyle`, which returns interpolated values that are true only for one frame.

## Uploads, downloads, clipboard

These leave the page and need Playwright's own hooks: `page.waitForEvent('download')`, `setInputFiles`, and clipboard permissions granted through the context. Assert the artefact, not the click that started it.
