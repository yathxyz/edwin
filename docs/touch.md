# Edwin on touch screens

The full `nix build .#edwin-web` console shows a touch command bar on devices that report touch input. Tap the editor to put point and open the device keyboard. The console follows the visible viewport above the keyboard and respects screen cutouts. Pinch zoom uses the browser's normal pan and zoom without rewrapping the editor mid-gesture.

**Sync offline** refers to the optional `/edit` connection, not the editor. A static copy can edit local buffers, undo, and run local commands without a daemon. `M-x find-file` and **Save** on an unnamed buffer still fail with “This shared directory is offline.” An explicit `:w filename` reports success but writes only to page memory; reloading loses that save.

- **Ctrl** and **Meta** apply to the next typed key or ordinary bar key. Tap either again to disarm it. **Esc**, **M-x**, and **C-g** clear the modifiers and send their own keys.
- **SPC** starts the Evil leader sequence in Normal state. Tap a which-key row to send that key; swipe the list to see more entries.
- **M-x** opens the command picker. Tap the minibuffer text to move its caret, and tap a candidate to accept it. Completion-at-point candidates work the same way.
- Drag the editor to scroll. Hold for half a second to start a selection, then drag to extend it. **Esc** leaves Evil Visual state.

Chromium evidence at 360×740: [editor and bar](samples/touch-editor.png), [M-x picker](samples/touch-mx.png), [extended selection](samples/touch-selection.png). Headless Chromium does not show an OS keyboard; the test also reduces the emulated viewport to check the compact layout.

Run `nix build .#checks.x86_64-linux.edwin-web-touch`. To recapture samples with local Chromium and Node 24, run:

```sh
EDWIN_WEB="$(nix build .#edwin-web --no-link --print-out-paths)" \
  EDWIN_TOUCH_SAMPLES="$PWD/docs/samples" node --test test/console-touch.test.mts
```

Set `CHROMIUM` if the executable is not on `PATH` as `chromium`.
