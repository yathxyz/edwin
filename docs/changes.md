# Edwin release highlights

## 0.41.0

- The start screen is gone: Edwin without a file opens an empty `*scratch*`. `edwin-start-screen` and
  `edwin-start-screen-sections` no longer exist; take them out of `init.scm`. `SPC p p` lists the recent projects,
  `SPC SPC` also finds recent files, and `M-x second-brain-status` shows what second-brain has.

## 0.40.1

- Workbench can set an anchor on a page again, by its button or by a pen stroke. 0.40.0 refused it.

## 0.40.0

**Ask a model in any buffer**

- `C-c i` sends what you selected, or the text up to the cursor, and the answer is written behind it while it comes. It works in
  `*scratch*`, in a file and in a buffer without one, without a project. The cursor stays where it is, one undo takes the answer back,
  and what you type below goes on with the conversation. `SPC g k` stops it, and so does an undo while it is written.
- `C-c a` or `SPC g l` opens a menu with a key for each line: model, instructions, preset, what is sent along, tools. A key changes its
  line and the menu stays; `s` sends.
- `SPC g r` rewrites the selection. `C-c a`, then `y`, shows the change before it is made.
- `M-x microagent` (`SPC g a`) opens an empty Markdown page for a conversation. Edwin writes no headings in it. Turns and tool calls
  stand between comments, so the file is the whole conversation, and the page shows of a comment only a dimmed word. In such a file the
  same command makes it a page again. A line at the top says the model, what it does now, the preset, what is sent along and the tokens
  that the last request sent and received.
- All of it is set in Scheme: a variable for each setting, presets, instructions by name, tools, hooks, commands of your own on
  `ai-chat-request`, comments of your own, and one list with all that the menu and the line at the top say.
  [The guide](ai-chat.md) has a piece of `init.scm` for each.
- `M-x ai-login` signs in to any provider that Pi knows, ChatGPT first. Edwin shares the accounts of the `pi` command and renews their
  tokens, and a key in the environment works without an account. `ai-make-backend` adds a server of your own. Tools work with every
  provider. A provider has one name in the list, in the menu, in messages and in Scheme: `"ChatGPT"`, no longer `"pi-openai-codex"`.
- When a request fails, the bottom line says why.
- In Markdown, Return begins a new line while Edwin proposes a word. It takes the proposal only when you moved to it; `TAB` always does.

**Keys that moved**

- The keys for agents begin with `C-c A` now: `C-c A l`, `C-c A f`, `C-c A p` and `C-c A !`.
- `SPC g j`, `SPC g l` and `SPC g a` belong to the new commands. `SPC g L` is free.

**Any buffer**

- With a daemon, `M-:` and `C-x C-e` evaluate a form about the buffer you are in, such as `(setq-local ai-chat-model "small")`, in your
  window, where that buffer is. Before, it changed a buffer of the daemon.
- `header-line-format` puts a line above the text of a window.
- A file you open runs its major mode with its hooks, whatever the mode. A mode made from the one its name asks for stays when you save.
- With a daemon too, a new buffer you save under a name stays the buffer you work in, with its mode, its settings and its marks.
  Before, another buffer took its place.

**Gone**

- gptel and all its commands. `ai-chat` does what it did.
- Pi in Markdown notes: `pi`, `pi-send`, `pi-steer`, `pi-abort`, `pi-model`, `pi-forget`, `markdown-chat-send` and `markdown-chat-abort`.
- The old sessions of `ai-chat`: `ai-chat-open`, `ai-chat-send`, `ai-chat-export`, `ai-chat-export-to-agent`, `ai-chat-import-pi`,
  `ai-chat-close-session`, `ai-chat-use-local`, `ai-chat-use-external` and `ai-review-disclosure`.
- Agents that ran in Edwin itself, `ai-agent`, and `model-usage`. `M-x agent-sessions` stays.

## 0.39.1

**The name is second-brain**

- Commands that began with `brain-` begin with `second-brain-` now: `M-x second-brain-node-find`, `M-x second-brain-status` and all
  others, and the modes and their keymaps too (`second-brain-agenda-mode`, `second-brain-agenda-mode-map`). **The old names are gone:** a
  key of your own that names one, or advice or a hook on one, needs the new name.
- Messages, prompts, names of windows, the start screen and the help say second-brain. The AI's memory tools are called
  `second-brain-search` and `second-brain-add`.
- Keys stay as they are, and so do settings: `brain-program`, `brain-timeout`, `brain-note-tags`, `brain-task-tags`, `brain` in
  `edit.json` and in `edwin-start-screen-sections`, `services.edwind.brain` and `BRAIN_AGENT`. `(ai-brain-tools)` keeps its name too.

## 0.39.0

**Brain**

- Edwin and edwind talk to `second-brain`; the old `brain` service no longer works with them. On a desktop install the program
  `second-brain`; the address and key are its own settings. `brain-program` is `"second-brain"` now.
- Everything in Brain is a document with tags, and every document can be found, opened and changed, whatever its tags: its title, tags
  and other fields stand above the text. Before, only the text of some notes could be changed here.
- A save sends only what you changed. What somebody else changed meanwhile stays, and Edwin says what it was. If you both changed the
  same thing, nothing is saved and both are shown; saving again puts yours over it. If no answer comes, saving again is safe.
- `SPC n r f` finds a document while you type, first by its title, then by the words in its text.
- A link is `[words](id:ID)`. Links of the form `brain:` still open.
- A new note is a document in Brain, no longer a file under `note-directory`. A template in `note-capture-templates` is
  `(KEY DESCRIPTION TEXT TAGS)` now, without a file name.
- The agenda follows changes from elsewhere on every kind of frame. A task that is done or cancelled gets the time it was.
- **Gone:** tasks that repeat; `brain-login` and `brain-logout`, since a key file takes their place.
- edwind has one key instead of five tokens. In NixOS set `services.edwind.brain.url`, `.keyFile` and `.noteTags`; in
  `edit.json`, `brain` is `{url, credential, noteTags}`. The old options and fields are refused, so take them out before you update.
- Edwin no longer sends the titles, tags and links of your note files to Brain. The files stay as they are.
  `projector.json` in edwind's state directory can be deleted.
- Flashcards can no longer be read or reviewed through edwind: `brain-decks`, `brain-cards`, `brain-reviews` and
  `brain-reviews-add` are gone.
- In standalone Edwin the AI's memory tools take their address and key from `brain` in `edit.json`, no longer from `BRAIN_URL` and
  `BRAIN_TOKEN_FILE`. Before you approve a request, it also shows which key is used and what that key can see.

## 0.38.0

**Starting an agent**

- `a` in the list of agents opens a line at the bottom: type what the agent should do, and RET starts it. The line says which agent,
  how much it asks and in which folder; `M-a`, `M-r` and `M-i` change these, `M-e` goes on in a window. Above it stands whether the
  agent works in a copy of the project, and how many changed files that copy leaves out. It needs Workbench 0.2.47.
- When the hub gives no list for a moment, the agents stay as they were known.

**A session of an agent**

- A light runs over the row the agent is at, slowly while it works and quickly when something just happened. In a long thought the open
  prompt ends with `At work`, so it is told from an agent that is gone. A helper stands on a branch, and its sign breathes while it
  works. `M` stops the motion, as in the list.
- `/` finds every word of a session, also deep in a long output, and reads only the prompts with something in them. It needs
  Workbench 0.2.47.
- What a harness tells the model before your first prompt stands in the list only where everything is shown.

**Scheme**

- What you define at a stop of the debugger is seen at the next stops too, and a definition in the environment of one call no longer
  reaches into others.
- A loop that calls itself with two values no longer runs up to a fifth slower in most starts of Edwin.

**Ex commands**

- `:r` at the end of a buffer without a last line break keeps an empty line that it read last, `:0,1r` puts the text below line 1, and
  the new lines get the line ending of the line they stand at.
- `:!echo \&` prints the `&`. It was taken for a command to run in the background.

## 0.37.0

**The list of agents**

- Each agent is one calm line: how it stands, in words, what it wants or does, and for how long. The top line counts those that need
  you, those finished for you to read, and those at work. The groups are folders, or states with `s`.
- SPC shows more of the agent at point below the list, with the whole question it asks, and `P` writes to it. Looking is not reading:
  nothing is marked as seen.
- `/` keeps only the agents with every word you type; `s:`, `a:`, `n:` and `o:` look only at the state, harness, name or host.
- Helpers are folded under their agent, which shows how many there are. One that needs you is always shown.
- Above the list is the sea, with a boat for each agent. Under one that works the water goes slowly up and down, also in a long
  thought; it is rough where something just happened, and flat when nobody works. `S` hides it.
- Only the sign of an agent that works moves. From 140 columns on its line shows the last half minute, too. `M` stops all motion.

**A session of an agent**

- RET on an agent opens its session in a new view: your prompts, each with what came of it, and beside them the whole entry point is on.
  `p` changes between one pane and two, `t` shows the time line there and `c` the context, `/` keeps only what matches. The mode line
  names the keys, `?` lists them all. How you leave it is how the next session opens; `session-panes` and `session-beside` in `init.scm`
  fix it. The tree is `M-x session-show-1`.
- Claude Code, omp and Codex look the same there: a call is named by what it did and to which file, whatever the tool is called, and a
  thought is read with what it led to.
- In a long session only the prompts are read at first. The rest comes when you open it, search for it or want to see it.

**The tree of an agent**

- What went wrong is shown whole, broken into lines, or the line says which key shows the rest. Only the lines that say what went wrong
  are red. Titles, calls and output use the width of the window; what was said keeps to 100 columns.
- S-TAB goes from only the prompts to their steps, down to the calls, and back to how it was at first.
- Leaving a search with ESC or `C-g` closes what the search had opened.
- While you write the first prompt of a fork, a line shows where the new session starts, and the window is named after that place.
- `+` in Agent Context brings the counts up to date. `q` puts the buffer it leaves last.
- An omp turn you interrupted is shown as stopped.

**The prompt window**

- It shows the last answer and your earlier prompts for Codex, too, also when Codex keeps the session in its background server. The one
  session open in this folder is taken and named; where several could have asked, you choose (`M-i`).

**Editing**

- A search prompt takes a bracket or a quote as typed. It added the other half.
- `o` and `O` with a count open each line below what was typed before, and `I`, `A` and `c` on a block type the same on every line, also
  when Edwin adds the other half of a bracket.

**Scheme**

- A command that waits, for a prompt or an answer, could take the wrong value for a name that `let*` binds twice.
- A macro defined in a `let*` binding means the names as they were there, and a name defined at a stop of the debugger keeps its value.
- `motion-put!` lets a procedure paint a stretch of text that moves. The text itself does not change.
- `kept-value` and `kept-value!` keep a small value for the next start.

## 0.36.0

**Vim keys and Ex commands**

- `:r !cmd` puts the output of a command below the line, also when the command ends with an error, which the message says.
  `:3r` and `:0r` choose the line, for a file too; the number was ignored.
- `%` is no longer the file in `:w !cmd`: type its name. A shell, or a program that it starts, could take the name for more than a name.
  In `:!`, `:make`, `:r !` and `:w !` a `%` or `#` that looks like the file is refused, with a message; `\%` and `\#` are the characters.
  `date +%F` and `100%` stay as typed.
- A file name that begins with `!` is a file for `:w %…`, `:wq` and `:x`, never a command. Completion offers it as `./!name`.
- An Ex command of Edwin that takes no lines says so when it is given some, as in `:3e file` or `:'<,'>q`. It ignored them.
- `:g/…/norm` goes on with the next line when a key fails, as `:%norm` does, and says at the end on how many lines keys failed. One such
  line cancelled everything. Keys that end within a command, as in `:g/a/norm x3d`, cancelled everything too, without a word; now only that
  command is dropped. `C-g`, a refused edit or a broken command still cancels all of it.
- `:g/…/norm` takes `m`, `R`, `gi`, `o` and `O` with a count, and `I` and `A` on a Visual block. It keeps a blank at the end of the keys, and
  `v$d` and a block with `$` reach the end of the line.
- `:g/…/norm` and `:%norm` no longer skip a line whose text an earlier line's keys changed, as `gUj` does. `:g` starts each line in its
  first column.
- The `:` line takes a bracket or a quote as typed. It added the other half, so `:norm f(d` ran `f(d)` and deleted a sentence.
- `;` and `,` among the keys of `:norm` repeat the `f` or `t` of an operator before them, as in `dfx;`.
- `da)`, `ci{` and their like on a bracket that is never closed do nothing. They took the next pair after it, also from a later line.
- An insertion with a count is repeated whole also when a key in it found nothing, as `C-r` with an empty register does. `.` over such an
  insertion no longer stays in Insert state.
- `w`, `b` and `e` stop between an emoji and punctuation.
- A macro that fails while it inserts text ends in Normal state, as in Evil; the keys typed after it became text. A key without a command
  ends a macro, too.

## 0.35.0

**Files over SSH and on edwind**

- A new file over SSH may be in a directory that does not exist: it opens, and the save asks before it makes the directory.
  Until then there is no recovery copy, and the message says so.
- A save over SSH asks when the file or its directory was replaced, or the directory's permissions changed. It refused, and only
  visiting the file again helped. It still refuses when a link on the way leads elsewhere.
- edwind asks to make the missing directory of a new file, then opens the file. It answered with an error.
- `revert-buffer`, and the automatic revert of an unchanged buffer, read a file whose directory was replaced, as `git` does.

**Undo**

- When the oldest changes of a buffer are dropped at the limit, a message says so once, and `u` at the last kept one says it again.
- When edwind cannot write its record of a comment's place, the buffer is read-only until a save succeeds, as for an edit.

**Vim keys and Ex commands**

- `/word/e`, `/word/s+1`, `/word/b-1`, `/word/+2` and the same with `?`: search offsets, also for `n`, `N`, operators and Visual.
- `]p` and `[p` put lines with the indentation of the current line.
- `:sort /pattern/` sorts by what follows the match, with `r` by the match. The pattern was ignored without a message.
- New: `:mark a`, `:ka` and `:left`.
- `%` and `#` in the file name of an Ex command are this file and the last one, with `:p :h :t :r :e`. Write `\%` and `\#` for the characters.
- `C-v` in Insert state and after `:` and `/` inserts the next key as a character, `ESC` and `C-o` too, so `:%norm A;` can go on after an `ESC`.
  A browser keeps `C-v` for pasting; `C-q` does the same. In Normal state `C-q` selects a block, as `C-v` does.
- `C-g` stops a macro that never ends, such as one that runs itself, also in `:norm` and `:g/…/norm`. It blocked the page or window, with the text in it.
- `C-o @a` and `C-o .` in Insert state run the whole macro or change, then go on inserting; the keys after the first were typed into the text.
  `C-o` works among the keys of `:norm` too.
- `@@` after `@b` with an empty register `b` runs `b` once it is recorded.
- Lines deleted into a named register (`"add`) are in register `1` too, so `"1p` finds them.
- `~` and `g~` turn `ß` into `ẞ`, not into `SS`. `gU` still gives `SS`.
- In Japanese, Chinese and Korean text `w`, `e`, `b` and `iw` stop where the script changes, as in Vim. `diw` no longer cuts words with rare characters.
- `r` in a Visual block over a tab or a wide letter fills its whole width, so the columns beside the block stay in place.
- `:2wq` and `:2x` are refused; they saved the whole file and closed it. `:wq FILE` writes to FILE; the name was ignored.
- `:w >>file` is refused with a hint; it made a file named `>>file`.
- `:r file` leaves no blank line behind the text, and inserts nothing when the file cannot be read.
- `:g` no longer stops with "Search timed out" on a long text.

**Markdown**

- `RET` and `M-RET` in a quote go on in the quote. `RET` on an empty quoted line leaves it.
- `RET` inside a checkbox puts an empty item above; it broke the box in two.
- With Evil off, `RET`, `TAB` and `S-TAB` have their Markdown commands too.
- A line with thousands of links or brackets no longer holds up the display.
- The names of agents and chats are not cut in the middle of an emoji.

## 0.34.1

- `:g/…/norm` with a count, such as `2x`, deletes as much on each line. It deleted more on each further line, without a message;
  `u` brought it back. The register of `"ax` went on to the next command in the same way.
  A count or a register at the end of the keys, as in `x3`, went on to the next line.
- `.` among the keys of `:g/…/norm`, and after it, repeats the last change made there. It repeated the change before the `:g`.

## 0.34.0

**Undo**

- A shared buffer takes a change of any size, and undoes and redoes it as one step. More than 4 MiB made as one was refused.
- `u` after a macro (`@q`) takes back the whole macro, and `C-r` brings it back, as in Vim. Each of its commands was a step.
- What a timer or a program's output writes in a shared buffer is a step of its own there. It joined the step of the last command.
- A command that undoes and then writes, one that clears the history on the way, and one that waits while a timer writes: what
  comes after is a step, and the steps before it stay.
- `C-r` in a shared buffer puts the cursor on the first character that changed, as in one of your own.
- `C-r` in a shared buffer passes over a step that changed nothing, as `u` does.

**Shared buffers**

- A change hook that writes in a shared buffer no longer makes the page open it again.
- An edit of one half of an emoji is one of the whole. In a shared buffer it was refused each time it was sent, and nothing after it arrived.

**Files**

- When edwind cannot write its record of a file, the buffer is read-only at once and says why. It refused the next letter instead.
- A save refused because another program changed its temporary copy says so. It said "directory not empty".

**Speed**

- Completion no longer reads a whole long word after every key, nor looks for words between the keys of a macro.

## 0.33.0

**Undo**

- One command is one undo step however many edits it makes. A command with more than 4096 edits (`:%norm`, `J` or `:s` on
  thousands of lines, a very long stay in Insert state) could not be undone, and the steps before it were lost, without a message.
- A step may hold 64 million characters, and a buffer keeps older steps up to 32 million. A larger step is told in the message line.
- A shared buffer undoes and redoes such a command in a moment too. A change too large to send, more than 4 MiB made as one, is refused before
  it changes anything; its text went to an offline copy.
- `:s` replaces up to 262,144 matches at once, four times as many as before. `J` on 100,000 lines takes a second or two instead of a minute.
- What a command, a timer, a program's output or an AI tool's code changes in a text other than the current one is an undo step there.
  The steps that text had were lost. A command that waits for an answer while a timer changes its text keeps the steps too.
- `u` inside a `:norm` that has already changed the text is refused with a message; it emptied the undo history.
- edwind no longer takes back a part of a command of which it does not have the beginning any more.
- `u` after `:norm Ax` takes back that `:norm` alone. A whole `:norm` is one step in a shared buffer too.

**Vim keys**

- New: `it` and `at` take the text between two tags, or the element with its tags; `(` and `)` go by sentences, and `is` and `as`
  take one.
- `}` and `{` stop at a line with only blanks.
- `:1,2p` goes to the last line it shows, also after `:g`.
- `yk` and other copies of whole lines leave the cursor where it was.
- `j` and `k` into the middle of a tab land after it.
- `.` repeats the last change made by `:norm` or a macro. `:g` with `:norm` shifts, puts, joins, selects and repeats.
- The marks `[` and `]` stand around the last change. Marks stay on their letters when `gU`, `~`, `r` or `R` changes them.
- A Visual block goes to the far side of the tab or wide letter at its corner.

**Everyday**

- Opening a big source file no longer stops the keys for up to a second: the text shows at once, the colours when they are
  ready. Files that needed more than a second had no colours; they have them now.
- When another writer or a re-read of the file takes the letter under the cursor, Normal state's cursor goes to the last letter of its
  line. It stood behind it until the next key.

**Files**

- Visiting a path below a file says that it is no directory. It opened a new file that could never be saved.

**Markdown and notes**

- `gq`, `SPC y w` and wrapping while typing leave headings, rules and tables in quotes as they are.
- RET directly before a checkbox opens an empty item above; it tore the box off its item. M-RET in a list in a quote stays in the
  quote.
- **Changed:** `tangle=yes` and `:tangle yes` name a bash block's file `.bash` and a zsh block's `.zsh`, as Emacs does. Both were `.sh`;
  name the file yourself to keep that.

**Agents and Scheme**

- `n` at "Send these values?" goes back to the form with your answers in it. It threw them away.
- `filter-map`, `append-map` and `count` take several lists.

**Brain**

- **Changed:** in desktop Edwin the list of open tasks and the journal go through the `brain` program too, like all the rest, and so
  with your own sign-in. They used the token in `BRAIN_TOKEN_FILE`, which is your agents'. A `--owner` in `brain-program` is no
  longer needed and has no meaning of its own; take it out.
- A program that an AI tool starts has `BRAIN_AGENT=1` in its environment, so a `brain` in it acts as an agent. So has an AI program
  or agent that you start with a review.

## 0.32.0

**Vim keys**

- New: `gp` and `gP` leave the cursor after the text they put; `g*` and `g#` search the word also within words; `gI` inserts in the
  first column; `g0`, `g^` and `g$` move on the displayed row; `gM` goes to the middle of the line and `go` to a character of the
  buffer; `[(`, `])`, `[{` and `]}` go to the bracket that is open around the cursor; `[[` and `]]` go to top-level forms.
- A number before `/` or `?` counts matches. It went to the first key typed in the prompt.
- `n` and `N` go on from a match at the end of a line.
- A jump that ends where it began is remembered, so `` `` `` and `C-o` come back to it.
- `:99` goes to the last line when there are fewer, and `:20p` goes to the line it shows.
- The list of keys after a prefix has letters first.

**Files and edwind**

- When edwind's list of buffers is damaged, edwind starts all the same: it puts the file aside, says where, and reads your buffers from
  their journals. It refused to start.
- After a full disk, a buffer without a file takes edits again by itself, and a failed autosave is tried again, both within half a
  minute.
- A `storage.json` that is a symbolic link stays one.
- In a shared buffer a change hook that calls `undo` during an undo is refused, as in a local one. A letter could be lost.
- Renaming to another file system says what to do instead.

**Agents and AI chats**

- A wrong value in an agent's form is asked again, with the reason; what you answered before is kept. It ended the whole form.
- When an AI answer ends, the cursor stays where you are if you went elsewhere meanwhile.
- Lines with Chinese, Japanese or Korean characters or emoji fit the window of the agent tree.
- A note that stays unsaved no longer makes the notes refresh every ten seconds.

**Everyday**

- Typing in a big source file no longer stops for up to half a second when a bracket or quote changes the colours of all that follows:
  the letter shows at once and the colours follow. Wrong colours after such an edit put themselves right when you pause.
- `edwin-front --local` stops cleanly also when it is stopped right after it has printed its link.
- A browser on a slow connection is no longer closed while data still arrives.
- Timers more than 24 days ahead no longer go off at once.

## 0.31.0

**Vim keys**

- `u` puts the cursor back where it was before the command when the change is near it, and otherwise at the change.
- `iw`, `aw`, `i"` and `a"` in a Visual block keep the block.
- `di{` and `ci{` with nothing but a line break inside no longer delete the line with the closing bracket, and a closing bracket
  alone on its line stays there.
- Outside a pair, `ci(`, `da[` and the other bracket objects act on the next pair, as in Vim.
- `cw` and `ce` on an empty line at the end or on the last letter of the text start inserting; they did nothing. `D` and `C` with
  a count larger than the lines left keep the last line break, and `A` in Visual state on an empty last line inserts there.
- `v i w i w`, `v i p i p` and the like take the next word or paragraph along each time, backward too.
- After copying from Visual state the cursor is at the start of the selection. `;` repeats a find also when it found nothing, and
  `.` an operator that found nothing to change. RET, `+` and `-` set the column that `j` and `k` keep.
- In Replace state DEL, `C-w` and `C-u` put back what you typed over, and `C-o` comes back to Replace state.
- `C-t` and `C-d` go to whole indentation steps, `C-u` at the start of a line joins it to the line above, and `C-o` at the end of a
  line goes on typing there, also after `x`. DEL in Replace state takes a line break of two characters back whole.
- A line opened with `o`, `O`, `cc` or RET keeps no blanks if you type nothing on it. A counted insert no longer leaves you in Insert
  state when one of its keys fails, nor hangs when the buffer has become read-only.

**Files and edwind**

- `revert-buffer`, `x` and `:e!` work after git or another program has replaced the file, and `u` brings back what they discarded.
  In a shared buffer only the one who asked for the revert can undo it. When the file is read in another encoding, the discarded
  text is gone.
- In a shared buffer an undo that finds nothing left of its change says so, and your older edits stay undoable after another writer
  undoes a change you had deleted.
- In a shared buffer `u` no longer leaves a letter or word behind that you had replaced by the same one, as with `r` or `cw`, and an
  undo after a save shows the buffer as changed at once.
- Saving works again after a `chmod` of the open file or its directory, and unsaved text over a file that something else changed
  can be saved after a review.
- A file deleted while edwind was not running is reported, and Save makes it again.
- When edwind refuses an edit, or a paste is too large to share, your text is kept in an `~offline` buffer and the buffer goes on
  working; nothing typed after it was saved before. A save says so when it wrote the file without such text.
- You can go on typing while the directory of an open file is away, as during a checkout of another branch, and save when it is
  back. A buffer whose path becomes a symbolic link to another file turns read-only and says why.
- edwind keeps the kill history, trusted projects and bookmarks also when it is stopped or killed. `edwind --primitives` no longer
  overwrites them or removes the socket of an edwind that runs, and a settings file that cannot be read is kept as
  `storage.json.unread-…`.
- `:e` opens a new file in a directory that does not exist yet, and saving asks before it makes the directory. After a directory
  was deleted and made again, the files you had open from it can be saved, after a question.
- In Dired, a directory copy that fails leaves nothing behind, and a name that ends in a slash means a directory: a file is no
  longer renamed to it by mistake. Moving to another disk says what to do instead. Open buffers follow a rename over SSH.
- The recovery copy of an SSH file is tried again when it failed. Recovered text keeps its encoding and line ends, and the question
  about it, once dismissed, says how to get it back.
- A notes search that ran out of time no longer answers the next search, and `edwind --export` no longer stops at a long path.

**Agents and AI chats**

- The agents and open transcripts stay in view while the connection to the hub comes back, and the list keeps your column. While the
  hub restarts they are marked offline, and afterwards they can be steered again; that needed a new connection.
- What became of a message to an agent is still told after Workbench was away.
- Answering an agent's form puts your windows back as they were, and `q` closes an agent's diffs, a prompt's preview and the list of
  named prompts.
- An AI chat keeps your place when an answer is complete, and a request in a note says when it was answered or why it failed.
- A search in an agent's history that you gave up no longer moves the cursor later.

**Everyday**

- `C-l` draws a garbled terminal anew, and `recenter` with a number puts the line there.
- `gqap` in Markdown leaves tables, fenced code and front matter alone.
- In the browser the wheel scrolls the window under the pointer, selected or not.
- `M-x` remembers what you used last also when you close the tab right after.
- Looking something up in a circular list in Scheme gives an error instead of hanging the editor.

## 0.30.0

Two changes of habit:

- **Closing a window** selects the one beside it, not the first window.
- **`:5,10w`** without a file name is refused, as in Vim: it would replace your file by a part of it. `:5,10w FILE` writes only those
  lines; it wrote the whole text.

The rest:

- **Unsaved edits** that an interrupted Edwin left are offered when their file is first shown, not over whatever file you opened
  first. They are kept when the file has changed since.
- Escape cancels in help, lists and Git buffers. New from Vim: `:w !command`, `:e #`, `C-^`, `gf`, `g;`, `g,`, `gn`, `cgn`, `dgn`,
  `:pwd` and `:make`. In a narrowed text, `:w` with a range writes only that range.
- In Git status, staging and unstaging a hunk ask nothing (discarding still does), and `?` shows the keys.
- A function taken from completion goes in with empty parentheses, not with the names of its parameters. In a Rust match arm it
  keeps its comma.
- A bad line in `init.scm` costs only itself, and the message names the line. `:so` of your `init.scm` no longer freezes its
  values, and no older value undoes it at the next start; `:w` in Edwin's own `init.scm` says where yours belongs.
- `SPC p g` and `SPC p f` name the project they search, and `SPC p p` lists your other projects, latest first.
- Two Edwins keep each other's recent files and saved places, write them later when the settings are locked, and leave a
  forgotten file forgotten. In the browser they survive closing the tab.
- `C-o` comes back from a note link, `SPC n j j` makes the journal folder, `M-x notes-tasks` says what counts as a task when it
  finds none, and the welcome names a way to Emacs keys that also works in a terminal.

**Undo**

- In a shared buffer, undo and redo always bring back exactly the text that was there: also inside text that was undone too, after
  several rounds of undo and redo by you or another writer, after an edit that changed nothing, when a change hook stops the
  change, and when edwind confirms edits late.
- The last undo step is kept when another Edwin is writing its history as you quit. A stuck settings lock no longer keeps Edwin
  from quitting.
- Edwin says once when settings cannot be saved, saves them by itself once the file is repaired, and no longer alters a
  settings file that is not UTF-8.

**Vim keys and commands**

- Many edge cases do what Vim does: words, paragraphs and `cl` at empty lines and at the last line, `x`, `r` and `R` on emoji and
  accents, `e` at the last emoji of a word, `gv` and `.` after a selection, also when lines were added, deleted or moved or a block
  went to the line ends, `p` over selected lines, `v $` on the last line and at every cursor.
- A Visual block that crosses a short line keeps its columns; `d` and `c` could take text left of it. In a block `D`, `X` and `C`
  act to the ends of its lines, `Y` copies the block, and `p` puts text on every row. The cursor ends where Vim leaves it.
- `P` over a selection leaves the registers alone, so the same text can be put again; `p` still keeps what it replaces. `gJ` works
  on a selection, and `v l` reaches the line break.
- `C-a` keeps leading zeros and knows `0x`, `0b` and `-0x`. A deletion of nothing leaves the registers alone.
- `:d 3`, `:y a 3`, `:,3d` and `:$pu` take their counts and addresses, `:m` takes marks along and works in
  `:g`, `:m` and `:t` keep CR LF line ends, and patterns know `\V`, `\M`, `\n*`, a plain `*`, `^` or `$` where Vim has one, `\u`
  and `\l` in a search that ignores case, and brackets that hold `\c` or `\C`.
- Commands work in a text narrowed within a line. For your own Scheme: `line-end-position`, `line-beginning-position`, `bolp` and
  `eolp` stop at the narrowed ends, as in Emacs.
- `dG`, `cG` and `>G` in a list of excerpts work up to the end of the excerpt, as `dgg` does up to its start.
- `RET` within the indentation no longer doubles it, and undo among equal lines goes to the right one.

**What you see**

- The wheel moves by three rows of the screen, also inside a long wrapped line, and point stays in the window. Over a window
  that is not selected it no longer springs back.
- Completion inside a word no longer offers that same word. Its popup no longer covers the line you complete, and keeps its
  place over tabs and wide characters.
- The terminal is repainted after every size change, and its cursor stays on its character after flags and joined emoji.
- The mode line's All, Top and Bot count only text that folds and narrowing leave visible.
- Saving a buffer clears its modified mark in every frame.
- Invisible characters that turn the text around them are drawn as a mark, so a line reads as it is stored.

**Files**

- Saving keeps a file's owner, group and access list; where a new file could not have them, the file is written in place.
- A file changed on disk while you edit it is no longer merged so that two lines run together at its end.
- Two Edwins that save the same file at the same moment no longer lose one of the saves (Linux).
- A file that has to be written in place has its text in the recovery record first.
- Unsaved edits are still recovered after their file or its folder was renamed in Dired. Moving a relative link there keeps the open
  buffer and its edits with their file.
- A copy in Dired appears under its name only when it is complete; one that fails leaves nothing behind. In a folder called `~` new,
  renamed and copied files stay there, also when you erase back in the path.
- Auto-saving a file over SSH goes on after a connection was lost in the middle of an auto-save, and never overwrites or removes a
  recovery copy that somebody else went on with.
- NixOS: edwind no longer starts for system accounts, where it failed for want of a home and with it the switch to a new system.

**Notes and Org**

- RET and M-RET no longer split the marker of a list item or heading, and a checked item keeps its checkbox. `[-]` toggles to done,
  counts see past blank lines and code, and indenting a selection leaves blank lines empty.
- Moving or adding a heading in a narrowed text keeps the next heading on its own line.
- Inserted links work for file names with any blank, `%` or `#`, and for labels with brackets. A link after an escaped bracket
  works too.
- Editing a Brain task keeps the indentation of its first line.
- Org export drops the quoting comma of indented rows, takes source out of quote, center and special blocks and after an
  unclosed block, leaves out COMMENT and ARCHIVE subtrees, takes names with spaces, keeps name and headers past captions
  and attributes, and names Emacs Lisp files `.el`. It knows the file's own task words, lets a `#+header:` row win over the
  block's own arguments, and keeps tabs in indented blocks.
- An Org source block without `#+end_src` is refused; it took the code below the next heading too. A row of code that starts with
  `* ` needs a comma before it, as in Org.

**Scheme**

- An error in `init.scm` or another Scheme file says which line it is on, also for a missing parenthesis or a comment that never ends.
- Scheme reports mistakes it used to pass over: misspelt character names, a wrong number of values, uneven macro repetitions,
  impossible sizes.
- A circular list no longer uses up the memory in `length` and similar procedures, and an escape used after its call has ended
  is an ordinary error.
- `fold-left` and `fold-right` take several lists, `sort!` sorts a vector in place, `format` knows `%02d`, and `,,@x` splices
  into the inner unquote.

## 0.29.0

- **Attaching to another machine over ssh is safer.** Up to 0.28.0 a frame started with `edwinclient --remote` trusts the other
  machine fully: what runs there can use your own files and programs. If that machine is not as trusted as your own, do not
  attach to it with an older version. Now such a frame reaches only the files you name on the command line or drop on its
  window. It starts no program here and never reads your clipboard. It writes the clipboard only while a key or click of yours
  is handled, and says so on the last row. A plain `edwin` opens every other file.
- In a frame attached over ssh a link is copied instead of opened, and recent files, histories and the text size last for the
  session. Your own `~/.config/edwin` is not read there.
- The dark theme is easier to read. Text in a selection, a search match or a matched parenthesis has the main colour, as in the
  Modus themes; the letter under the cursor is dark on the bright cursor; and messages in the mode line stand out.
- A slow or busy disk holds up keys less often: the undo history and the settings are written beside the editor. Quitting
  still waits for the last write, and crash recovery still writes before the next key.
- A settings file that cannot be read is no longer overwritten. Edwin says once that settings are not saved until you
  repair or remove it.
- When Edwin ends because it cannot attach, or because edwind had not confirmed your last edits, the reason now stays in the
  terminal. Before, it vanished with Edwin's screen.
- A frame gives up after 30 seconds when edwind stops while the frame is starting. It waited for ever.

## 0.28.0

- In a note, scrolling and the line motions of the Emacs state (`C-d`, `C-u`, `C-f`, `C-e`, `C-v`, `C-n`, arrows and the like)
  no longer stop at the edge of a code block.
- In a shared note `o`, `cw` and the like are one undo step with what you type after them, as in any other file.
- `C-u` goes on to the first line where the text cannot scroll further.
- The prompt window marks faults of grammar and spelling with a quiet line, when `harper-ls` is installed; `M-s` goes to one
  and offers what to put. Nothing leaves the machine. `M-x writing-mode` does the same in any Markdown file. harper now
  takes British spelling as right, not American; `harper-dialect` sets it.
- `M-?` in the prompt window goes to the agent's next question and quotes it. [More](agents.md#the-prompt-window)

## 0.27.0

- The prompt window: `edwin -f prompt-window FILE`, set as the editor of Claude Code or omp, opens the prompt you are writing
  there with the agent's last answer beside it, or above it in a narrow terminal. From the prompt, also while you type,
  `C-↑` `C-↓` go through the answer, `M-q` quotes the paragraph with the bar, `M-p` `M-n` show older and newer answers
  and `M-i` every prompt before this one with what came of it. [More](agents.md#the-prompt-window)
- Typing in a big file takes much less work: crash recovery writes the edits instead of the whole text five times a
  second, and the word list for completion is made again only every few seconds. In a 13 MB log a key costs about 7 ms of
  processor time instead of about 150.
- A file with one very long line, such as JSON on a single line, opens and edits with about a quarter of the work, and keys
  show sooner: Edwin lays out only the part of the line that it shows. This holds for lines of 4,096 or more plain ASCII
  characters; lines with tabs or other characters are as before.
- Attaching a terminal or window to the edwind of this machine takes about a quarter of the work. The program file is some
  20 MB larger for it.
- Windows is no longer supported. 0.26.1 was the last version whose source had support for it.
- An Edwin that shows an agent at rest, or only keeps its connection to Workbench, uses less processor time.
- Undo takes your newest text first, also when another writer had deleted it and brought it back.
- A window in narrowed text keeps the wrapped row it starts on, instead of jumping back to the top of the line.
- A change hook that kills its buffer ends the command with an error, and nothing more of the edit is made.

## 0.26.1

- Releases are for Linux only from this version on. The last Windows build is 0.26.0.
- What you type while edwind restarts stays. When the answer to the edit before it was lost with the connection, the
  page or frame took edwind's copy and moved the later keys to a buffer `NAME~offline-…`. edwind now goes on from its
  journal, with the edits of others and your undo steps, whenever it can show that the history is the same one.
- Text that edwind had not yet saved when it ended is saved after the restart, without another key.
- Typed text that edwind had not confirmed is also kept in such a buffer when the shared buffer was killed or could not
  be opened again, and typing stays when its file is renamed. Two texts kept in the same second no longer share one buffer.

## 0.26.0

- An agent's history shows the title of a closed prompt, step or helper on up to four lines instead of cutting it at
  one, and what follows it (time, calls, errors) goes on a line of its own where it does not fit.
- An agent's history that is replaced while you read it changes at once, when all of it is there; one that cannot be
  read whole does not open half. `r` keeps the full texts you asked for.
- A start takes about half the work: the editor's modules and Scheme files are in the startup snapshot. The first use of
  a feature after it costs more than before.
- The command palette and the project file picker rank a project's files about 7 times while they arrive, not 41.

## 0.25.0

- `C-h` `C-j` `C-k` `C-l` go to the window on the left, below, above and on the right, in Normal, Visual and Motion
  state in every buffer: the agenda, lists, help, node views. Insert and Emacs state keep their keys, and so do the
  buffers whose `C-j` and `C-k` step through sections or revisions (git status, a revision, a jj change, the time
  machine); `C-w j` and `C-w k` move there. What the keys did in Normal state: help is `SPC h` (new: `SPC h c` names a
  key's command, `SPC h w` finds a command's keys), recentring is `zz`, and `*scratch*` evaluates with `C-j` in
  Insert state.
- `C-w h j k l` and `windmove-*` work in the terminal and the desktop window. They always said "No window left". They
  go to the window next to this one; of several, to the one with the longest shared edge, then to the left or upper one.
  In the browser they could pass over a row or column.
- New window keys, as in Vim: `C-w x` exchanges a window with the next, `C-w H J K L` moves it to an edge, `C-w + - > <`
  resizes it by a count and `C-w =` makes the windows equal again. Opening or closing a window makes its row or
  column equal too. `C-w u` undoes each of them; the same resize key pressed again is one step. `:h` lists them.
  For your own commands: `exchange-windows`, `move-window-to-edge`,
  `resize-window`, `balance-windows`, and `window-geometry` now answers in every kind of frame.
- A Scheme evaluation can ask you: `(y-or-n-p "Sure?")` at `M-:`, `C-x C-e` or in the REPL shows its question and gets
  the answer; it was refused with "Background tasks cannot read keys". The question comes when the command or
  minibuffer you are in is done; select another frame first and the evaluation quits. `call-interactively` in an
  evaluation runs its command as if you had typed it, and waits for it. An evaluation keeps its current buffer
  whatever the windows show; if that buffer is killed while it waits, it is cancelled.
- A frame of an edwind reached over SSH loads no native modules, as it already started no local programs.

## 0.24.0

- `M-x agent-sessions` (`C-c a l`) lists every coding agent reported to Workbench next to the hub's own sessions, with
  its helpers beneath it. RET opens an agent's or a helper's history as a tree of prompts, steps and calls; `P` writes
  to it and shows what became of the message; `M-x agent-find` (`C-c a f`) finds any of them by name, task, project,
  host or state. The read-only page a reported session used to open is gone. Needs Workbench
  0.2.25; writing to an agent needs a newer one with `/v1/observed/{id}/message`. `C` shows what the model had in
  front of it at an entry and `F` starts a new session from there, with a Workbench that offers it. See
  `docs/agents.md`.
- `q` (`quit-window`) no longer comes back to a buffer that was just quit.

## 0.23.0

- `edwin --web`: attached Edwin in your own browser, with no proxy. It starts your edwind (or uses the one
  running) and serves edwin-web on loopback only, under a host name drawn at each start; it is meant for a
  single-user machine. It prints a link whose one-time key is exchanged for an HttpOnly, SameSite=Strict session
  cookie and a ticket kept in that tab's sessionStorage. Every request needs the cookie; `/edit` also needs the
  ticket. Host and Origin must match exactly, and edwind's socket must be yours and writable by no one else. This is
  `edwin-front --local`; it refuses a non-loopback address and any proxy setting. The served mode
  (`services.edwind.front`) is unchanged. See `docs/standalone.md` and `docs/design/front-local.md`.
- The old flashcards in Markdown notes are gone: `notes-cards`, `notes-reviews` and `notes-reviews-append` (the
  board commands, in edwind and standalone), the Scheme `notes-cards`, the `card` kind of `notes-query`, and the
  `.reviews/*.jsonl` log. Cards, decks and reviews are brain's, through `brain-cards`, `brain-decks`,
  `brain-reviews` and `brain-reviews-add`. `card::` lines in a note are ordinary fields now, and the notes grammar
  has no `card-field`, `card-kinds` or `cloze`.

## 0.22.0

- Scheme indentation for your own forms: `(put 'with-widget 'scheme-indent-function 1)` in your init indents
  `with-widget` like `when`, as in Emacs. A value is the number of distinguished arguments (0 to 32), `defun`,
  `scheme-let-indent` or `#f` to remove the entry; the built-in forms are the defaults, so `get` reads them and `put`
  overrides them. Other values are refused with an error and change nothing.
- save-place and recentf are Scheme (`scm/save-place.scm`), with the same variables and `recentf-cleanup`. New
  hooks: `find-file-functions`, called with the buffer, whether the visit read the file afresh and the file, before
  `find-file-hook`; `after-write-functions`, called with a buffer and its file after it is written. An error
  in either is reported and the visit or save goes on. The stores keep at most 5000 files whatever
  `save-place-limit` or `recentf-max-saved-items` say; a store over 4 MiB, or one that is not sound, is not read
  and the next write replaces it.
- `format-buffer` and `format-on-save-mode` are now Scheme in `scm/prog.scm`, with the same keys and messages; the
  formatter's launch and the line diff stay in the host. `format-on-save-commands` lists the commands whose saves
  format; take one out to save it unformatted. `(format-buffer)` from code that cannot wait (not a command marked
  `set-command-cooperative!`) now refuses with `cannot-block` instead of formatting in the background.

## 0.21.0

- notmuch: in Workbench, `H` in an attached show view opens the HTML part at point (the part on its
  `[HTML part N: …]` line, else the message's first) as a page with no script and no network, through
  `wb-show-mail-html`. Standalone, in a terminal, or while the view is still updating, `H` says why and does nothing.
- notmuch: Markdown drafts. `C-c m` in a draft (or `notmuch-compose-markdown` for every new one) sends it as
  `multipart/alternative`: the text exactly as a plain send would deliver it, then an HTML part made by
  `markdown->html`. The review lists the parts; a failed, too large or too slow conversion refuses the send. Plain
  drafts, the default, are delivered byte for byte as before.
- `(markdown->html text)` (`scm/markdown-html.scm`) turns Markdown into an HTML body for mail, for Markdown drafts: every character escaped, raw HTML shown as text, links only to http, https and mailto, images as
  links, a single newline as `<br>` and a `-- ` signature as `<pre>`.
- notmuch, attached: a large HTML-only message no longer times out and leaves the show view half drawn. One redraw
  converts at most `notmuch-show-html-text-limit` (262,144) characters of HTML to text; a larger part shows
  `[HTML part N: too large to show as text]`. Standalone Edwin still converts it whole. Attached views add one line
  per HTML part, `[HTML part N: H opens it as a page]` (`over 2 MiB, too large to open as a page` past the cap), for
  the Workbench mail page; `RET` there toggles the message. On edwind,
  `(notmuch-show-html-part NAME POINT VERSION)` returns that part's HTML, at most 2 MiB of UTF-8, with its subject, from,
  date and message id, refusing a buffer that is not a show view or has changed since VERSION. A part declared
  UTF-8 is read raw, so bytes invalid in it become U+FFFD instead of vanishing.

## 0.20.0

- The conflict-marker commands (`] n`, `[ n`, `C-c ^ n`, `C-c ^ p`, `C-c ^ u`, `C-c ^ l`, `C-c ^ a` and the
  `C-c ^ d` forms) are now Scheme in `scm/vc-conflict.scm`, with the same keys, messages and point, and so is the
  reading of git's and jj's markers and the check that turns `vc-conflict-mode` on in a visited file. They edit the
  buffer only and start no child. In a narrowed buffer, `] n` and `[ n` no longer move point outside the
  restriction: they stop at its edge.
- Git's fetch, pull and push commands (`f u`, `f a`, `F u`, `p u`, `p f`) are now Scheme in `scm/worktree-git.scm`,
  with the same keys. A device key still runs fetch, pull and a plain push with no question, but only when it was
  bound to that very command: started from a macro, queued or unread keys, `M-x`, Scheme (a command of its own that
  asks for the operation) or a page they now ask, naming the remote, its URL (without a user name, password, query
  or fragment), the proxy git goes through if any, and the refs or refspecs ("Fetch from origin
  (https://example.org/x.git: +refs/heads/*:refs/remotes/origin/*)?", "Pull origin/main (https://example.org/x.git)
  into main (merge)?"), and a fresh `y` is needed; a question too long to name them all is refused, not shortened.
  If the branch, its upstream, its upstream settings or the remote's URL, refspecs or transport settings moved
  between the reading the question was made from and git running, nothing is done ("… changed since the plan;
  nothing pushed"). `F u` is now a fetch of the upstream branch followed by the merge or rebase of `m m` and `r u`:
  the question says which, from your configuration; a value of `pull.rebase`, `branch.<name>.rebase` or `pull.ff`
  that git refuses is refused with git's words ("invalid value for 'pull.rebase': 'foo'"), where Edwin used to
  merge; `rebase=interactive` is refused (`f u`, then `r i`); a rebase pull replays the branch's own commits from
  the fork point, as `git pull --rebase` does, so commits the upstream dropped are not brought back. Conflicts and
  stops are said as `m m` and `r u` say them; a pull while a merge or rebase is in progress is refused with that
  operation's keys; a branch whose upstream is a local branch is refused (`m m` merges it). `F u` with uncommitted
  changes no longer stashes them when `rebase.autoStash` or `merge.autoStash` is set: a rebase pull is refused before
  asking, and a merge pull is refused by git when they are in the way; stash them (`z z`) first. In a trusted
  project `F u` now runs the hooks `m m` and `r u` run (reference-transaction, pre-merge-commit, prepare-commit-msg,
  commit-msg, post-merge); where they or the repository's drivers need project trust, it is asked before anything is
  fetched, and a merge refused after the fetch says "Fetched origin/main; not merged: …". On a branch with no
  upstream, `F u` writes the upstream (one `git branch --set-upstream-to`, so `branch.autoSetupRebase` is honoured,
  and the question then says rebase) after `y` (or a device key with no question), after the fetch, once the
  check that the branches may be reconciled has passed (diverged with nothing configured, or `pull.ff=only`, is
  refused first, upstream unwritten), and before the merge or rebase is planned: if that plan is then refused (the
  tree is not clean for a rebase, another operation began), the upstream stays written. Declined, or refused before
  the fetch, it is not written. `p u` pushes the commit the branch is at with an explicit refspec
  (`<commit>^{commit}:refs/heads/x`, which no branch named as the commit can shadow), no tags and no other branch,
  and sets the upstream after the push, unless another write set one meanwhile. `p f` now names up to three of the
  remote commits it discards ("… discarding 5 commits of origin/main not in main: 1a2b3c4 fix, … and 2 more?") and
  leases the exact commit it named; in a shallow clone whose history of the remote branch is cut short it is
  refused. `f a` now fetches the remotes by name (`git fetch --multiple`), leaving out those
  `remote.<name>.skipFetchAll` marks, and never prunes tags. Refused before asking: a remote that is also a remote
  group (`remotes.<name>`); a URL, after `insteadOf`, whose transport is not https, http, ssh, git or a local path
  as git reads it (any `name::` form, `ssh::` and `file::` too, and a scheme in another case, `SSH://`, run a
  remote helper), and a `remote.<name>.vcs` (a remote helper program); a URL holding a line break; a fetch refspec
  that writes outside `refs/remotes/<name>/` or to `refs/remotes/<name>/HEAD`, and a symbolic ref there, one whose
  target is missing too (git would write through it); and, in a project not
  trusted, a push to a repository on this machine (git would run its hooks) and any HTTP, proxy, credential, ssh,
  protocol or bundle-URI setting of the repository's own configuration (`http.proxy`, `http.cookieFile`,
  `http.sslVerify`, `http.extraHeader`, …), named in the refusal; your own global and system settings still apply.
  An HTTP redirect is no longer followed, unless your own configuration sets `http.followRedirects`. A remote's rejection, an unreachable remote and a push cancelled while it
  runs are now errors (the last one "the write may have happened"); a push whose connection went before git said
  how it ended is "not known" rather than "Not pushed", with several push URLs too when another one rejected it; a
  proxy's password is not shown, even one given with no scheme (`user:password@host:port`); a branch that moves
  while `p u` reads it is stale, never pushed at the commit first read; a fetch names the refs it did not update and why ("not
  updated: refs/tags/v1 (would clobber existing tag)"), and git's reason is shown whole. A remote that says nothing
  for 20 seconds is said in the echo area ("… waiting on the remote, nothing from it for 20 s: M-x list-jobs, then c, cancels
  it"). While another write runs in the repository, or a remote command in another work tree of it, the message is
  "… still runs in this repository; nothing done".
- Git's commit commands (`c c`, `c a`, `c w`, `c f`) are now Scheme in `scm/worktree-git.scm`, with the same keys,
  message buffer and template. They now work only in a Git status or log view: `M-x git-commit` from a file buffer
  says "Not a Git or JJ view", and from a jj view "jj has its own commands…". Amending or rewording a commit a
  remote-tracking ref or the upstream has is now asked before the message buffer opens, not after `C-c C-c`, and
  the question names the commit and the ref ("Amend published commit 1a2b3c4 fix (it is in origin/main)?"); a
  commit that becomes known to be published while the message is written is not rewritten ("1a2b3c4 is now known
  to be published (it is in origin/main); nothing amended: c a again asks first"). `c f` on a revision typed at
  its prompt now asks, naming the commit it resolved to ("Commit the staged changes as a fixup of 1a2b3c4 fix, the
  commit main~2 names?"), and so does RET there, which takes HEAD; `c f` on HEAD's line in Recent commits, which is
  no line to fix up, now reads a revision at that prompt and then asks; `c f` on a commit's line still asks nothing.
  `c c`, `c a`, `c w` and `c f` now work in the log view too, `c f` there fixing up the commit at point. `c f` now refuses a commit not in HEAD's
  history, which `git rebase --autosquash` would not fix up. `c f` runs in the background, its outcome said when
  it ends. A new commit, not only an amend or reword, is now
  refused when HEAD moved, or a merge, cherry-pick, revert or rebase began or ended, while its message was written
  ("HEAD changed since c c read it (…); nothing committed"), the message kept; an amend, reword or fixup is refused
  while a merge, cherry-pick or revert is in progress ("Not amended: a merge is in progress; c c concludes it, m a
  aborts it"), and `c c`'s template then says it concludes it. A view read again while the message is written
  does not refuse the commit. A commit a hook refuses now says so ("A hook refused the commit: REASON; HEAD
  unchanged; the message is kept for the next c c"); git's own failures still say "git commit failed (exit N):
  …", and both say HEAD is unchanged only once it is read so. A commit that ended on another ref or parent than
  planned (HEAD moved as git started) is said as an error, not as done. The commit commands are refused while a
  fetch or push runs in the repository, and a fetch or push is refused while a commit runs. Amending or rewording
  a branch whose name is not UTF-8 is refused, and so is rewriting a published commit when a ref that has it has
  a name that is not UTF-8. A git commit message is finished only by `C-c C-c` pressed in its buffer: a keyboard macro's
  `C-c C-c`, or a command that changes the message and finishes it, is refused instead of asked about. Switching
  the window to another buffer and back no longer stops `C-c C-c` there (jj's messages are unchanged). `c w` now runs no hook at all (git's
  `prepare-commit-msg` ran before, and could replace the message) and asks for no project trust on account of the
  hooks; when a hook of `c c`, `c a` or `c f` changes the message, the outcome says so. git's own refusals in a
  repository with no hook to run (an amend that would leave the commit empty) say "git commit failed (exit 1): …",
  not that a hook refused. A message kept after a commit that did not go through is offered again only on the
  branch and commit it was written for. An amend or reword that ends on another commit than the one it rewrote, or
  a merge's conclusion with other merge heads than read, is said as an error, not as done.
- Git's merge, cherry-pick, revert and rebase commands (`m m`, `m a`, `A A`, `A s`, `A a`, `_ _`, `_ s`, `_ a`, `r e`,
  `r u`, `r r`, `r s`, `r a`) are now Scheme in `scm/worktree-git.scm`, with the same keys, prompts and messages;
  `r i` and the rebase todo are unchanged. They work only in a Git status or log view: `M-x git-merge` from a file
  buffer says "Not a Git or JJ view". Merge and rebase no longer stash local changes when `merge.autoStash` or
  `rebase.autoStash` is set (`--no-autostash`), and `r e` and `r u` no longer move other branches
  (`rebase.updateRefs`), keep merges (`rebase.rebaseMerges`) or squash `fixup!` commits (`rebase.autoSquash`):
  those are the interactive rebase's. `r e` and `r u` are refused while there are uncommitted changes ("Not
  rebased: a.txt has uncommitted changes; commit or stash them (z z) first"), and rebase onto the commit the
  branch was at when chosen; `m m` refuses a branch that moved since it was chosen, and merges the commit it was at
  then, with the message git gives the branch's name ("Merge branch 'other'"). The questions of `m a`, `A s`,
  `A a`, `_ s`, `_ a`, `r s` and `r a` now name the files whose changes they discard ("…, discarding the staged and
  conflicted changes to a.txt, d.txt?"; a rebase's skip and abort every uncommitted change); they are refused when
  a file is marked assume-unchanged, cannot be verified, or there are too many to name, and stale when any of it
  changes while asking. They are refused before asking where git would refuse: an untracked file a rebase's skip
  or abort would overwrite ("No rebase step run: git rebase --abort would overwrite the untracked file d.txt, which
  it refuses: move it away first"), and a file with changes staged and changes not staged ("… which git merge
  --abort refuses to discard; stage it (s) or put it back as staged first"). An abort runs no hook; in an untrusted
  project with a configured filter, merge driver, diff or gpg setting, it asks for project trust as the others
  do. Every step is refused, naming the terminal command, while a merge or rebase holds an autostash git made
  (`merge.autoStash`, `rebase.autoStash` in a terminal); `r r` and `r s` while the rebase also moves other branches
  (update-refs); every rebase step while the rebase's branch is not where the rebase began ("No rebase step run:
  other is at … , not at … where the rebase began; git rebase --abort in a terminal would move it back"). A step is refused when the files of two operations are there at once ("A cherry-pick and a merge are both
  in progress: finish them with git in a terminal"), and `r r`, `r s` and `r a` when the rebase's branch is not
  named in UTF-8; a pick an interactive rebase stopped at as empty is the rebase's, and `r r` goes on. A merge commit a `pre-merge-commit` hook refuses is said as an error ("A hook refused the merge
  commit (pre-merge-commit): …"). After git, HEAD and its parents are checked: a merge, pick, revert or rebase that
  did not end as planned, or a failure after git changed something, is said as an error, not as done. A stop is
  said with its keys: a cherry-pick or revert at a commit that would be empty names only the skip and the abort
  ("…, so it would commit nothing: A s skips the commit, A a aborts"); a merge rerere resolved says the resolution
  is staged, to check; a rebase whose exec line failed after a pick is a stop, not an error. Going on that git
  refuses with nothing changed says git's reason and where the operation is still stopped ("The rebase did not go
  on: Unable to create '….lock': File exists. (see *vc-process*); Rebasing stopped at …: r r goes on, …"); a
  revert with nothing to undo says git's reason ("Not reverted: nothing to commit, working tree clean"). As with
  the other background writes (rows 8 to 10), an outcome that is an error is said through `process-error`, so the
  message reads "process-error: …". A cherry-pick or revert of several commits takes them only from one Visual
  selection; a range typed at the prompt is the only range, and a commit read at one command's prompt is refused by
  another ("git-revert: a commit read for another command"). While one of them runs, a fetch, push or other write
  in the repository is refused, and they are refused while one runs ("Merging … still runs in this repository;
  nothing done").

## 0.19.0

- edwind has four commands for a review client to read brain's flashcards and reviews and add reviews:
  `brain-decks`, `brain-cards` (every page, with `truncated` when it stopped short), `brain-reviews {after,
  limit}` (one page, brain's cursor passed through) and `brain-reviews-add {reviews}`. A refusal keeps brain's
  words and adds the HTTP `status` and the number of the `review` brain names. They use a new token,
  `services.edwind.brain.reviewsTokenFile` (`brain.reviewsCredential` in edwind's config); the reads fall back to
  the read token. The `notes-cards` and `notes-reviews` commands are unchanged.
- Git's checkout, branch, tag and stash commands (`b b`, `b c`, `b n`, `b m`, `b x`, `t t`, `t x`, `z z`, `z i`,
  `z a`, `z p`, `z k`) are now Scheme in `scm/worktree-git.scm`, with the same keys, prompts and completion. They
  now work only in a Git status or log view: `M-x git-checkout` from a file buffer says "Not a Git or JJ view".
  `b x` of a branch that is not fully merged now says how many commits would be lost ("Branch fork is not fully
  merged (2 commits not on HEAD): delete it anyway?"). It deletes with `git update-ref -d` and the commit it asked
  about, then removes the branch's settings as git does, unless a branch of that name was created again
  meanwhile ("…; it was created again meanwhile, so the settings under its name were left"). A branch moved by
  another client while the question waits, or as the delete starts, is not deleted ("Branch fork changed while
  asking; nothing deleted"), nor one moved while its picker is open ("Branch fork changed since it was listed;
  nothing deleted"), nor one whose upstream, or HEAD, changed after `b x` read whether it is merged. `b x`
  refuses a branch that is checked out, being rebased or being bisected in any worktree, also through a
  worktree whose HEAD names a symbolic ref to it, and also in a worktree whose directory is gone, as `git branch
  -D` does. It works in a reftable repository, and in the worktrees of a bare repository it deletes the branch
  the bare repository's HEAD names. `t x` no longer deletes a tag that moved meanwhile. `z p` now asks first ("Pop stash@{0} SUBJECT (applied, then dropped)?"). It applies
  the stash by its commit, then drops it by its place, which is checked just before. A stash list that changed
  while asking says so, and nothing is applied or dropped. If another program pushes a stash just as `z k` or `z
  p` drops, so that git drops another instead, that one is stored again as the newest stash (stash@{0}, with its
  commit's subject as message), unless it is back in the stash list already, and the outcome says so; if storing
  it fails, the outcome gives its commit and the `git stash store` that puts it back. Questions name
  branches, tags and stash subjects whole, with control and bidi characters and backslashes escaped; a question
  too long to show whole is refused, and for a stash the refusal says the `git stash drop` or `git stash pop` to
  run instead. `z i` with nothing staged says "No staged changes", not an error. The commands
  are refused while a fetch or push runs in the repository, before anything is asked, and a `y` from a keyboard
  macro says why nothing was done. A checkout or `b c` that git refuses because it would overwrite local
  changes, and a pop or apply that local changes are in the way of, are now said as errors (`process-error`). If the view is read again while a
  command asks (`g r`, or the log finishing a read), the command says "The view or its listing changed; nothing
  chosen". C-g once a write has started lets it run to its end, and the outcome is said once, also when the C-g
  comes while the views are read again after it.
- Git's resets (`O s`, `O m`, `O h`) and discard (`x` in the status view) are now Scheme in
  `scm/worktree-git.scm`, with the same keys, prompts and completion. The resets now work only in a Git status or
  log view, as the other history commands do. `O m` and `O h` now name the files they discard, sorted ("Mixed
  reset main to 1a2b3c4 fix, discarding the staged changes to a.txt from the index (leaving the work tree as
  is)?", "Hard reset main to 1a2b3c4 fix, discarding the uncommitted changes to a.txt, and overwriting 2 untracked
  files d/y, x?"); `O m` with nothing staged says so ("…, with nothing staged (leaving the work tree as is)?"),
  and an `O h` with nothing to lose asks only "Hard reset main to 1a2b3c4 fix?". `O m` says plainly when a staged
  version exists nowhere else, because the file was changed or deleted in the work tree after it was staged ("…,
  the staged version of a.txt lost, as the work tree does not have it …"), and names an intent-to-add entry it
  drops ("…, dropping the intent-to-add entry of c.txt …"). Every untracked file `O h` overwrites is named, not
  the first three, each file of an untracked directory by its own name; `O h` does not name a submodule whose
  checkout git leaves as it is. A question too long to show whole is refused with the `git reset` to run in a
  terminal; `x` on a part's heading names each file it discards, and one too long to show whole says to discard
  them one at a time. Commit subjects, branch and file names are shown with control and bidi characters and
  backslashes escaped; a branch name is read strictly as UTF-8. `O h` now refuses, without asking, where a file it
  would overwrite cannot be verified (inside a repository of its own, or a name that is not UTF-8), and while any
  file is marked assume-unchanged, whose changes git status does not show ("Not reset: au.txt is marked
  assume-unchanged, so git status does not show changes to it; git reset --hard OID in a terminal resets"); it
  used to name the first and ask, and to overwrite the second unnamed. All three resets are refused while a
  merge, cherry-pick or revert is in progress, also a merge started while a rebase is stopped ("Not reset: a
  merge is in progress; m a aborts it"); they still work while a rebase or `git am` stops. `O s` is refused over
  a conflicted index, as `git reset --soft` refuses it, also after a stash pop's conflict and in a rebase or `git
  am -3` stopped at a conflict ("Not reset: a soft reset keeps the index, and a.txt is in conflict there; resolve
  and stage it (s), or reset with O m or O h"). `O s` now moves the branch with `git update-ref` and the commit it
  read, so a branch another program moved meanwhile is not reset ("HEAD moved as the reset started; nothing
  reset"); its reflog entry is worded as git reset's but names the commit by its full hash, not the revision
  typed ("reset: moving to 1a2b3c4d…"). HEAD moved, or a file `O m` or `O h` affects written or created, after
  the question says "HEAD moved since the plan; nothing reset" or "The files or the index the reset affects
  changed since the plan; nothing reset"; a commit reset to that is pruned meanwhile says "The commit to reset to
  is gone; nothing reset". A mixed or hard reset git fails after writing the index or the work tree (when it
  cannot take the branch's lock) says so ("main not moved, but git reset changed the index or the work tree
  before it failed: …"), not "Not reset". `x` on a hunk or on selected lines now says which part, which hunk
  and which lines ("Discard hunk @@ -14,7 +14,7 @@ of the unstaged changes to a.txt?", "Discard 2 selected
  lines (diff lines 7–8 of hunk @@ -14,7 +14,7 @@) of the staged changes to a.txt?"), and on an untracked
  directory names the files in it ("Delete untracked 2 files: drafts/a, drafts/b?"); one holding too many to name
  whole is refused with the `git clean -f -d -- DIR/` to run in a terminal. `x` now refuses an intent-to-add
  file (`git add -N`), which it used to empty, and the rename it shows as, which it did not restore; and a
  deleted file whose place a directory has taken, which git would delete with the ignored files in it. `x` now
  says what it did ("Discarded the unstaged changes to a.txt", "Deleted untracked x"; "Deleted untracked u/a; u/
  is left, holding files git ignores"); one that git stops partway says which files it discarded and which not,
  and why ("Deleted d1/f, d2/h, but not d2/ro/g: failed to remove d2/ro/g: Permission denied"). `x` on a staged
  file whose work tree has other changes there is refused by git, and now says so as an error ("Not discarded:
  b.txt: does not match index"). `x` with no lines selected in a hunk ("No change selected") is now an error, not
  a message. The resets and `x` are refused while a fetch or push runs, before anything is asked, and a `y` from a
  keyboard macro says why nothing was done. C-g at the question says "Quit" and writes nothing; C-g once the write
  has started lets it run to its end, and its outcome is said once.

## 0.18.0

- The jj remote commands (`f f`, `f a`, `p p`, `p c`, `p d`) are now Scheme in `scm/worktree-jj.scm`, with the
  same keys, questions and messages; they still run in the background. They now work only in a jj log or change
  view: `M-x jj-git-fetch` from a file buffer says "Not a jj log or change buffer". The key that started them
  now counts only while the log is unchanged and point is where it was; otherwise they ask. `f f` now asks "Fetch
  from origin?" (the remotes jj would choose, passed to it by name) and is refused when `git.fetch` holds a pattern
  Edwin cannot resolve to names. A push goes to the remote its question named (`git.push`, else the only remote,
  else origin), even if `git.push` changes meanwhile, and `p c` under the bookmark name its question named. A
  sideways, backward or deleting push now says how many commits the remote drops as of the last fetch, for all
  its bookmarks together, and names the first three when they fit the question. Only git's and ssh's own words
  for missing credentials make a failure say where credentials come from; a server saying "Authentication
  failed" does not. `f a` names every remote to jj, so a remote added as it starts is not fetched from; it is
  refused when a remote's name is one jj quotes. `f f` is refused when `git.fetch` is an empty list. `p c`
  accepts any bookmark name jj prints bare, such as `review+ID`. A push whose dry run has a line Edwin does not know is refused. A second remote
  command is refused while another waits at its question, not only while one runs. Killing the log while a
  fetch or push runs, or cancelling it in the job list, now stops it, and says the remote may have been changed;
  once jj has finished with the remote, the checkout update after it always runs to its end. What ssh or the server
  says reaches `*vc-process*` without escape sequences or control characters. A push the remote refuses (its hook, say) now shows the remote's own lines after jj's error, marked
  `[remote]`, control and format characters removed, at most 4 KiB. A question too long to show whole (more than 512
  characters of bookmark names) is refused rather than cut. "Nothing pushed: nothing changed" is now said as an
  error.

- The jj bookmark commands (`b c`, `b s`, `b r`, `b d`, `b f`, `b t`, `b u`) are now Scheme in
  `scm/worktree-jj.scm`, with the same keys, prompts and completion. `b s` now asks before a backwards or sideways
  move rather than after jj refused it, and `b d` and `b f` name the change the bookmark is on in their question.
  A bookmark name that starts with `-`, has a space at either end or is over 255 bytes is refused, as are names
  with control or format characters. A bookmark moved by another jj while `b s`, `b d` or `b f` asks says to
  refresh, and nothing is written. The bookmark commands are refused while a jj fetch or push runs in the
  workspace, before anything is asked, and a `y` from a keyboard macro says why nothing was done.
- The jj bookmark commands work again while a bookmark is deleted here and not yet pushed; they said "jj bookmark
  list printed what Edwin cannot read". `b f` on such a bookmark says it drops the deletion, and on another that
  its remote copies stay, untracked. `b d`, `b f` and `b s` name the bookmark whole in their question.
- Answering `y` to the save question before a jj write (`o`, `e`, `s`, `S`, `x`, `r`) now goes on to the write
  when jj's record of the save holds the saved files alone, rather than always saying the jj operation changed.
  It still says so when anything else changed meanwhile, when the save rewrote the change being acted on, or
  when jj's record of it moved a bookmark or rebased other changes with the working copy.
- `u` no longer records jj's snapshot of the working copy while it asks: files written since the view was read
  now make the `y` say "The jj operation changed, or files were written, since the question; refresh with g r,
  then u again", and `u` again then asks about that snapshot.

## 0.17.0

- `jj-new`, `jj-edit` and `jj-redo` are now Scheme in `scm/worktree-jj.scm`, with the same keys, questions and
  messages. The save question before `jj new` and `jj edit` covers the buffers that were changed when the command
  started. A jj child that times out is now reported as possibly done, to refresh, rather than failed, and the
  three are refused while a jj fetch or push runs in the same workspace, before anything is asked or saved.
  Stopping `o` or `e` (C-g, or killing the log) once `jj new` or `jj edit` has started no longer leaves the
  working copy stale: the checkout update still runs. A checkout update that times out says the write was done.
- `jj-describe` (`c`), `jj-squash` (`s`) and `jj-split` (`S`) are now Scheme in `scm/worktree-jj.scm`, with the
  same keys, message buffers and messages. A divergent change is now refused by all three, before any buffer
  opens. A jj operation made or a file written since the view was read now refuses them before the message
  buffer opens, rather than at `C-c C-c`, and they are refused while a jj fetch or push runs in the workspace.
  When `jj describe`, `squash` or `split` fails, the views are now read again, and the text is kept for the next
  try as before. Finishing a message after its log or change view was refreshed or closed says "The view or its
  listing changed; nothing done".
- `C-c C-c` in a commit or jj message buffer is refused while the buffer is narrowed or has a closed fold, so
  no hidden text is written as the message. A jj message whose window or frame went away can no longer be
  finished there; aborting it keeps the text for the next try. A squash or split description with a NUL or over
  128 KiB is refused at `C-c C-c`, the buffer kept open. C-g while `c`, `s` or `S` checks the repository no
  longer opens the message buffer afterwards.
- `jj-abandon` (`x`), `jj-rebase` (`r`) and `jj-undo` (`u`) are now Scheme in `scm/worktree-jj.scm`, with the same
  keys, questions and messages. A `y` from a keyboard macro or typed ahead now says "Nothing abandoned" (or
  rebased, undone) with the reason. A jj operation made since the view was read now refuses `x` and `r` before the
  question rather than after the `y`, and `r` on a change that descends from the marked source is refused before
  it asks rather than by jj. A source marked before a jj operation must be marked again. `x` and `r` now refuse a
  divergent change. All three are refused while a jj fetch or push runs, before anything is asked. A change
  subject or operation in their question has control, bidi and zero-width characters escaped and is cut at 120
  characters.
- The question to save changed buffers before a commit, `jj new` or `jj edit` now names the files (as many as
  fit, then a count) and never covers buffers visiting files under `.git` or `.jj`.
- A question asked from outside the command loop (a timer, process output, or editor I/O) no longer stops Edwin reading keys. One asked while no command runs, or from editor I/O started then or for a background owner, is refused with an error saying to defer a command (`Ed.deferCommand`) to ask. While a command runs, such a question is answered only if nothing else reads keys: it is refused when the command loop or one of its Scheme command threads asks, when a question that started before it (such as an open minibuffer) reads again, or when the command ends; editor I/O refused this way cannot ask again. A TypeScript command runs on no Scheme thread, so its questions count as outside the loop too: one that starts while an outside question waits is refused.

## 0.16.0

- Git and Jujutsu destructive confirmations, saving before VC operations, and project trust now require a fresh key. Mixed reset asks first; a changed reset target, file, branch or tag is left alone. Finishing a VC message or fetching, pulling or pushing forward without a fresh starting key asks for one.
- If a pull fails after setting the upstream, Edwin leaves any upstream setting changed in the meantime alone and names it in the error.
- The rebase todo's line commands, the time machine's commands and the side-by-side commands `diff-files`,
  `diff-buffers`, `diff-buffer-with-file`, take/push, `diff-take-ours`/`-theirs`/`-both` and the ignore toggles
  are now Scheme in `scm/worktree-history.scm`, with the same keys, prompts and messages. `C-c C-c` now refuses a
  todo over 1 MiB (in UTF-8) or holding a NUL before handing it to Git, `diff-files` offers recent files like
  `find-file`, killing a time machine buffer ends its running Git read, and a revision read no longer replaces a
  preview edited since it was asked for.
- The plain chat and browser gptel commands are now Scheme: `ai-chat`, `ai-chat-open`, `ai-chat-import-pi`,
  `ai-chat-export`, `gptel`, `gptel-chat`, `gptel-chat-open`, `gptel-edit-memory`, `gptel-rewrite`, the pickers and
  both gptel menus in `scm/ai-commands.scm`, which loads after the native startup snapshot, and the browser's
  `gptel-send` and `gptel-abort` in `scm/ai.scm`. They keep their prompts, keys and messages.
  A chat view now opens only in the window its command started from, and not at all if another window was chosen
  while the editor owner answered, and `ai-chat-open` from Scheme takes only a view `%ai-chat-views` listed, not a
  chat id. `gptel-model-select` takes only a model the backend lists (empty still resets to the preset's). A chat
  topic (for `ai-chat` and `gptel-chat`) or pi session name is 1 to 256 characters, a rewrite instruction at most
  4096. A chat started, or an export made, after another window was chosen says where it is. A renamed `*gptel*`
  buffer is no longer a chat buffer.

## 0.15.0

- The Brain dashboard (`M-x brain-status`) is now Scheme (`scm/brain-agenda.scm`): its commands, keys, `?`
  menu, section headings and item lines, which `brain-status-heading` and `brain-status-item-line` lay out
  (a definition that fails or gives no line of text is reported once and the built-in line shown). It keeps
  its keys and messages. A section that could not be read keeps its rows, but they take no change until `g`
  reads it again; killing the dashboard stops its reads. A task change whose answer was lost is no longer
  refetched: as on the agenda, the dashboard takes no change until it is read again, which it does at once.
  A task being changed from the agenda cannot be changed from the dashboard meanwhile, nor the reverse. Its
  state prompt (`t`) now also offers `d` for done.
- The dashboard's `b`, `a` and `n` now save as the rest of Brain does. `b` on a note opens its held-note
  draft; on a task, a buffer of the task's text, which `C-x C-s` saves without the dashboard, refusing when
  Brain's text changed since it was opened. `a` writes a next task in the task draft (`C-c C-c` adds it,
  `C-c C-k` drops it) and `n` a note in its own draft, which its first save creates. A save whose answer was
  lost is never sent again: the next save checks Brain, and a task or note that may have been added is added
  again only after a `y` typed to the question. Each of these can be left with `kill-buffer` (which asks),
  `:q!` or `ZQ`, also after such a save. A task text's save, like a held note's, runs in the foreground: an
  exit or `kill-buffer` typed during it waits for it, and after `C-g` refuses while the write goes on.
- Agent prompt drafts are now Scheme (`scm/agent-prompts.scm`), with the
  same commands and keys. `C-c C-c` pressed in a draft, or `RET` ending a
  quick prompt, still sends at once; a send reached any other way (a
  keyboard macro, a timer, `M-x`, another command or Scheme) now asks
  `y or n` with its destinations first. A send delivers exactly the text
  and destinations you confirmed: if another window edits or retargets
  the draft in between, nothing is sent, the draft keeps every edit, and
  you can send again.
  Compose, load and the destination picker offer only sessions open in
  this frame (transcripts and the session list); they no longer take a
  typed session id, and the destination picker adds one session at a time.
  `R` recalls only from the transcript in the selected window.
- Steering a session is now Scheme (`scm/agent-sessions.scm`): cancel (`c`), mode (`m`), configuration
  (`o`) and the quick prompt (`P`) in a transcript, cancel (`c`) and remove (`D`) in the session list.
  They act on the session shown there, never on a typed session id. A key pressed on that view or row acts
  at once; reached any other way (`M-x`, a macro, a timer, Scheme) each asks `y or n` naming the session,
  and remove always asks `y or n` (it asked for a typed `yes`). If the session was replaced before you
  answer, nothing is sent and Edwin says so. A running turn is listed in `list-jobs`, where `c` cancels it.
- The task draft (`*Task*`: `SPC o`, `a` and `RET` in the agenda), `brain-task-add`, and the agenda's `o`
  and `q` are now Scheme (`scm/brain-agenda.scm`), with the same keys, prompts and messages. A draft whose save
  answer was lost is no longer sent again: the next `C-c C-c` asks Brain whether it has the change (and says it
  was saved, or that the draft is kept on a conflict), and a new task is added again only after a fresh yes to
  a duplicate warning. Such a draft can still be dropped with `C-c C-k`, `kill-buffer`, `:q!` or `ZQ`, and a
  draft whose frame was closed passes to the frame that asks for it.
- When Brain turns out to have a task draft's or held note's earlier save but the draft was edited since, the
  save no longer counts as done: the draft is kept against Brain's new revision and the next save sends the rest.
  A state change from the draft of a repeating task is refused once the agenda shows it has moved on.

## 0.14.0

- The agent session list is now laid out by Scheme (`scm/agent-sessions.scm`):
  redefine its columns, groups, row layout or keys there. Each Edwin client
  has its own list, so showing all exited sessions (`e`, `TAB`) no longer
  changes the list in another client, and point stays on its session
  when a live update moves the row. RET opens only the incarnation the row
  shows; a replaced session opens after `r`. `TAB` toggles only on the
  exited group's heading, and a failing `agent-sessions-point-line` is
  reported while the list still redraws with point on its session.
- Agent transcript folds, `] ]`/`[ [`, the tool-location picker (RET) and
  the diff report (`d`) are now Scheme (`scm/agent-transcript.scm`), with
  the same keys, messages and host-page calls. A fold or move made while
  the transcript is being published starts again on the new text instead
  of landing on the wrong block. A tool shows at most 64 locations and 64
  diffs, and their paths are cut to 256 characters.
- The agenda and open-task list are laid out by Scheme (`brain-agenda-layout` orders them, and
  `brain-agenda-task-line` lays out a task's line, which is kept until the task changes), and their keys `t
  x s d p e :` are Scheme commands. A change now goes to Brain against the revision the row showed when its
  key was pressed, not one the agenda read while the prompt was open; a task that repeats and changed since
  is not closed again. A failed `r`, or a change whose answer was lost, leaves the agenda taking no change
  until it is read again, and a lost change is never sent again. Each window on the agenda keeps its own
  row.

- Agent permission and elicitation answers now take one fresh key press
  (or a trusted click on the echo-area choice) while the request is
  displayed: a digit picks a permission option, `a`/`d`/`c` accepts,
  declines or cancels an elicitation. A Scheme call, an unread key or a
  replayed keyboard macro answers nothing. A session ID given to a steering
  command must be displayed; Edwin no longer picks up whichever incarnation
  the hub now lists. Revive is refused (`v` is gone), and edwind, like
  standalone, sends prompts only to hubs with idempotent delivery.

- `notes-insert-date` now checks that the original view and its accessible
  text still own the insertion after the prompt. Nonexistent local times
  are refused rather than silently shifted across a daylight-saving gap.

- Markdown note capture never replaces an existing note, even an empty
  one or one created by another frame while choosing the template. Note
  IDs are assigned only in whole notes, but visible IDs can be read and
  followed in a narrowed note or Markdown fence. Following an indexed
  ID prefers current, unsaved text, even if it changed during the lookup.

- Brain node commands (`brain-node-find`, `brain-node-insert`,
  `brain-backlinks`, `brain-follow`) are now Scheme. A Brain answer that
  arrives after newer typing, after `C-g` or after its frame closed is
  dropped: it neither changes the candidates nor opens anything, and the
  Brain CLI process behind it is stopped. Opening a note whose projection
  file was removed after Brain named it no longer makes an empty file; it
  says the file is not there.

- Saving a held Brain note whose answer is lost (a timeout or a dropped
  connection after the write was sent) now says the note may have been
  saved, and never sends that write again. The next save reads the note
  first: it confirms the earlier write, says Brain did not take it, or
  shows the other writer's text. A new note whose create answer was lost
  is created again only after a yes to a question warning of a duplicate.
  A held note's unsaved draft can now be discarded like any changed buffer
  (`kill-buffer` with its question, `:q!`, `ZQ`). `brain-new-note` and the
  messages of a held-note save are now Scheme.

## 0.13.2

- Edwind's `list-threads` now opens a private, paged report. Use `[` and
  `]` to page, `RET` to visit your thread's buffer, `d` to reopen its
  debugger, and `i` to interrupt it. Other clients' threads are visible
  but cannot be controlled from the report. Thread and apropos report
  presentation is now in Scheme.

- Inspector pages no longer invoke getters or custom inspection hooks while
  drawing. Press `x` on the warning row to run the operation it describes.
  Large or deeply nested inspections show where traversal stops. Each edwind
  client, including CLI clients, gets its own inspector; navigational calls
  need its display receipt.

## 0.13.1

- `[` and `]` page through long Scheme backtraces. Their layout and prompt
  wording can be customized without giving the layout control of the stop.

## 0.13.0

- The Scheme REPL's commands, prompt, history navigation and source-result
  presentation are now defined in Scheme. `C-g` and `C-c C-c` still interrupt
  the independently scheduled evaluation.
- Debugger controls target the displayed pause, even across a command
  redefinition or a delayed prompt. A checked source visit refuses an edited
  or replaced source instead of jumping to a buffer of the same name.
  Command-line debugger clients also need their own display receipt; a
  thread number no longer grants control over a paused evaluation.

## 0.12.2

- One packaged web console can serve several [proxy-selected path prefixes](embed.md#serve-the-packaged-console-under-a-prefix), each with its own socket, layouts, Browser files and recovery drafts.

## 0.12.1

- Pages embedding Edwin can observe a frame's selected buffer immediately
  and read the daemon process list without opening a buffer. A private page
  can opt into checked browser-file saves without enabling draft recovery.
  See the [embedding interface](embed.md#embedding-the-full-browser-runtime).

## 0.12.0

- `M-x project-find-regexp-editable` opens editable search results for local
  and SSH projects. In a results buffer, `C-c C-p` starts editing and
  `C-c C-c` asks before applying. Deleting a result row leaves its source
  line alone. A stale source is named and nothing is applied.
- Applying grep edits never saves a file. The question counts the files Edwin
  will visit in the background. Above 100 unopened files, it asks before
  reading those files again. All changed buffers stay unsaved and undo
  together from any participant. Use the ordinary save commands when ready.
- Save, revert, rename and close keep the buffer and window where the command
  started. A confirmation applies once, to the change shown: queued keys cannot
  answer it, and changing the file or replacing the buffer invalidates it.
  Close now asks before discarding an unnamed draft and asks again if the
  backing file changes during the question. Typing `:q!` or `ZQ` explicitly
  discards; a macro or Scheme call cannot substitute for those keystrokes.
- Saving a copy to an attached server no longer shows the replacement to
  other editors before the save succeeds. Undo during a local save leaves
  the buffer dirty if its text differs from the revision written. Renaming
  a visited file carries its recovery draft to the new path.

## 0.11.0

- Git status shows files in pages; `+` loads more. Status, log and blame
  refuse to replace a buffer created for another purpose. Refresh before
  acting on a file that has been replaced, or staging a hunk after another
  program has changed the index. Staging or unstaging one hunk updates the
  selected file without rescanning the repository. `g r` refreshes the whole view.
  If another writer changes the index just after installation, Edwin reports
  the successful edit and asks you to refresh. A truncated TODO list also
  asks for a refresh if staging changes which files belong to it.
  Git status and blame show their rows while the final freshness check runs.
  Until it passes, row commands refuse. If it fails, the mode line marks the
  view stale; `g r` reads it again.
  Git blame reads ordinary files through the checked native reader; it refuses
  binary files and text whose bytes cannot be sent to Git unchanged as UTF-8.
  Git log pages keep their original branch and tag labels even when refs move.
  File names are escaped in rows and confirmations. A file comparison refuses
  an out-of-date, unmodified buffer rather than showing its old text as current.
  Git views do not run configured filters, hooks or external diff programs.
  Staging that would need an external filter is refused rather than installing
  unfiltered content. Separate commit and transport commands retain their grants.
  Staging or unstaging a hunk or Visual selection now asks about that file;
  type `y` after the question appears. Leaving the selected row or changing
  the Visual range invalidates that answer, even if you return to it.
  The file and section commands are unchanged.
  Git and JJ comparisons open in the frame that requested them. Moving to a
  different row or replacing its file while the comparison is opening does
  not redirect it. A same-named buffer is not reused as a comparison pane.
  If the Git index entry or the JJ operation changes while its comparison is
  opening, Edwin keeps the original tab and asks you to refresh. A comparison
  pane that no longer serves its original role cannot transfer changes.
  `diff-file-index` and `diff-file-revision` now require a file in the issuing
  repository. Outside version control, `diff-file-conflict` still compares local
  markers without starting a process, for files in the issuing directory tree.
- Opening a Jujutsu log no longer snapshots the working copy. The log shows
  the last recorded JJ operation; run `jj status` to record working-copy edits,
  then refresh. A row whose commit or operation changed cannot authorize a write.
- Compilation checks diagnostic files without blocking input on disk metadata.
  Closing or rerunning the compilation cancels outstanding checks. `next-error`
  names the file and refuses the jump if its identity changed since Edwin read
  the diagnostic page. Plain compiler output cannot identify an earlier version.

## 0.10.1

- Language-server edits publish together or not at all, including edits made
  by change hooks. Undo in any affected buffer takes back the whole change;
  if another buffer has moved on, Edwin names it and changes nothing.
  Edits remain unsaved. A server command requires an answer typed after the
  confirmation appears; typeahead cannot authorize it.
- `compile` and `recompile` leave the previous run and its diagnostics in
  place on preparation refusal. When replacing a running build, Edwin waits
  for its process group to release the workspace before running the new command.
  Rerun uses the original project's directory, not a replacement at that name.
  Live replacement on macOS uses the system `/usr/bin/perl` as a launch
  helper; if it is unavailable, the old build is left running.
  `M-g n` and `M-g p` keep a separate error list and position in each frame.
  A diagnostic with an unresolved `..` component is not visited: following
  symlinks can make its target differ from the lexically shortened path.
  Visits to unopened files require a bounded reader that verifies the file
  it actually opened.
- `list-jobs` shows 16 jobs at a time. Use `]` and `[` to turn the page,
  `g` to refresh, `RET` for the selected job's output and `c` to cancel it.
  Opening the report does not fetch job output.
- Undo-tree navigation reads one page of nodes at a time. `buffer-history`
  still previews a single retained version; closing the view cancels a
  pending inspection without touching the source or a sibling frame's report.
  `R` acts only on a version under point. `C-g` cancels a restore waiting for
  the shared buffer; if the write has begun, Edwin reports its outcome.
  Update edwind as well as the frame for shared journal restore; an older
  inspection-capable daemon still supports browsing.

## 0.10.0

- **Page through language-server references.** `g r` and `M-?` show one
  page in `*xref*`; `C-c C-l` shows the next, `RET` visits a result, and
  `M-,` returns to the origin. Definition and reference replies are discarded
  if their source changes or a code fence is closed and reopened.
  A reference or Flymake list never takes over a user buffer with the same
  name. A changed destination must be selected from a fresh report. Malformed
  ranges and incomplete location links are not visited. Definition lookup also
  works on verified, unmodified files with servers that read from disk.
- **Language-server lists follow the document you asked about.** `consult-imenu`
  and `consult-eglot-symbols` read symbols in bounded pages. An old hover or
  signature cannot replace the echo after its source is edited or reopened.
  Flymake buffer and project lists show one page at a time (`C-c C-l` for
  more). From the source, `flymake-goto-next-error` and `flymake-goto-prev-error`
  step between diagnostics without opening a list.

- Live `edwind --export` no longer rolls back an in-progress journal append.
  A second daemon cannot take over a running daemon's buffer journals.

- **Brain daily journal.** `SPC n r d t` opens today's private Markdown entry,
  ready to type. Browsing an empty day creates nothing until you save text.
  Notes and tasks made from private journal selections inherit their hiding
  tags. If a day has multiple visible entries, the mode line says so.
  `SPC n j j` still opens the separate file journal.

- **Dired and project search.** In Dired, `]` shows the next page of names
  and `[` goes back. `SPC p g` offers **More matches…** and **Previous matches…**
  in its match picker. Refresh keeps the current Dired row and marks on unchanged
  files. Filtering a listing excludes hidden flags from `x`. Refresh or search
  again if a selected file was replaced.
  Before a batch copy or rename, Dired checks all destinations. If a later
  operation fails, it stops and names the changes already made. Switching
  frames while a listing loads no longer cancels it or sends the reply to
  the newly selected frame.
  Dired refuses operations a backend cannot check. The macOS and Windows desktop
  support checked visits, rename and regular-file copy, but not checked deletion or
  recursive/link copy. Non-Linux edwind supports checked regular-file visits,
  not directory-relative mutations.

## 0.9.0

- **Edit live excerpt lists.** Grep hits and reading lists are editable, including
  eligible shared sources in an attached frame. Edit within one excerpt; repeated
  hits update together. Copy and select across hits, but edits cannot cross a
  separator or touch hidden source text. Undo and redo act on the source at point
  and refuse a change that reaches hidden text. `RET` visits the source.
- In an excerpt list, `C-c C-s` saves the whole source at point, including hidden
  changes. `C-x C-s` asks about dirty sources in display order: `y` saves, `n` skips,
  `!` saves the rest, and `q` stops. A conflict stops the remaining saves, not
  earlier writes. Closing the list does not save. At a shared boundary,
  `excerpt-list-focus-left` and `excerpt-list-focus-right` choose which hit to edit.
- **Search a source as live excerpts.** `M-x search-open-live-excerpts` finds literal
  text within the accessible part of the current source. `C-c C-l` advances to the
  next page of up to 80 matches. If the source changes, rerun from the source.
  Incremental search, `occur`, and `highlight-all` work in a displayed list.
  Visit the source for bulk replacement, modifying `:global`/`:vglobal`, or
  interactive Visual-block insert, append, or change.
- **Preview tangles without running code or writing files.** Use `C-c C-v p` in
  Markdown or `M-x babel-tangle-preview` for a literal Markdown or Org target.
  Edit a unique literal to change the note; generated text and repeated
  expansions are read-only. `RET` visits the origin. Visit all named targets
  first for a file-backed note. Ambiguous destinations and oversized previews
  are refused; tangle export refuses remote and shell-style target spellings.
  See [Runnable blocks](markdown.md#runnable-blocks).
- **Shared editing refuses stale targets.** A shared excerpt edit needs a
  connected, up-to-date frame. It will not retry at another location, and queued
  keys do not fall through to prose if an excerpt disappears. Copy refused text
  from `*Refused shared input*`. `C-g` stops waiting; check the source before
  retrying if you did not get a result. Visit the source to undo intervening
  shared edits.
- **Safer saves.** Local saves detect disk changes even if the file’s size and
  timestamp match. A new dangling link is refused; a file that became read-only
  needs fresh approval before replacement. Edits from `after-save-hook` remain
  unsaved and can be undone back to the written version without losing earlier
  undo history, even if the hook failed. An uncertain shared write can leave
  the affected buffer read-only with a recovery message.
- **Confirmations and conflicts.** Save, list-save, overwrite and export prompts
  accept only an answer typed in the prompting frame after the prompt appears;
  a keyboard macro, typeahead or replayed key cannot answer them. A save that
  meets a change on disk offers diff, revert or overwrite of the version you
  reviewed. Tangle export in a served or attached frame lists its targets and
  asks first. A save whose bookkeeping failed after the file was written says
  "written; reconciliation required" instead of reporting success.
- **Search and replace.** `M-%` runs `query-replace`; it and `replace-string` honor
  an active region. Query replace uses `y n ! . q ^`; Vim `:s///c` uses `y n a l q`.
  `q` keeps choices made so far; `C-g` drops them. Replacements undo together.
  In incremental search, `M-r` toggles regexp, `M-c` toggles case sensitivity,
  and `M-p`/`M-n` recall searches. `M-x occur` lists up to 1,000 matching lines;
  `M-x highlight-all` marks up to 3,000 matches in this window (empty input
  clears them). Complex regexps can time out, be refused over large ranges,
  or have no live preview.
- **Ex and Visual edits.** `:global` and `:vglobal` match within lines and apply
  supported edits as one undo step; nested commands that cannot safely do so
  refuse. Visual-block `$` reaches each row’s end. Block edits keep whole
  characters; a refused delete or put leaves text, selection, and registers
  alone and does not change the clipboard.
- **Indent, fill, and transpose.** `M-x indent-rigidly` and `dedent-region` shift
  margins; Evil `>` and `<` use the selected edge in a block. `=` refuses if it
  cannot compute indentation. `fill-region`, `gq`, and `gw` reflow text without
  merging list items or code and comments; `gw` keeps point. `fill-prefix`
  supplies a repeated leader for fill and auto-fill. `M-t` transposes words;
  `C-x C-t` transposes lines. Case changes use full Unicode mappings.
- **Navigation.** Avy and screen-wide Snipe use visible, unfolded text in the
  selected window. Waiting finds, jump labels, and operators cancel when their
  target changes and do not steal the next key. Evil jump lists are per window.
  Repeat `C-SPC` to deactivate the mark; `C-u C-SPC` pops the buffer’s mark ring.
  `M-;` and `gc` refuse a toggle that would leave unmatched comment delimiters.
- **Fields and wrapped rows.** `C-a`/`C-e` honor fields and visual-line mode.
  A second `C-a` at a field edge reaches the line start. `C-n`/`C-p` and Evil
  `j`/`k` keep a display column per window; `gj`/`gk` always use screen rows.
  Under an operator, `j`/`k` stay linewise. `C-v`/`M-v` keep point if it is still
  visible; a count on Evil `C-d`/`C-u` sets that window’s half-page amount.
  Scrolling counts text rows, not individual rows inside an inline image.
- **Window history.** Winner undo and redo restore the selected window, point
  and wrapped scroll position together. If a dedicated pane or stale layout
  prevents the restore, neither direction of history advances.
- **Saved layouts and sessions.** Restore never opens a file. It restores panes
  for buffers that are already open, names the panes it skipped (missing buffers
  or insufficient room), and keeps your current layout if nothing fits.
  Quitting after a failed session restore preserves the saved session. Winner
  and tab undo refuse layouts that no longer fit without consuming history.
- **Brain and agent drafts.** A late reply cannot take over another pane.
  Retrying window cleanup does not resend a submitted draft. Quitting an
  agenda popup leaves subsequent edits to the other panes alone.
- The served browser editor includes kill, yank, and the quick calculator.
- **Personal init.** On standalone desktop and terminal starts, Jujutsu and
  side-by-side diff commands are available before your init runs. If you bound
  `evil-next-visual-line` or `evil-previous-visual-line` yourself, those commands
  now always use screen rows; use `evil-next-line` or `evil-previous-line` to
  honor `evil-respect-visual-line-mode`. Remove copied definitions that call
  `evil--visual-line-move`. Replace calls to `syntax-indent-region` with
  `(indent-region beg end)` for the buffer’s indentation rules.

## 0.8.0

- A Markdown code block is edited in its own language, inline or in a focused excerpt
  (`M-x markdown-edit-code-body`): its major mode, indentation, comments and keys apply
  to the body only. A language server attaches to the block for diagnostics, hover,
  completion, definition and references, and its edits (completion, rename within the
  block, formatting, code actions) are applied through one checked writer that keeps
  quote prefixes and line endings and refuses anything that reaches outside the block.
- `C-c C-l` in a finished `*grep*` opens the hits as a read-only list of live excerpts
  from the source files; `RET` visits the place. `M-x excerpt-list-add-region` and
  `M-x excerpt-list-open` collect selections across buffers into one list.
- More of the editor is written in its own Scheme: themes, Lisp motions, registers and
  marks, snippet expansion, help (`C-h k`, `C-h f`, where-is, apropos), buffer lists,
  Lispy edits, Markdown lists, Evil text objects, window commands, multiple cursors and
  table alignment. [scheme-moves.md](scheme-moves.md) has what remains in TypeScript.
- Snippets from a language server keep mirrored fields and the final cursor position;
  an item with snippet syntax Edwin does not support cannot be accepted.
- The general code-action menu no longer hides actions behind a kind filter.
- Tests that failed under load are deterministic.

## 0.7.0

- `*scratch*` starts empty in Markdown mode, ready for notes. `initial-major-mode` and
  `initial-scratch-message` change that; the old help is under Keys → Getting started and
  `M-x edwin-getting-started`. Markdown mode now loads on first use.
- More of the editor is written in its own Scheme: the Markdown outline commands, the
  buffer, file, `M-x`, recent-file, bookmark, project, line and imenu pickers, the command
  palette, region case, `fill-paragraph`, line joining, window cycling, Ex `:sort`, `:move`
  and `:copy`, and the quick calculator. [scheme-speed.md](scheme-speed.md) has the timings and
  [scheme-moves.md](scheme-moves.md) what remains in TypeScript.
- `syntax-rules` macros are hygienic.
- notmuch: `C-c TAB` completes a mail address in a draft; `notmuch-address-lookup` and
  `notmuch-address-refresh`; options `notmuch-address-query` and `notmuch-address-sent-query`.
- Pickers refuse a candidate that vanished while they were open, and `C-g` during a slow
  listing no longer opens the picker afterwards.
- [Edwin Scheme's language contract](scheme-standard.md) and its portable test suite cover both evaluators, including sequence ranges, shared and circular output, structural hash keys, and the remaining R7RS differences.
- `M-x markdown-select-code-body` selects a closed code fence's raw body without the final separator. `M-x markdown-edit-code-body` opens it in a second window. The excerpt has no file: saving writes the whole note, and undo refuses changes outside the excerpt. Use `M-x excerpt-visit-source` to work in the note instead. Shared notes are view-only here.
  A reload, a replacement replica, or loss of the original delimiter tokens or fence pattern makes the excerpt unavailable. Reopen the block from the note. Saved layouts and bookmarks do not reopen an excerpt by its buffer name.
  In a recognized language fence, TAB, comment commands, electric pairs and syntax motions use the language of that block. Ordinary motion, heading selection and Babel commands still use the note. The focused excerpt hides the list, quote or indentation prefix; editing a code line preserves the container in the saved note.

## 0.6.2

- Installed Edwin can `(require 'notmuch)`. The optional GPL mail reader ships as a
  separate Scheme file with its LICENSE, not in Edwin's MIT core.
- Mail searches, threads and editable drafts work in attached frames. The daemon owns
  the buffers; its same-host process hub runs notmuch and the configured sendmail. Standalone
  desktop uses local processes. `C-g` cancels a search in either mode. Attached row commands
  use the calling frame's selection; if the listing has changed, select the row again.
- Sending is off until `notmuch-sendmail-command` is set. The confirmation prompt includes
  all envelope recipients. Changing or disabling the reviewed transport cancels the send;
  a transport killed by a signal leaves the draft locked with delivery unknown.
- Other daemon clients cannot obtain the sendmail input handle through the process list.
  Edwind saves attachments relative to a pinned directory on Linux.

## 0.6.1

- Dired is a Scheme mode. Inspect its commands with `procedure-source` and redefine one with
  `edwinclient -e`; the next key in an already open listing uses the new definition.
- Dired and `find-file` on a directory finish on the calling Scheme thread when it can wait.
  From a synchronous command, hook or frame timer they run between commands instead, return
  an unspecified value, and report errors in the echo area. `call-interactively` likewise
  defers a cooperative command when the caller cannot wait.
- Ordinary direct Scheme uses the synchronous compiler again. The regression gate compares
  key dispatch and plain evaluation in both modes against 0.5.5, including `call/cc` with
  `dynamic-wind`, on elapsed and evaluator-thread CPU time.
- `C-g` interrupts a frame command during a cooperative I/O wait without waiting for the
  result. A command that catches `command-interrupted` can be interrupted again. Quits
  received during its unwind stay queued; cleanup is not cut short.
- A followed Dired listing waits for an open minibuffer prompt to finish before
  applying a directory refresh.

## 0.6.0

- Scheme views can style text, attach data to ranges and fold lines. Folds belong to the image that creates them; daemon folds do not appear in attached frames.
- Scheme commands can stream process output and act on completion without waiting in the command loop. Killing the launch buffer does not cancel an edwind process future or drop its output callbacks.
- Inspect Scheme command bodies with `procedure-source` and redefine them on attached frames.
- In browser and desktop frames, press `C-g` to interrupt a running Scheme command. Ordinary generator-mode commands use their compiled bodies, not the live debugger. `command-interrupted` is a catchable `quit`, not an `error`. Direct-mode headless commands have a watchdog, not interactive interruption.
- Frame timers run between commands, with their own undo groups. A yielding command is not atomic: it can see peer edits and immediate host callbacks. See [timers and shared buffers](threads.md#timers-and-shared-buffers) for the undo and position limits.

- Brain agendas, task edits, and the dashboard show Brain 0.15's UTC task
  references (`task:20261201-151207`) and still work with legacy numeric references.
- On Unix, a subprocess starting in the background no longer keeps the managed
  module store locked after a write finishes.
- Standalone [agent hub sessions](standalone.md#agent-hub-sessions) list and follow
  transcripts, answer permissions, and stop sessions without edwind. Prompt
  delivery uses a restart-safe outbox and requires hub idempotency receipts.
- Desktop windows no longer replay held keys when gaining focus. A press queued
  behind the focus event is applied once, in order.
- `SPC p f` streams cancellable project files on desktop, in the browser, and on
  attached frames. Bounded inventories skip dependency directories and symlink
  loops, report when results are capped, and no longer probe for a project on
  the editor thread.
- [Browser files](standalone.md#browser-files) now save and recover unsaved edits
  without a daemon. The browser can also open granted device files or import
  and download copies.
- [Markdown](markdown.md) is Edwin's only structured note format. Outline editing,
  note links, tasks, Babel, and saved chats use Markdown.
- Standalone Edwin indexes the local Markdown corpus for backlinks, unlinked
  mentions, wiki completion, reference lookup, grep and tasks. Unsaved edits
  take precedence over the saved files.
- Frames without a notes index point to standalone desktop Edwin for unlinked
  mentions rather than asking the user to start a daemon.
- On Linux and in the terminal-only macOS build, standalone Edwin runs
  persistent processes in native PTYs and shows them in `list-processes`.
  `call-process :size` selects a sized PTY.
- Standalone Edwin offers to recover unsaved local file edits on restart after
  a crash. Saving the recovered buffer removes its journal.
- Standalone `buffer-history` retains local file edits by version, time and writer.
  Non-overlapping disk changes merge into dirty text buffers as undoable disk edits.
- Persistent anchors follow edits and external file changes in standalone Edwin.
- Standalone notes support the board's node, link, card, review, task and
  journal endpoints, plus note append and fill.
- Standalone Scheme supports origin-pinned `http-request` and credential
  inspection. Model usage persists across launches, and running requests are inspectable.
- Standalone Scheme definitions are journaled and replayed; image commands can
  checkpoint, roll back, relaunch Edwin or save the local image to `init.scm`.
- `SPC o` and `M-x brain-task-add` use the local `brain` CLI in standalone
  Edwin. No daemon is needed for capture, agenda, open tasks or Brain search.
- A visible standalone Brain agenda follows external changes. Open tasks page
  directly through Brain, and reviewed AI memory and saved-note projection can run locally.
- Standalone desktop Edwin runs Markdown Babel blocks locally after
  confirmation and can tangle them to reviewed files. Shared notes still use
  edwind's Babel and process hub.
- [Inline widgets](widgets.md) edit their source literals, and Scheme blocks can
  display pictures and animate while visible.
- Standalone `edwin` and `edwin -g` run [AI chat, scoped agent turns](ai-sessions.md)
  and [inline completion](ai-completion.md) in process. Attached frames keep
  using edwind. Both use the same [model settings and credentials](ai-backends.md)
  and the same disclosure and review rules.
- [Share a buffer as an offline HTML file](embed.md) or mount Edwin in a page.
  Shared Markdown can run Scheme offline, with inline widgets, live reruns and
  animated drawings.
- The [web console](touch.md) has a touch command bar above the on-screen
  keyboard, editor gestures, and tappable command and completion lists.
- Opt in to [Strudel](strudel.md) to play Markdown music fences in the browser,
  including live slider edits. Edwin does not distribute the Strudel library.

- Standalone and attached GPTel and pi check file disclosure through the same
  policy as AI chat. Approvals belong to the initiating frame. Model-supplied
  Scheme is hidden by default; enabling it requires full-code review per call.
- ACP launches bind the reviewed executable and directory. Explicit exports
  omit Scheme-generated prompts, and approved rewrites wait for the journal.

- Plain AI chat keeps a local session log on the editor owner. Both owners
  can import finished text from their saved pi sessions without changing the original.
- `M-x ai-agent` runs scoped local tools in Scheme. Review edits and opt-in
  Brain operations with `M-x ai-review-tool`. See [the worked examples](ai-tools.md).
- Edwin can [preview local inline fills](ai-completion.md) before
  existing text. Accept a word, a line, or the rest; automatic suggestions are
  opt-in and Corfu keeps its keys.
- Standalone and attached Linux desktop Edwin can [use a reviewed ACP agent in the same AI chat](ai-external.md).
  Standalone talks directly to the peer. Switching drivers keeps the transcript without replaying it.

## 0.1.8

- Language servers, tree-sitter and editable project search.
- Git and Jujutsu views, side-by-side diffs and three-pane conflict resolution.
- Live Scheme tools, ligatures and inline images.

## 0.1.7

- SSH saves work on filesystems without extended attributes.
- Package builds work on those filesystems too.

## 0.1.6

- Open non-UTF-8 and SSH files; open directories from the command line.
- Fuzzy palette, a start screen, tabs and saved layouts.
- Undo history, multiple cursors and installable modules.
