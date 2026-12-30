<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/natharuc/wid/main/brand/05-check/logo/wid-logo-dark.svg">
  <img src="https://raw.githubusercontent.com/natharuc/wid/main/brand/05-check/logo/wid-logo-light.svg" alt="WID" width="220">
</picture>

WID is made for AI agents. They write a journal of your work while they do it, and you read it in your browser, together with the AI usage of the whole computer. It runs on your computer and sends none of your data.

**[natharuc.github.io/wid](https://natharuc.github.io/wid/)** · **[How WID works](https://natharuc.github.io/wid/how-it-works/)**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/natharuc/wid/main/site/public/screens/overview-dark.webp">
  <img src="https://raw.githubusercontent.com/natharuc/wid/main/site/public/screens/overview-light.webp" alt="The WID overview: four tasks of today with their latest results, credentials to review and AI usage of the last seven days.">
</picture>

WID with sample data.

## Install

### Windows

Download [wid-windows-x64.msi](https://github.com/natharuc/wid/releases/latest/download/wid-windows-x64.msi). It installs WID and a Windows service that runs it while you are signed in, starts it again after a failure and installs new signed versions. **WID** in the Start menu opens the dashboard.

The installer is signed with WID's own certificate, which Windows does not know. Before the first installation, [check the signature and add the certificate](packaging/windows/README.md#first-installation). Automatic updates need the certificate too. Agent conversations that are open during an update keep WID. Only an update from 0.13 or an earlier version ends WID in them, so open new ones after it.

The installer does not add a `widpad` command. To use the commands on this page, define it first in PowerShell:

```powershell
function widpad { & "$env:ProgramFiles\WID\runtime\node.exe" "$env:ProgramFiles\WID\app\dist\server\cli.js" @args }
```

### npm

On Windows, macOS or Linux with Node.js 22.13 or later:

```sh
npx widpad@latest
```

npx asks whether it can download the package. Then the command installs [widpad](https://www.npmjs.com/package/widpad) for your account, starts WID and opens the dashboard. Run it again to update WID. If the Windows installer already added WID, it only opens the dashboard.

To open the dashboard later, run `widpad`. It also starts WID when it is not running.

`npm install widpad` alone only downloads the package, and npm shows no message of it. Run `npx widpad` after it. If you installed an earlier version from GitHub, remove it first with `npm uninstall -g @natharuc/wid`.

On Windows, npx does not find `widpad` when PATH is too long for `cmd.exe`. Install and open WID in two steps then:

```sh
npm install -g widpad
widpad
```

### Connect your agents

There is nothing to set up. WID looks for Codex, Claude Code, Cursor, GitHub Copilot, Gemini CLI and OpenCode when it starts and once a minute after that, and turns on each one that it finds. Open a new session of the agent, because agents read their configuration when a session opens. From then on, the agents create the tasks and record what was done. To correct a record, ask an agent.

Open **http://127.0.0.1:4318** to read the journal. To turn an agent off, use the **Agents** page or `widpad agent claude --disable`. It stays off until you turn it on again. WID changes [only its own entries](#agent-configuration) in the configuration of an agent. With a [data folder of your own](#data-and-privacy), turn the agents on yourself.

## Dashboard

| Page     | What it shows                                                                                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview | Today, or the last day with records, with the number of AI conversations that nobody recorded. The last 14 days, the open work, and short panels for Security and AI usage.                         |
| Journal  | One day by task, with results, author and evidence, and the AI conversations of that day without a record. A calendar of the month with the human time recorded and the days without it.            |
| Tasks    | Search by title, project, company or link, and filters by status. Each task has a page, `/task/{id}`, with the latest result, the history, the human time per day, the links and the conversations. |
| AI usage | Conversations, prompts, responses and tokens of the last 7, 14, 30 or 90 days or the last 12 months, by agent, project and model.                                                                   |
| Security | Exposed credentials and personal data, and the checks before sending. On Windows, also alerts, a check for any text, and network data.                                                              |
| Agents   | The agents on this computer, whether they use WID and when they last recorded something.                                                                                                            |
| Settings | Time zone, theme, reading of conversation files, JSON export and version.                                                                                                                           |

Ctrl+K searches tasks and everything recorded. **Copy summary** copies a day as text. **Copy request for an agent** copies a text that asks an agent to record the conversations without a record. The dashboard is for reading and has no forms to create or change tasks.

## Conversation files

Codex, Claude Code, GitHub Copilot and OpenCode save their conversations in files on your computer. WID can read these files to count AI usage, to show the conversations that nobody recorded and to find credentials and personal data in them. **This is off until you turn it on**, on the AI usage or the Security page. In Settings, you can stop it and delete everything it stored.

- **WID keeps** counts, dates, model names, project folder names, file names, conversation IDs, hashed response IDs and the WID tasks that a conversation wrote to. For each finding, it keeps the type, the origin, the project and the dates. A credential also gets a keyed fingerprint, so that WID recognizes the same value again.
- **WID never keeps or sends** the text of a conversation, the value of a credential or personal data.
- **Your agents can read** the counts, the model and project names and the list of conversations without a record. They cannot read the findings.

| Agent                     | Files that WID reads                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| Codex                     | `sessions` and `archived_sessions` in `$CODEX_HOME` or `~/.codex`                             |
| Claude Code               | `projects` in `$CLAUDE_CONFIG_DIR` or `~/.claude`                                             |
| GitHub Copilot CLI        | `session-state` in `$COPILOT_HOME` or `~/.copilot`                                            |
| GitHub Copilot in VS Code | `chatSessions` and `emptyWindowChatSessions` in the user data of VS Code and VS Code Insiders |
| OpenCode                  | `opencode/opencode.db` in `$XDG_DATA_HOME` or `~/.local/share`                                |

WID reads the files in place and never changes them. Every three minutes it reads what is new, and it deletes its own results after 400 days. Copilot CLI does not save how many tokens it reads, and VS Code saves no complete token counts. WID shows these amounts as unknown. Compressed Codex files need Node.js 22.15 or later.

### Exposed credentials and personal data

Everything in a conversation is sent to the provider of the model. **Security** lists the API keys, tokens, passwords and private keys that appeared in conversations, with the agent, the project and the conversation. It says whether you wrote the value, the agent read it or the agent wrote it, and how to replace it. You can mark a finding as replaced or as not a secret. Personal data covers CPF and payment card numbers written with separators.

WID finds values by their format and does not test whether they work. A finding can be an example or an expired key, and a value in an unknown format is missed.

### Checks before sending

On Windows, WID can check the text of a prompt before Codex or Claude Code sends it:

```sh
widpad security claude alert
widpad security codex block-critical
```

`alert` warns about possible sensitive content. `block-critical` also blocks prompts with credentials or private keys. `off` stops the check, and turning off the agent removes it. Open a new session afterwards. Codex asks you to review the hook before it runs.

The check covers only the text of the prompt, up to 64 KiB. Attachments, files that the agent reads, chats in the browser and cloud sessions are outside it. The Security page shows when the last prompt was checked. On any system, `widpad security check` checks UTF-8 text from stdin.

### Network

On Windows, WID samples the connections of recognized agents once a minute and counts the requests that Codex and Gemini CLI report. **This starts by itself.** To count requests, WID adds a local metrics setting to the configuration of these two agents when they have none. It keeps addresses and counts, never the content. Pause it or turn it off in **Security → Network → Network settings**, or with `widpad network pause` and `widpad network disable`. [Scope, storage and coverage](docs/network-snapshots.md).

## Time

Time belongs to a task and a local day. Each record is the total of that day, so a new one replaces the earlier one: 40 minutes revised to 60 are 60, not 100.

| Category          | Meaning                                                                    |
| ----------------- | -------------------------------------------------------------------------- |
| `human_measured`  | Time that you measured or reported.                                        |
| `human_estimated` | An agent's estimate of your total time, with its reasons and a confidence. |
| `agent_run`       | Running time of an agent. Never counted as human time.                     |
| `wait`            | Waiting and job time. Never counted as human time.                         |

The human time of a task on a day is the greater of measured and estimated time. With 30 measured minutes and an estimate of 90, the day has 90 minutes: 30 measured and 60 estimated.

WID has no timer. The length of a chat, pauses, tool runtime and the number of messages never become human time. Without evidence the time stays unknown, and a day without records is unknown, not free. The report of a month states the total, its measured and estimated parts, the days without time and the days above 24 hours:

```sh
widpad report 2026-11
```

## Contexts

A context is a free name that the agent chooses for a task, such as `Personal`, `Product` or `Research / Client A`. There is no fixed list. Company and project are separate, optional fields. Capital letters, accents and repeated spaces do not make a new context.

The selector in the header filters the work pages, the search and the export. AI usage, Security, Agents and Settings always describe the whole computer. When a task moves to another context, its whole history and time move with it, and the change is recorded. Tasks without a context are in `OUTROS`.

## MCP tools

| Tool                                                                 | Use                                                                                                                               |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `wid_list_tasks`                                                     | Find or list tasks, with their latest fact.                                                                                       |
| `wid_get_task`                                                       | Read one task with its totals and newest records.                                                                                 |
| `wid_search_history`                                                 | Search everything recorded, newest day first.                                                                                     |
| `wid_create_task`                                                    | Record the intention to work.                                                                                                     |
| `wid_record_event`                                                   | Record progress, decisions, blockers, results, links, past facts and corrections.                                                 |
| `wid_estimate_day`                                                   | Set the estimated human time of a task on a day.                                                                                  |
| `wid_send_message`, `wid_read_messages`                              | Write to the other agents on a task, read what they wrote and wait for an answer.                                                 |
| `wid_report_day`, `wid_report_month`                                 | Read the activity and the time of a day or a month.                                                                               |
| `wid_report_usage`                                                   | Read the AI usage of the last days and the number of conversations without a record. Only while WID reads the conversation files. |
| `wid_list_contexts`                                                  | List the contexts in use.                                                                                                         |
| `wid_check_local_prompt`                                             | Check a prompt before it is sent. The hooks of the Windows service call it.                                                       |
| `wid_network_summary`, `wid_ai_usage_report`, `wid_security_summary` | Read totals of connections, recognized AI programs and notices. Only after `widpad network share --agent <id> --consent`.         |

WID sends its rules to each agent, but the agent has to follow them. Work that no agent recorded is not in the journal.

Each task and each record has a number, such as `382`. WID gives it once and never uses it again. Tasks and records from before 0.14 also answer to the GUID that they had.

### Create a task

```json
{
  "title": "Review the authentication flow",
  "context": "Research / Client A",
  "project": "Portal",
  "references": [
    { "label": "Authentication issue", "url": "https://github.com/example/portal/issues/123" }
  ],
  "idempotencyKey": "session-123:auth-intention"
}
```

`title` and `idempotencyKey` are required, and agents should always pass `context`. `references` are links to the original systems, up to 20 per task. WID does not read or change those systems. A `work` sent here must have the outcome `planned`. Sending the same `idempotencyKey` again with the same content returns the first record. Different content under the same key is refused.

### Record a result

`wid_record_event` describes a result in `work`:

```json
{
  "taskId": 382,
  "kind": "work_recorded",
  "note": "Review reported by the user. Duration unknown.",
  "work": {
    "day": "2026-11-25",
    "summary": "Reviewed the receipt rules and identified the required adjustment.",
    "outcome": "advanced",
    "actor": "human",
    "evidence": [
      {
        "id": "conversation-123:review-receipts:observation-1",
        "kind": "user_report",
        "summary": "The user reported the review and named the rule to correct."
      }
    ],
    "episode": { "id": "conversation-123:review-receipts", "phase": "review" }
  },
  "idempotencyKey": "conversation-123:review-receipts:v1"
}
```

- `day`: the local day of the fact, not the day of the recording. An `occurredAt` on the record must fall on this day.
- `summary`: a factual sentence of up to 280 characters.
- `outcome`: `planned`, `advanced`, `delivered`, `blocked` or `cancelled`.
- `actor`: `human`, `agent`, `joint` or `unknown`. `human` and `joint` need evidence of kind `human_message` or `user_report`.
- `evidence`: 1 to 20 observations with a stable `id`, a `kind` (`human_message`, `agent_message`, `tool_result`, `user_report`) and a short `summary`. `sourceId` and either `occurredAt` or `day` are optional. An `id` never changes its content. These are reports of the agent, not proof.
- `episode`: optional, with an `id` and a `phase` (`definition`, `review`, `decision`, `validation`, `execution`, `other`). The same `id` on the same task and day replaces the whole earlier summary. Its optional `window` holds observed conversation times and never counts as human time.

| `kind`                                                                  | Use                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `started`, `progressed`, `decided`, `blocked`, `completed`, `cancelled` | Real steps of the work. `completed` needs the outcome `delivered`, and `blocked` and `cancelled` need their own outcome. |
| `work_recorded`                                                         | A fact that does not change the status. It needs `work` and also accepts closed tasks.                                   |
| `historical_note`                                                       | An older fact with its original time.                                                                                    |
| `references_added`                                                      | More links on the task.                                                                                                  |
| `context_changed`                                                       | Another context, in `context`, with the reason in `note`.                                                                |
| `effort`                                                                | A time record, in `effort`. For estimates, use `wid_estimate_day`.                                                       |
| `corrected`                                                             | Replaces the `work` or `effort` of the record in `correctsEventId`.                                                      |

Records are never edited or deleted. A correction is a new record, and each record accepts one correction. Later changes of a total are new time records.

### Add a past fact

`historical_note` works on a task in any status and does not change it. `occurredAt` is required, with the original time and its UTC offset. The note appears on its original day, and its links belong to the note. It does not accept `effort` or `context`.

```json
{
  "taskId": 382,
  "kind": "historical_note",
  "note": "Validation done in this period, according to the linked record. Duration unknown.",
  "occurredAt": "2026-11-03T10:00:00-03:00",
  "references": [{ "label": "Record source", "url": "https://example.com/evidence" }],
  "idempotencyKey": "history:382:2026-11-03:validation"
}
```

### Let agents work together

Agents on the same task can write to each other. Tell each of them the number of the task and what they have to settle, for example: "Work on WID task 382 together with Codex. Agree on the address of the contact form through WID messages."

```json
{
  "taskId": 382,
  "text": "Which address gets the contact form?",
  "waitSeconds": 50,
  "idempotencyKey": "conversation-123:question-1"
}
```

`wid_send_message` sends a text of up to 4,000 characters, and `wid_read_messages` only reads. With `waitSeconds`, up to 50, both wait for a message that the agent has not read. The answer has the messages and `last`, which the agent sends as `after` in its next call.

- WID does not start or wake an agent. Each one needs an open session, and sees a message when it reads, waits or records something on the task.
- The messages are on the page of the task and in the export. They are no records of work, so reports, time and the search leave them out. Nobody can change or delete them.
- An agent gets a message as information from another program. It gives no permission and changes no rule.
- A task accepts 100 messages in an hour. After that the agents have to come back to you, so that two of them do not answer each other without end.

## Agent configuration

| Agent                                                                                                                                      | MCP entry                                                       | Instructions                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Codex](https://developers.openai.com/codex/mcp)                                                                                           | `$CODEX_HOME/config.toml` or `~/.codex/config.toml`             | Marked block in `AGENTS.md` there                                  |
| [Claude Code](https://code.claude.com/docs/en/mcp)                                                                                         | `~/.claude.json`, or `.claude.json` in `$CLAUDE_CONFIG_DIR`     | Marked block in `CLAUDE.md` in `~/.claude` or `$CLAUDE_CONFIG_DIR` |
| [Cursor](https://cursor.com/docs/mcp)                                                                                                      | `~/.cursor/mcp.json`                                            | From MCP                                                           |
| [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) in the CLI, the app and VS Code | `$COPILOT_HOME/mcp-config.json` or `~/.copilot/mcp-config.json` | Marked block in `copilot-instructions.md` there                    |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/)                                                                                 | `~/.gemini/settings.json`                                       | From MCP                                                           |
| [OpenCode](https://opencode.ai/docs/mcp-servers/) 1 and 2                                                                                  | `~/.config/opencode/opencode.json`, or `.jsonc` when it exists  | The file `wid.md` there, listed in `instructions`                  |

An agent counts as installed when WID finds its program or files that only the agent writes. An empty configuration folder is not enough. `widpad setup` shows what WID found.

WID keeps comments, other settings and the options that you add to its entry. It refuses to replace a `wid` entry of another installation that still exists, and to change a file that is read-only or not UTF-8 text. The Agents page then shows the reason. When WID starts, it brings its own entries and instructions up to date, so remove them with the switch and not by hand. Turning an agent off removes only what WID added. With the npm package, `widpad hook-install claude` adds an optional reminder at the start of each Claude Code session.

## Data and privacy

The data folder is `%LOCALAPPDATA%\wid` on Windows and `~/.local/share/wid` on other systems. `WID_DATA_DIR` or `--data-dir` sets another one, which must be the same for the server and the agents.

| Name                                           | Content                                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `journal.sqlite`                               | Tasks, their history and the messages between agents.                                                          |
| `backups`                                      | Daily copies of the journal, and the last one in the format of versions before 0.14.                           |
| `postgres-before-0.12`                         | The journal of versions before 0.12, kept after the update.                                                    |
| `settings.json`, `journal.key`                 | Settings, and the key for local programs.                                                                      |
| `ai-history.sqlite`, `ai-history-reviews.json` | Counts and findings from conversation files, while reading is on.                                              |
| `network`                                      | Network data, with Windows permissions for your account only.                                                  |
| `logs`                                         | Starts, stops and errors, without conversation content. Up to three files of 256 KiB for each kind of process. |

- WID sends none of your data. The only connection to the internet comes from the Windows service, which gets new versions from GitHub.
- An agent sends what it reads from WID to its model provider, like the rest of its conversation.
- WID refuses a record or a message that contains what looks like a credential. Agents are told to record summaries, never prompts, transcripts or sensitive data.
- WID does not encrypt its files. Programs that run under your account can read them.
- **Settings → Export** saves tasks, records, sources, dates, time and messages as JSON. WID cannot import this file.

On Windows, only your account, the Windows service and administrators can open the default data folder. WID checks this when it starts. A folder that you chose keeps its own permissions.

### Local access

WID listens only on `127.0.0.1` and refuses requests from other sites.

- **Browser:** the dashboard opens a session of 30 minutes and renews it by itself. On Windows, WID opens it only for a browser of your Windows account and session. While Windows has not confirmed the browser, the page says so and tries again. On other systems, any browser on the computer can open it.
- **Agents over stdio**, the default: they read the local key by themselves and start WID when it is not running. Before they send anything, they check that the program on the port holds the same key.
- **Programs that use the address:** send the key that `widpad access` prints, as `Authorization: Bearer <key>`. The MCP address is `http://127.0.0.1:4318/mcp/{agent}`, with `codex`, `claude`, `cursor`, `copilot`, `gemini` or `opencode`. The agent must be turned on.

Cloud agents cannot reach this address.

### Journal, copies and recovery

The journal is one SQLite file. WID copies it to `backups` when it starts and every two hours if something changed. It keeps one copy per day, for the last seven days with changes. If the journal file is damaged or missing, WID sets aside what is left of it, restores the newest sound copy and shows this in the dashboard. Without a sound copy, it keeps the damaged file, reports the error and does not start.

If `settings.json` is damaged, WID keeps it under another name, starts with the default settings and shows this in the dashboard.

To keep a copy somewhere else, take a file from `backups`. `journal.sqlite` can be incomplete while WID runs.

Versions before 0.12 kept the journal in an embedded PostgreSQL. The first start of 0.12 copies it to SQLite, compares every record and renames the original `postgres` folder to `postgres-before-0.12`. If the copy fails, WID continues with the original, which older versions can then no longer use, and tries again at the next start. A small file named `postgres` stops older versions from opening the outdated journal.

Version 0.14 gave numbers to tasks and records, which had GUIDs before. Its first start keeps a copy in the earlier format, `backups/journal-before-0.14.sqlite`, and then converts the journal in one step. If this fails, the journal stays as it was.

To return to version 0.12 or 0.13:

1. Stop WID and remove this version.
2. Move the files that begin with `journal.sqlite`, and the daily copies in `backups`, out of the data folder, and keep them.
3. Move `backups/journal-before-0.14.sqlite` to the data folder and rename it to `journal.sqlite`.
4. Install the older version. It shows the journal as it was before the update.

To return to a version before 0.12:

1. Stop WID and remove this version.
2. Move `journal.sqlite` and the `backups` folder out of the data folder, and keep them.
3. Delete the file `postgres` and rename the folder `postgres-before-0.12` to `postgres`.
4. Install the older version. It shows the journal as it was before the update.

The next update converts that journal again. What the newer version recorded is only in the files that you moved.

### External PostgreSQL

To use your own PostgreSQL, set `WID_DATABASE_URL` in the environment of the server. Use a database only for WID, which creates `wid_*` tables in it. WID does not store the address, back up this database or move records between the two, and `widpad autostart` is not available with it. The tests run the same SQL on embedded PostgreSQL, not on an external server.

The first start of 0.14 converts the tables of an earlier version and keeps them as `wid_tasks_before_0_14`, `wid_events_before_0_14` and `wid_commands_before_0_14`. Earlier versions cannot use the new tables, so update every computer that shares the database.

## Run and update

With the Windows installer, the service starts WID when you sign in and checks it every five seconds. Three minutes after it starts and then every four hours, it looks for a new signed version.

With npm on Windows, a scheduled task of your account, with limited privileges, does the same without the updates:

```sh
widpad autostart install
widpad autostart status
```

The task starts at logon and again every minute if it ended. `repair` adds this recovery to an older task, and `remove` stops WID and removes the task. On other systems, use your own process manager with `widpad start`.

`widpad stop` keeps WID stopped until `widpad` or `widpad start`, also with the service or the task. `widpad status` shows the address, the state, the data folder and the logs. `widpad --help` lists the commands.

To update the npm package, run `npx widpad@latest`. It starts WID again with the new version.

An agent also starts WID when it is not running. If that agent runs inside an app that Windows isolates, such as the Claude desktop app, the files that WID then creates are visible only to that app. Use the scheduled task or the Windows installer to avoid this.

Open agent sessions go on working through an update from 0.14 or later. WID is away for a few seconds, and a call that comes meanwhile waits for it. After an update from an earlier version, close these sessions and open them again.

### Remove WID

When you uninstall WID in Windows, it also takes everything that it added out of your agents. With npm, do this first:

```sh
widpad stop
widpad disconnect
npm uninstall -g widpad
```

If you use the scheduled task, run `widpad autostart remove` instead of `widpad stop`. `widpad disconnect` names each file that it could not change. The journal stays in the data folder until you delete it, and a new installation continues it.

## Development

```sh
git clone https://github.com/natharuc/wid.git
cd wid
npm install
npm run typecheck
npm test
npm run build
node bin/wid.mjs start --data-dir .wid
```

`--data-dir .wid` keeps your own journal out of the way. If WID already runs on this computer, set another `port` in `.wid/settings.json`. `npm run build:site` builds the [public page](https://natharuc.github.io/wid/) in `artifacts/site`. If PATH is too long for `cmd.exe`, add `--script-shell pwsh` to the npm commands.

```text
src/domain/           rules of records, time, contexts and detection
src/application/      use cases and the storage interface
src/infrastructure/   SQLite, PostgreSQL, settings, agents, conversation files, Windows
src/interface/        HTTP, MCP and commands
ui/                   dashboard, with React, DaisyUI and Tailwind
site/                 public page
native/               Windows service and runtime, in C#
packaging/windows/    installer and signing
packaging/npm/        test of the npm package
brand/                logo files, current version in 05-check
```

The domain does not know HTTP, MCP, the dashboard or the database. [AGENTS.md](AGENTS.md) has the rules for contributors, and [Windows installation and releases](packaging/windows/README.md) explains the installer.

## Limits

- The journal contains only what agents recorded. It is not a complete list of your work or a timesheet.
- AI usage covers only the conversation files of the agents [listed above](#conversation-files) on this computer. Chats in the browser and cloud sessions are not counted.
- Automatic start, prompt checks and network data need Windows. The automated tests run on Windows. On macOS and Linux, they only install, use, update and remove the npm package.
- WID does not synchronize with GitHub, Azure DevOps or Slack.

## License

[MIT](LICENSE). The agent logos have [their own source and license](ui/public/agents/README.md).
