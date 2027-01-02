# Scratch

Edwin opens `*scratch*` with no file, directory, piped input or restored session. It starts empty in `markdown-mode`.
`M-x edwin-getting-started` shows the Vim quick reference and Scheme examples.
To start scratch in the old Scheme interaction mode, set this in `init.scm`:

```scheme
(set! initial-major-mode 'scheme-interaction-mode)
```

Set `initial-scratch-message` to a string to put it in scratch at startup, or to
`#f` to leave it empty. Startup settings do not replace scratch text or change
its mode once the buffer has been edited, even if the edit was undone.
