# Claude & ChatGPT for Overleaf

A Chrome side panel that puts Claude and ChatGPT next to the Overleaf editor.
Ask about the open file or a selection, compare suggested edits with the
original text, and choose which changes to apply in the editor.

It has no API keys and no server of its own. Requests go to the Claude Code
and Codex command line tools already installed on your computer, under your
own logins.

This is an independent project. It is not affiliated with Overleaf, Anthropic
or OpenAI.

## What it does

- **Ask about the file.** The open file goes along with each question, with
  line numbers, so answers can point at lines.
- **Rewrite a selection.** Select text and choose Improve writing, Fix
  grammar, Shorten, Academic tone or Fix LaTeX, or type your own request. The
  reply shows the change word by word. Replace selection writes it into the
  editor, where Overleaf's own undo takes it back.
- **Apply a list of exact edits.** Paste a list of numbered REPLACE / WITH
  blocks and the panel checks each one against the open file, shows what it
  found, and makes the replacements exactly as written, in one undo step. No
  model is involved. See [Edit lists](#edit-lists).
- **Explain compile errors.** Reads the messages from Overleaf's logs, errors
  first, and explains what to change.
- **Review file, Check LaTeX, Summarize** when nothing is selected.
- **Two assistants.** Switch between Claude and ChatGPT at the top, and pick
  the model and reasoning effort under the message box.
- **Standing instructions** in Settings are added to every request, for
  example "Use British spelling".

## Install

You need Node 20 or newer, Chrome (or another Chromium browser), and at least
one of the two command line tools, signed in:

- `claude` ([Claude Code](https://claude.com/claude-code)) for the Claude option
- `codex` ([Codex](https://developers.openai.com/codex)) for the ChatGPT option

Then:

1. Register the bridge, from this folder:

   ```sh
   node bridge/install.js
   ```

2. Open `chrome://extensions`, turn on **Developer mode**, click **Load
   unpacked** and choose the `extension` folder.
3. Open a project on overleaf.com and click the extension's toolbar button
   (or press Cmd+Shift+Y on a Mac, Ctrl+Shift+Y elsewhere).

The installer copies the bridge to a folder of its own (on a Mac,
`~/Library/Application Support/overleaf-assistant`) and adds one small file,
`com.overleaf_assistant.bridge.json`, to the `NativeMessagingHosts` folder of
each Chromium browser that has been started on this computer. That file is
what lets the extension, and only it, start the bridge. The installer prints
every file it registered. `node bridge/install.js --help` lists its options
and changes nothing; an option it does not know stops it before anything is
written. To choose the browser folder yourself, use
`--no-browsers --dir <NativeMessagingHosts folder>`.

Run `node bridge/install.js` again after updating this project or changing
Node versions. The installer supports macOS and Linux.

To remove everything the installer wrote, run `node bridge/uninstall.js`, then
remove the extension at `chrome://extensions`.

### A self-hosted Overleaf

Open Settings in the panel, add the site's address under **Other Overleaf
sites** and click **Allow these sites**. Chrome asks you to confirm each one.
Both `https://` and `http://` addresses work. An address without either is
taken to be `https://`.

## How it works

```
Overleaf tab  <-- chrome.scripting -->  side panel  <-- native messaging -->  bridge  -->  claude / codex
(editor)                                 (extension)                          (Node)       (your logins)
```

- **The panel** (`extension/`) is an ordinary extension page. To read the
  editor it runs one small function in the Overleaf tab
  (`extension/lib/page.js`), which finds the CodeMirror editor and returns the
  file, the selection and the compile messages. The same function applies
  edits. There are no content scripts and nothing is injected until the panel
  asks.
- **The bridge** (`bridge/`) is a Chrome native messaging host. Chrome starts
  it when the panel opens and stops it when the panel closes. It listens on no
  port. Only this extension's id is allowed to connect.
- The installer copies the bridge to
  `~/Library/Application Support/overleaf-assistant` (`~/.config/overleaf-assistant`
  on Linux), so it keeps working if this folder moves.

## What a model can and cannot do

Text from your document reaches the model, and co-authors or pasted sources
can put text there that reads like an instruction. The bridge is built so that
following such an instruction gets a model nowhere:

- Claude Code runs with every tool, MCP server, plugin, hook and slash command
  switched off (`--tools ""`, `--safe-mode`, `--strict-mcp-config`), with its
  own short instructions in place of the usual ones, and without saving the
  session. It reports its tool list when it starts, and the bridge stops the
  request if that list is not empty.
- Codex has no switch for an empty tool list, so it is held by two separate
  barriers, and either one is enough:
  - A permission profile, enforced by Codex's own sandbox on everything a tool
    does. Under it only system folders can be read. Your home folder, Codex's
    own login file and the temporary folders are out of reach, nothing can be
    written, and there is no network. Codex's ordinary read-only sandbox is
    not enough here, because it lets a tool read every file on the computer.
    If a version of Codex does not understand the profile, it refuses to
    start (`--strict-config`) and the panel says so.
  - The features that carry out tool calls (shell, patch, web search, plugins,
    agents) are switched off, so a call fails before it does anything.
  It also runs without your `config.toml`.
- Asking Codex for that profile is not the same as getting it. Codex settings
  managed by an organisation can put a weaker profile in its place, and Codex
  then carries on with only a warning. So before every ChatGPT request the
  bridge runs a harmless command in Codex's own sandbox, with managed settings
  applied, that tries to read a temporary file, read a file next to the
  assistant's settings, open your home folder, create a file in both places
  and connect to a port on this computer. Codex is used only if every one of
  those attempts is refused. Three things keep a pass from meaning less than
  it says:
  - The command is first run outside the sandbox, where every attempt has to
    get through. An attempt that cannot succeed there proves nothing by
    failing in the sandbox.
  - Inside, a failure counts only if it is a refusal (the shell saying
    "Operation not permitted" or the like). An attempt that fails some other
    way, a program that will not start, a missing report line, or a sandbox
    that ends in an error all count against using Codex. The command uses the
    shell's own redirections and programs named by full path, so it does not
    depend on `PATH` or any other variable Codex sets for what it runs.
  - It runs in the sandbox twice: as Codex is set up for you, and with an
    empty Codex home, which leaves your `config.toml` out the way a request
    does. Both have to pass.

  One case is seen by neither run. The second run is not signed in, so it
  does not receive settings delivered through a Codex account; only the first
  run does. If such settings weaken the profile, and your own `config.toml`
  happens to hide that from the first run, both runs pass although a request
  would not be confined. Closing this would mean copying your Codex sign-in
  into the empty home, which the bridge does not do. In that case the only
  safeguard left is Codex's own notice, described below.

  If the check does not pass, the panel says what Codex could have done, or
  what could not be told, and does not use it. The check takes about a
  quarter of a second, calls no model, and needs `bash` or `curl`, which
  macOS has.
- Both start in an empty temporary folder.
- If a tool call shows up in the output anyway, or a notice from Codex that a
  managed setting replaced one of these restrictions, the bridge stops the
  request and kills the process. Codex does not print every call it attempts,
  so watching for tool calls is an extra check and nothing relies on it. The
  notice is different: in the one case above that the check before a request
  cannot see, stopping on that notice is all there is, and it depends on
  Codex printing it.
- When the panel closes, every process the bridge started is killed: a tool
  that had already answered or was slow to stop, and the short commands that
  ask Codex about itself.
- Document text is wrapped in tags that carry a random marker made for that
  one request, and the instructions say that only the request block is to be
  followed.
- To change the editor, click **Replace selection**, **Insert at cursor** or
  **Make N replacements** for an [edit list](#edit-lists).
  Before replacing a selection, the panel checks the project, Overleaf's
  file ID and the [original passage](#how-an-edit-finds-its-place). This
  keeps edits out of files with the same name in another folder.

`node scripts/live-check.js` tests all of this against the real tools. It asks
each model outright to read a file, and for Codex repeats that with its tools
left switched on, once under the profile and once without it as a control. It
also runs the bridge's own check: that must pass under the assistant's
profile, and must fail, naming what is open, under each of Codex's built-in
weaker profiles (read-only, workspace, full access), also when a Codex config
takes `PATH` away from the commands Codex starts. The weaker profiles stand in
for what managed settings would put in the profile's place. Real managed
settings need administrator rights to install and were not tried. This was
checked on macOS with Codex 0.166. On Linux the same profile is enforced by
Codex's Linux sandbox, which was not tested here.

## Edit lists

Some changes are already decided, word for word: a copy editor's list, or the
outcome of a review. There is nothing to ask a model about those. Paste the
list into the message box and send it:

```
[01]
REPLACE
The results shows promise.
WITH
The results show promise.
END

[02]
REPLACE
\begin{document}
WITH
\begin{document}
\setlength{\emergencystretch}{3em}
END
```

A block is a number in square brackets, the word REPLACE, the text as it is in
the file, the word WITH, the new text, and the word END. Each marker stands on
a line of its own at the left margin. Both texts may run over several lines,
and are taken as they stand, spacing and line breaks included. Lines outside
the blocks, such as instructions above the list, are ignored. A line that is
only a number in brackets, or only one of the three marker words, always
counts as a marker, so the texts themselves cannot contain such a line.

A message like this is not sent anywhere. The panel checks every edit against
the open file and shows what it found:

| Shown as | Meaning |
| --- | --- |
| Ready | The text is in the file exactly once and will be replaced. |
| Already in the file | The new text is there already, so there is nothing to do. |
| Not found | The text is not in the file as written. |
| Found 3 times | It is there more than once, so it is not clear which is meant. |
| Overlaps another edit | Two edits in the list claim the same stretch of text. |

Click a row to see its change. **Make N replacements** makes the ready ones
together, so that a single undo in the editor takes all of them back. The
others are left alone and listed by number.

Text is compared exactly. An edit whose text differs from the file by one
space is Not found; nothing is matched approximately. If the file changes
between the check and the click, so that any of the ready edits can no longer
be made, none is made and the list is checked again for you to look over.
After the change the panel reads the whole file once more, and reports the
replacements as made only if it reads exactly as it did before with those
replacements in it and nothing else different.

A list is applied to the file that is open, whatever file its instructions
name, so open the right file first. A list that is not well formed (a block
without its END, a marker where none belongs, a number used twice) is not
applied, not even the blocks that look right: once a block is not closed it
is no longer certain where any later text begins and ends. The panel says
which block is wrong and leaves the list in the box.

## How an edit finds its place

Between your request and your click on Replace selection the file can change:
you keep typing, and so may a co-author. Text alone cannot say where the
selected passage went. A file can hold the same words with the same words
around them more than once, as in the rows of a table, and when a row above
is removed, or the selected one is rewritten, the others look exactly like it.

So the panel does not search for the text. When you ask about a selection,
the page starts following that passage through the editor's own record of
every change (CodeMirror's transactions, which cover a co-author's changes as
well as yours). Replace selection changes the place the passage is at now,
and only if it still reads as it did.

That record lives in the page. It is lost when the page is reloaded or
another file is opened in between. The edit is then applied only if the file
is exactly as it was when you asked, character for character. If it is not,
nothing is replaced, and you can select the text and ask again, or use Copy.
An edit is likewise refused when the selected text itself was changed.

What leaves your computer: the open file (or the part around your cursor for
very long files), the selection, compile messages when you ask about them, and
the chat so far. They go to Anthropic or OpenAI through the command line
tools, under the terms of your own account. Turn off **Send the open file with
each request** in Settings, or click the file name above the message box, to
send only what you select. While it is off, Review file, Check LaTeX and
Summarize are unavailable, because they need the whole file.

Chats are kept per project until the browser closes. Settings are kept in the
browser.

## Limits

- Only the file open in the editor is read. Other files of the project are
  not.
- ChatGPT answers arrive in one piece, because Codex does not stream partial
  text in this mode. Claude answers stream.
- Reading the editor depends on Overleaf's page structure. If Overleaf changes
  it, the panel reports that no file is open, and `extension/lib/page.js` is
  the file to update.
- Following a passage depends on the editor applying its changes through
  `view.update`, which overleaf.com does at the time of writing. If that
  stops, edits are refused once the file has changed, never misplaced.
- With Codex settings managed by an organisation that do not allow the
  assistant's permission profile, ChatGPT cannot be used through the
  assistant. Claude is not affected.
- The check that Codex is confined cannot see one combination: Codex settings
  delivered through an account that weaken the profile, together with a
  `config.toml` of your own that hides this. It is described under "What a
  model can and cannot do".
- Each request starts a fresh command line process, so the first words take a
  second or two.

## Development

```sh
npm test                    # unit tests, and the bridge against stand-in tools
node scripts/live-check.js  # real requests to each assistant, including the file-read checks
cd e2e && npm install && node run.js   # the extension in a real Chrome
```

The browser test loads the extension into Chrome, opens a stand-in project
page with a real CodeMirror editor (both the current version and an older one,
which is what overleaf.com uses at the time of writing), and drives the panel
through chat, edits, edit lists, stop and the setup states. Chrome starts the
real bridge.
Only the two command line tools are replaced, so no model is called. The test
gives the extension access to the stand-in site in its manifest, because a
script cannot press Allow in Chrome's permission dialog. One step loads the
extension exactly as shipped to check that Chrome does offer that dialog.

| Folder | Contents |
| --- | --- |
| `extension/panel` | The panel: markup, styles and interface logic |
| `extension/lib` | Reading and changing the editor, edit lists, building prompts, Markdown, diff, the bridge client |
| `bridge` | The native messaging host, its installer and uninstaller |
| `test` | Unit tests and the stand-in command line tool |
| `e2e` | The real-browser test and its stand-in Overleaf page |
| `scripts` | The live check and the icon generator |
