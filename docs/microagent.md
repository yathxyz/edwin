# Microagent

`M-x microagent` (`SPC g a`) opens `*Microagent*`, an empty Markdown page for a
conversation. Type anywhere in it and send with `C-c RET` or `C-c i`. Each turn is put
between comments and the tools the model used are written down, so a saved page is the
whole conversation.

Its mode, `microagent-mode`, is Markdown with `ai-chat-mark-turns` and
`ai-chat-include-tool-results` set. Everything else is as in [any buffer](ai-chat.md):
the settings, presets, hooks and comments.
