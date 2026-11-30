# Inline widgets and pictures

Widgets appear after their calls in runnable Markdown fences and Scheme
buffers. The calls remain editable text. A widget replaces only its literal;
normal undo restores it, and saving writes no widget markup.

| Call notation | Scheme | Action |
| --- | --- | --- |
| `slider(-0.5, -1, 1, 0.25)` | `(slider -0.5 -1 1 0.25)` | Set the first argument; the optional positive step defaults to one hundredth of the range. |
| `toggle(true)` | `(toggle #t)` | Flip the boolean. |
| `pick("a", ["a", "b"])` | `(pick "a" '("a" "b"))` | Cycle through the choices. |
| `button("Run")` | `(button "Run")` | Run the Markdown block or evaluate the containing top-level Scheme form. |

Call notation is for non-Scheme languages with a registered Babel executor;
Edwin does not add a language executor to run it. In Scheme the built-ins return
their first argument. Quoted Scheme pick lists, vectors and `(list …)` work.

`F6` / `S-F6` focus the next / previous visible widget. Arrow keys adjust a
focused slider or chooser; `RET` or `SPC` activates the control. `Esc` leaves
widget focus; other editing keys still go to the editor. In the browser or
native window, click or tap a control, or drag a slider and release to commit
one edit. The terminal paints controls with characters.

Add `live` to the opening fence, e.g. `` ```scheme live ``. Consecutive
widget edits rerun the block once after 250 ms of inactivity, through the same
approval path as `C-c C-c`. Typing in the buffer, opening a file and undo do not
trigger live runs.

## Return a picture from Scheme

```scheme
(let ((d (drawing 240 100)))
  (drawing-color! d "#3455ad")
  (drawing-rect! d 0 0 240 100)
  (drawing-color! d "white")
  (drawing-circle! d 30 50 15)
  (drawing-text! d 55 55 "Hello Edwin")
  d)
```

Return the drawing as the block's last value. Edwin puts a portable picture
in the Markdown result fence; graphical hosts display it and the terminal
shows its size. Coordinates start at the upper left.

- `(drawing width height)` creates a surface; `(drawing? value)` tests for one.
- `(drawing-color! d color)` sets the colour (hex `#RGB`, `#RRGGBB`, or a basic name).
- `(drawing-line! d x1 y1 x2 y2 [width])` strokes a line.
- `(drawing-rect! d x y width height)` fills a rectangle; `(drawing-circle! d x y radius)` fills a circle.
- `(drawing-text! d x y text [size])` writes monospace text at the left baseline.
- `(drawing-on-frame! d proc [fps])` calls `proc` with a blank surface and
  elapsed seconds when the result is visible in the frame that ran it. Caps
  at 30 FPS; other frames and reopened files show the saved still picture.

Modules can register new calls with `(define-inline-widget name parse draw
edit)`; see [the registry contract](modules.md#inline-widgets).
