# HiveVibe Code

## Install and update

Download `HiveVibe-Code.zip` from [Releases](https://github.com/wim-web/tncode/releases), unzip it and move `HiveVibe Code.app` to a writable Applications folder. Your workspace lives in `~/.hvc`.

If you have a release with the old bundle ID `dev.hivevibe.code`, quit the app and replace it manually once to switch to `com.hivevibe.code`. The old updater only accepts the old ID. Your workspace stays in `~/.hvc`.

Use the update button at the bottom of the sidebar or **Settings → About → Version** to check for updates. Download the update and confirm the restart.

## Start a conversation

1. In Welcome, choose **Start** if Pi is already signed in to ChatGPT. Otherwise, choose **Sign in…** or [configure another provider](#choose-a-provider-and-model).
2. Press ⌘O to add a project. Choose **Browse for a folder…** or type a path. If you use [ghq](https://github.com/x-motemen/ghq), search its repositories or paste a Git URL to clone one.
3. Choose a model, type your request and press Return. Shift-Return inserts a new line. **Stop** cancels the active turn.

Choose **Start without a project** on the empty home screen to work in a private folder. The thread menu's **Turn into project** action registers that folder and keeps the conversation history.

### Manage projects and threads

- To start in a specific project, use **New Thread** on its folder row. Shift-click the sidebar’s **New Thread** button to use the current conversation’s project.
- Filter the sidebar by project. Shift-click to select several projects, then choose **Save N selected as a group…** to reuse the selection.
- With **Settings → Appearance → Group sidebar by project** on, threads you fork, that an agent delegates, or that quote another thread in their first message appear under the thread they came from. A thread you start while another is open stays on its own. Right-click a thread and choose **Separate from parent thread** to move it out.
- To group threads inside a project, right-click one and choose **Add to group**, or drag it onto a group. The threads under it move along. Right-click the group’s heading to rename it or ungroup its threads.
- Right-click a thread to pin, snooze, settle, rename or archive it. Recover archived threads under **Settings → Archive**.
- If a project folder moves, use **Relink folder…** under **Project settings → Checkouts** to point the project at the new path and retain its conversations.
- To import a local Pi session as a read-only conversation, open **Help → Show Welcome → Find Pi Projects**.

### Work in two windows

Choose **File → New Window** or press ⌃⌘N to open another window, for example to keep two projects side by side. Each window has its own selected thread, and both show the same projects, threads and settings. You can open the same thread in both.

- A page in the in-app browser appears in one window at a time: the one you used last with that browser panel open.
- Closing a window leaves the others open. Closing the last window quits the app, and the next launch opens a single window.

### Split a window

Drag a thread from the sidebar onto the edge of the open conversation to show both. The left and right edges place them side by side, and the top and bottom edges stack them. A window holds up to four panes.

| Drop the thread on | Result |
| --- | --- |
| An edge of a pane | Divides that pane |
| The outer edge of a split window | Places the thread along that whole side, for example one tall pane on the left with two stacked on the right |
| The center of a pane | Opens the thread there |
| A message box | [Quotes the thread](#quote-a-thread-or-a-message) |

- To rearrange a split, drag a pane by its header to any of these places. Dropping it on the center of another pane swaps the two.
- Drag the line between two panes to resize them. Double-click it to make them equal.
- Click a pane to make it active. The line above its header marks it. Sidebar clicks, shortcuts and the right panel apply to the active pane.
- A thread appears in one pane at a time. Opening a thread that already has a pane goes to that pane.
- To close a pane, click **×** in its header, or press ⌘W after closing the panels in it. The thread itself stays in the sidebar.
- Each window has its own split. It is not restored after you quit the app.

### Find commands, messages and files

| Shortcut | Action |
| --- | --- |
| ⌘K outside the terminal | Search commands, settings and messages across threads |
| ⌘F | Search the current thread |
| ⌘P | Find a file by name |
| ⌘⇧F | Search text in the checkout |
| ⌘1 through ⌘9 | Open a visible sidebar thread |
| ⌃⌘N | Open a new window |
| ⌘, | Open Settings |

Change shortcuts in **Settings → Keybindings**. Use **When** to limit where a shortcut works. For example, `!terminalFocus` keeps a shortcut out of the terminal.

## Write and revise messages

Type a prefix in the composer, then search and press Return or Tab to select a result.

| Prefix | What you can add |
| --- | --- |
| `@` | A file, folder or another thread for context |
| `/` | A command such as `/model`, or `/btw` to ask a side question |
| `$` | A skill available to the selected agent |
| `#` | A pull request by number or title. Requires the [GitHub CLI](#review-pull-requests-and-issues). |

Drop files into the composer or use the paperclip. You can attach up to 100 files per message.

- For ZIPs, PDFs, large logs and other files up to 2 GB each, HiveVibe Code saves a copy in the app workspace and gives the agent its local path. The agent needs file access to inspect it. You can save a copy from the message later.
- UTF-8 text files up to 64 KB go directly into the prompt. PNG and JPEG images up to 50 MB are resized as needed for models that accept images. These text and image attachments can total up to 20 MB per message.

A large paste may become a text attachment. Press ⌘⇧V to paste inline. To save a prompt and its attachments for later, press ⌘S in the composer. Choose **Stash** to restore it.

During a turn, **Steer** sends instructions to the running agent when supported. **Queue** saves the message for the next turn. Hold ⌘ to switch actions or set your preference under **Settings → Chat**. After stopping a turn or reopening the app, choose **Resume thread** to restart a paused queue.

### Continue from an earlier reply

- **Fork from this response** starts another conversation with the history through that reply. The original thread keeps running.
- **Edit from here** and **Run again** remove the selected message and all later messages once you confirm. **Your working files keep their current contents.** Wait for the turn to finish and stash any draft first.
- In a Pi thread, `/clear` starts a fresh session on the next message. Earlier messages remain visible in the transcript.
- To ask a separate question in Pi, start a message with `/btw`. **Add to chat** copies the side conversation into the main draft.

### Quote a thread or a message

To quote a conversation, open the destination thread and hover over the source thread in the sidebar. Click the quotation mark icon, or drag the thread onto the message box, to add the conversation text to the open draft. **Undo** removes the entire addition. Long conversations are split into numbered parts of up to 64 KB each. Quotes include user and assistant text in order and leave out files, progress updates and side chats.

Hover over your message or an assistant reply and click **Quote** to choose a draft. You can also drag **Quote** onto a sidebar thread or the **New thread** button. Each quote adds a copy of that message’s text (up to 64 KB) to the draft. The surrounding conversation and files stay in the original thread.

Keep quoting from the same thread or click **Open** to review the destination. Click a quote to preview it or **×** to remove it. To switch threads after each quote, check **Open destination after quoting** in the picker. Nothing is sent until you send the draft.

### Share a prompt or open a thread

Right-click a thread and choose **Copy → Thread** to reopen it in the same local workspace. To share just the request, hover over a sent message and choose **Copy prompt link**.

A shared prompt link such as `hvc://new/v1?prompt=Review+the+tests&repo=owner%2Frepo` opens a review sheet. Confirm the project or choose **Use without project** to open an unsent draft. Select **Send** when the draft is ready.

For a PR link such as `hvc://new/v1?pr=owner%2Frepo%2F42&prompt=Review+this+change`, review the folder and commit before selecting **Check out**. If you clone the repository first, open the link again. When a linked conversation already exists, **Open Thread** keeps its draft. **Replace Draft and Open** applies the linked prompt to it.

## Choose a provider and model

Open **Settings → Providers** to connect an account. The model picker shows each agent’s available models, effort levels and speed options.

- **Codex, Claude Code and GitHub Copilot** use their local CLI sign-ins. If HiveVibe Code cannot find a CLI, set **Runtime → Binary path**.
- **OpenCode** starts disabled. Enable it to start a local server per thread, or enter your own **Server URL** and optional password.
- **Pi** shares accounts with the Pi CLI in `~/.pi/agent`. Choose **Add provider** for a sign-in, API key or local model. For a compatible local model, enable **Image input** under **Runtime** to send images.

By default new threads use the last model you picked. To prefer a project's model, open **Settings → Threads → New threads**, select the project, set **Model** and choose **Project model** under **Start new threads with**.

Switch agents in an existing local thread by picking another model. On the next message, **Context handoff** shows which agents exchanged conversation history. Switching back resumes the earlier session with the intervening messages.

### Add Pi models from models.json

HiveVibe Code reads [Pi model definitions](https://docs.pi.dev/latest/models) from `~/.pi/agent/models.json` or the Pi directory set by `PI_CODING_AGENT_DIR`. Use `models` to add a model and `modelOverrides` to adjust a built-in model. Entering an ID in **Add custom model** only saves it in the picker. Pi needs the definition to run it.

For example, [connect Pi with the Nexus CLI](https://docs.fireworks.ai/nexus/harnesses/pi) to add Nexus Auto under Fireworks. To configure it manually, merge this definition into `models.json`, keeping any existing providers and models.

```json
{
  "providers": {
    "fireworks": {
      "models": [{
        "id": "auto",
        "name": "Nexus Auto",
        "reasoning": true,
        "input": ["text", "image"],
        "contextWindow": 1048575,
        "maxTokens": 131072,
        "compat": { "sendSessionAffinityHeaders": true }
      }]
    }
  }
}
```

In **Settings → Providers**, refresh the list, add **Fireworks (API key)** if needed, and save your Nexus key. Select **Nexus Auto** in a new thread. This uses the same Keychain entry as other Fireworks models.

HiveVibe Code ignores keys, headers and shell commands in the file. Built-in providers keep their original endpoints. For a separate API key or endpoint, define a new provider ID with a single HTTPS `baseUrl` (HTTP is allowed on loopback). Supported APIs are `openai-completions`, `openai-responses`, `anthropic-messages` and `google-generative-ai`. Refresh providers and choose **Add provider**. If you change the endpoint, add the provider again and save its key.

### Run a thread in Codex Cloud

Use Codex CLI 0.175.0 or later with a ChatGPT account that has [Codex Cloud access](https://learn.chatgpt.com/docs/environments/cloud-environments). In a new desktop thread, choose a Codex model, then select **This Mac → Codex Cloud** below the composer. The **Cloud environment** menu opens beside the destination.

- **Default environment** uses the project's GitHub `origin` when available. Without one, the task can start without a repository if your account allows it.
- **Saved environments** lists published environments from your Codex account and workspace. Choose one to use its repositories and setup. If the list fails to load, check the selected account's ChatGPT sign-in and choose **Retry**. Changing accounts or moving a draft to another project resets the environment to the default.

You can change the destination, environment and model before sending. The first message fixes these choices for that thread. The environment name stays below the composer, including after you reopen the thread. New threads still default to this Mac. Cloud accepts inline text, PNGs and JPEGs. Files that require a local path, such as ZIPs and PDFs, are unavailable in Cloud. Local changes and Cloud edits don’t sync automatically.

Cloud manages permissions. Local tools, terminals and worktrees are unavailable in the Cloud thread. If the CLI reports that a task needs approval or more information, check the thread in Codex before retrying. HiveVibe Code resumes the same Cloud conversation for follow-ups and never retries a failed Cloud turn locally.

For a long Codex task, choose **Effort → Persistent** if offered. A single request can run for hours and use considerably more tokens.

### Control what agents can do

Agents can run commands and edit files with your macOS account. Check the permission mode in the composer before sending.

| Mode | Behavior |
| --- | --- |
| **Supervised** | Ask before running commands or editing files. |
| **Auto-accept edits** | Allow file edits and ask before running commands. |
| **Automatic review** | Let supported agents review eligible actions and forward remaining requests to you. |
| **Full access** | Allow agent actions without prompting. |

Set **Base permission** in **Settings → Providers**. New configurations use **Automatic review** for Codex, Claude Code and GitHub Copilot, **Full access** for OpenCode and **Supervised** for Pi. To override a provider for one project, select the project in **Settings → Threads → Permissions by provider**. A running turn keeps its initial mode.

By default, HiveVibe Code’s GitHub tools ask before making changes outside **Full access**. Its scheduling tools ask before creating or deleting tasks in every mode. Disabling a prompt under **Settings → Threads → Tool approvals** skips it in every mode.

To load a project's Pi resources, run Pi in that folder, choose `/trust` and start a new thread. Only trust folders whose extensions and skills you are willing to run.

When asked for a password or token, use the private input card. **Save securely** stores the value in a user-only file under `~/.hvc/secrets` for 24 hours. The agent receives the file path. A command that prints the value can expose it in the conversation.

### Check usage and limits

Press ⌘U to see costs and tokens from local Pi histories. **+ unreported** means some messages lack usage data. Choose **Limits** to check remaining allowances and reset times. A bar ending left of its marker means you are using the allowance faster than the window elapses.

Select **Limits** above the composer to follow the current provider across threads. Choose which accounts appear in the sidebar under **Settings → Appearance → Usage limits in sidebar**.

## Schedule work and delegate to agents

Open **Scheduled tasks** from the timer at the top of the sidebar. Choose **New task**, select a project and enter a prompt. The Mac must be awake and HiveVibe Code running.

- For a timer, choose **Once**, **Fixed time** or **Interval**. Open a task to pause it, run it now or inspect **Run history**.
- For **New GitHub issue** or **New GitHub pull request**, optionally filter by label. Put the investigation in **Prompt** and the proposed change in **Fix prompt after approval**. Review the investigation in the thread before approving the fix.

You can also ask the agent to schedule work from a thread you started without a project. Name a registered project in your request, for example “Every Monday at 9 AM, summarize open issues in the Website project.” By default, each run opens a new thread in that project. The original conversation stays in **No project**.

Ask a thread to delegate to a configured agent, for example “Have Claude implement this change in a separate worktree and Codex review the resulting commit.” Expand the subagent card to see which model is working, open the child thread, or stop it. Children can share a checkout or start from the parent checkout’s committed revision in their own worktree. A finished child returns its result to the parent thread. For execution on another machine, see [Delegate to a linked T3 environment](linked-delegation.md).

## Use threads from your phone

Keep the Mac awake with HiveVibe Code running. Sign in to the same [Tailscale](https://tailscale.com) network on both devices. Enable **HTTPS Certificates** on the **DNS** page of the Tailscale admin console.

1. Open **Settings → Remote access** and turn on **Remote access**. HiveVibe Code sets up Tailscale Serve and shows the address, for example `https://your-mac.your-tailnet.ts.net`.
2. Select **Pair a device**. A QR code and an eight-digit pairing code appear. The code works once, for five minutes.
3. Open the address on the phone or scan the QR code. On iPhone or iPad, choose **Share → Add to Home Screen** and open the Home Screen app before pairing. It keeps a separate sign-in from Safari.
4. Enter the pairing code. Open a thread or tap the pencil to start one. Choose the project, checkout and model before sending.

### Get notifications on your phone

Tap the gear on the phone’s thread list, choose **Turn on notifications** and allow notifications when prompted. Look for a confirmation on that device. On [iPhone or iPad](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), open HiveVibe Code from the Home Screen first.

All four notification types start selected. Use the switches to choose **Work finished**, **Errors**, **Approval requests** and **Agent questions** independently for each device. Changes save immediately. Turning notifications off keeps your selections for next time.

Turn on **Only requests from this device** to get alerts only for work you send from this phone. Requests sent from the Mac or another paired device stay silent on this phone, even in the same thread. This switch is off by default.

With remote access on and the Mac awake, you can close the phone page and still get alerts. Tap an alert to open the thread over Tailscale. Approve scheduled fixes on the Mac.

Notifications show the project name and what happened, even on the lock screen. Threads without a project show **No project**. Thread titles, messages and commands stay out of the notification.

The Mac sends the project name, event type and thread ID through the browser’s push service (Apple, Google or Mozilla) in an encrypted message. Alerts can reach the phone even when it is disconnected from Tailscale. To stop alerts, choose **Turn off notifications** on that phone or remove it from **Devices** on the Mac.

### Work in a thread

With **Group sidebar by project** on, the phone lists the same groups and parent threads as the Mac. Tap the arrow beside a thread or group to close it on that phone only. Press and hold a thread to choose **Add to group**, **Remove from group** or **Separate from parent thread**. Press and hold a group’s heading to rename it or ungroup its threads.

To quote a conversation on your phone, press and hold its row in the thread list and tap **Quote this thread**. Choose **Start a new thread** or search for an existing destination. The Mac copies the conversation text when you send, including any replies that arrived while you were writing. Tap **×** on the quote to remove it before sending.

Use the paperclip to attach up to 10 files per message, up to 50 MB each. Files upload to your Mac. Tap the arrow to send. During a turn, leave the composer empty to see **Stop**. **Approve** and **Decline** respond to tool requests.

To change direction during a turn, type a message and tap **Interrupt**. You can also tap **Interrupt** on a message queued from a phone. Claude can cancel running tools to read the message. Other agents handle it when they next accept input. To wait for the next turn, tap the **Queue** icon. Only **Queue** is available while the agent needs an answer or approval, or when it cannot take instructions mid-turn.

Stopping a turn pauses the queued messages. You can send a new message while the others stay paused. Under a message marked **Not sent**, tap **Send this message** to send just that one or **Remove** to discard it.

When an agent asks a question, tap **Answer**. For each question, select from the choices or type your own answer, then tap **Send answers**. **Decline** dismisses the entire request without answering. Enter secrets only on the Mac.

Tap **Fork from this response** under a finished reply, name the new thread and tap **Fork and open**. The fork includes the conversation through that reply and shares the working files. The Mac keeps its current selection and draft. Tap **Open original thread** to go back.

In a project thread, tap **PR** to browse the checkout's pull requests and issues. If the button shows a PR number, it opens that pull request directly. Tap **List** to see the other items. These controls use the [GitHub CLI on your Mac](#review-pull-requests-and-issues).

- Use **Diff** and **CI** to inspect the changes and checks. **Review** sends a comment, approval or change request. **Merge…** lets you choose a merge method before confirming.
- From the list, **Create pull request** shows the current branch, base and commit. **Push and create** pushes the committed changes and links the PR to the thread.
- Open an issue to edit its title and description, close it or reopen it.

**Changing permissions on the phone also changes the Mac setting** for every thread that follows it. A delegated thread changes only its own mode.

On a Mac running the standard release, tap the gear on the phone’s thread list and choose **App update**. A dot on the gear means an update is available. Check the version and release notes, then tap **Download on Mac**. You can close the sheet while it downloads.

Choose **Continue to install** and confirm **Update and restart app**. If an agent or terminal command is running, **Wait for work to finish** brings up the confirmation when it finishes. Send or save any unsent phone drafts first. The phone reconnects automatically and checks the running version. **Back to threads** reloads the page, clearing unsent drafts and attachments. If the connection fails, **Reconnect** retries the connection without requesting another install.

**Devices** lists each paired device with the Tailscale account it paired from. A device keeps working only while it is signed in to that account. Select **Remove** to sign a device out, or tap the gear on the phone’s thread list and choose **Disconnect this device**.

Turning remote access off or quitting HiveVibe Code removes the Tailscale Serve entry created by the app.

## Work in a Git checkout

1. In a draft, click **Current checkout** below the composer or press ⌘⇧X to open the **Workspace** menu. Choose **New worktree** to prepare a separate checkout. If another thread in this project used a worktree, choose **Previous worktree** to reuse it. To name the new branch or select another existing worktree, right-click the workspace control and choose **Thread workspace**.

   Choose **New worktree (CoW)** to also share the project folder's ignored files, such as `node_modules`, `.env` and build output, so the thread can start without reinstalling. They take almost no extra space until one side changes them, and changes never reach the other side. The app leaves out Python virtual environments, CMake build folders, Swift module caches, nested worktrees, sockets and PID files, which would still point to the project folder. If a lockfile differs from the project folder's, a notice in the thread suggests reinstalling. The worktree location must be on the same APFS volume as the project.
2. Send the first message to create a new worktree. If preparation fails, correct the problem and select **Retry** in that thread. The app keeps the prompt and failed stage across relaunch. Before the agent starts the turn, **Cancel** returns the text to the draft. **Work locally** sends it from the project folder.

With **Start from remote** enabled (the default), HiveVibe Code fetches the selected branch's upstream or the same branch on `origin`. Turn it off to use the local or cached ref. Files shared by a CoW worktree always come from the project folder. Choose the default checkout under **Settings → Threads → New threads → Workspace** and the storage folder under **Settings → Worktrees**.

### Edit files and test changes

Open **Files** to search or browse the selected checkout. Small text files save after a short pause in typing. A read-only file keeps pending edits until write access returns. If another program replaces or edits the file, copy your pending text or choose **Discard Edits** to reload the disk version.

Use ⌘J to open or hide the terminal in the thread’s directory. Hiding it keeps shells running. Choose **Close Terminal** to end a shell. With zsh or fish, **Run in terminal** on a command in a reply sends the exit code and output back to the agent.

Open **Browser** in the thread header to test a local server such as `localhost:5173`. **Open Mini Player** keeps the page visible over the conversation. Tabs in the same thread and profile share temporary website data until you quit.

### Commit changes

Open **Changes** in the thread header, inspect each patch and select the files to include. Choose **Commit** and enter a subject or leave it empty to generate a message.

A generated commit preserves excluded staging. With a typed subject, excluded files keep their working copies but their staged changes become unstaged when the commit succeeds.

## Review pull requests and issues

Install the GitHub CLI (`gh`) and sign in from Terminal. Restart HiveVibe Code after changing your shell's `PATH`. The app uses the checkout's GitHub.com `origin` or its sole GitHub.com fetch repository.

Open **Linked items** from the right panel's + menu (L) to link a pull request or issue to the thread. A pull request from the thread's branch can also appear automatically. Click a PR link to review it in the app or ⌘-click to open GitHub.

- **Summary** shows the description, reviewers, labels and checks. Choose a merge method under **More pull request actions**. For a single PR, click the merge button twice within three seconds. The first click shows a checkmark. Press Escape or click elsewhere to cancel. For a GitHub stack, select the layer to merge through in the stack menu.
- **Code** lets you mark files viewed and queue comments on lines or ranges. Submit the review to send queued comments. Draft reviews survive relaunch.
- **Timeline** groups comments into conversations. A link to a comment opens its group.
- Enable **Review guides** in **Settings → Source control & issues** to add the **Guide** tab. Select **Write guide** to generate a tour of the displayed revision with the configured model. You can jump to the cited lines, ask about them in chat, and finish a review from the guide.

In issue details, edit the title, description, labels or assignees, add a comment or change the issue state. You can also ask the agent to create an issue and link it to the thread.

### Watch a pull request

Choose **Watch for changes** in a pull request's **Linked items** menu. **Settings → Threads → Automatically watch linked pull requests** applies to newly linked open PRs.

Under **Watched pull request changes**, choose **Do nothing** or **Report** for any event. **Fix automatically** is also available for feedback and is the default for merge conflicts and failed checks. It can commit and push to the PR branch when the thread has that branch checked out. After three unsuccessful fixes, the watch reports the failures. A workflow awaiting approval wakes the thread once per commit.

Watches resume when you reopen HiveVibe Code. To stop one, choose **Stop watching**. To keep merged or closed threads in the sidebar, turn off **Auto-settle merged threads** under **Settings → Threads**.

## Recover a draft or workspace

Unsent text stays with its thread when you switch threads or quit. If saving fails, restore write access and select **Retry Saving** or **Retry and Close**.

If the app cannot read its workspace index, the startup screen shows the affected folder and offers **Retry**. If a valid previous index exists, **Restore Previous Workspace** restores that project and thread list and keeps the damaged index and conversation files.

**Settings → General → Restore device defaults** lists the local preferences it will change. Review the list, then choose **Confirm** to restore them.
