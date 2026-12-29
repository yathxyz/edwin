# Start screen

Standalone Edwin opens `*Edwin*` with no file, directory, piped input or restored session. `RET` runs the command on the current line, `1`–`9` open the numbered entries, and `q` opens `*scratch*`. The screen shows the keys for your key scheme. Opening a file replaces the screen in the selected window.

`*scratch*` starts empty in `markdown-mode`. The **Getting started** entry in Keys
(`M-x edwin-getting-started`) shows the Vim quick reference and Scheme examples.
To start scratch in the old Scheme interaction mode, set this in `init.scm`:

```scheme
(set! initial-major-mode 'scheme-interaction-mode)
```

Set `initial-scratch-message` to a string to put it in scratch at startup, or to
`#f` to leave it empty. Startup settings do not replace scratch text or change
its mode once the buffer has been edited, even if the edit was undone.

Recent projects are inferred from recent visits, using repository roots where available. `SPC p p` lists all of them but the current one, the latest first. A configured `project-root` takes precedence for file finding and project search. Git status uses the Git repository around the working directory. On desktop, Edwin asks `brain-program` for today's agenda and next tasks in the background, with a one-second maximum. When it is missing, refuses or takes longer, the section shows only `second-brain agenda unavailable.`

Paste this into `init.scm` to move the project actions to the top, add a section of your own and omit second-brain:

```scheme
(set! edwin-start-screen-sections
      '(project
        ("My workspace"
         ("Open a directory" dired)
         ("Evaluate Scheme" eval-expression))
        files projects keys changes))
```

The built-in sections are `files`, `projects`, `project`, `brain`, `keys`, and `changes`. A custom section is `(TITLE (LABEL COMMAND) ...)`: labels and titles are strings; commands are the same interactive commands you can run with `M-x`. You can use commands defined earlier in your init. Put `(set! edwin-start-screen #f)` in your init to start in scratch instead.
