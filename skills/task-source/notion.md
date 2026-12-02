# Notion

The task database is a Notion database with these properties (names are `sources.notion.properties`):

| Property     | Type                     | Use                                                                                       |
| ------------ | ------------------------ | ----------------------------------------------------------------------------------------- |
| Name         | title                    | the task title                                                                            |
| Status       | status or select         | the five states, named in `sources.notion.states`                                         |
| Tags         | multi-select             | carries `tasks.label` and `tasks.blockedLabel`                                            |
| Type         | select                   | Bug, Story, Task, Improvement (optional; default task)                                    |
| ID           | unique ID                | gives each page a stable key such as `TASK-12`                                            |
| Blocked by   | relation (this database) | optional native dependencies; a `Blocked by:` line in the page body works too             |
| Branch       | URL                      | the GitHub branch the work was built on (`sources.notion.properties.branch`)              |
| Pull request | URL                      | the draft PR (`properties.pullRequest`)                                                   |
| QA verdict   | select                   | `pass`, `fail`, `not applicable` (`properties.qaVerdict`)                                 |
| Evidence     | files                    | the QA screenshots, shown on the `QA evidence` gallery view (`properties.evidence`)       |
| Project      | select (or text)         | the repository the task belongs to (`properties.project`, value `sources.notion.project`) |
| Assignee     | person                   | who a question asks first, with the page's creator (`properties.assignee`)                |

The last six are optional: a database without them still works, and the pass records the same facts in a comment instead.

One database can serve several repositories. Set `sources.notion.project` (for example `acme/sa-weddings`, the repository's `owner/name`) and the factory lists only pages whose Project is that value, and writes it on every page it creates or links. To add the property once: `notion-fetch` the database for its data source id, then `notion-update-data-source` with `ADD COLUMN "Project" SELECT()` (a select takes new options by name). Leave `project` null and no Project clause is used.

Set `sources.notion.databaseId`. The description is the page body. The scheduler's preflight reads the database with `NOTION_TOKEN` (an internal integration shared with the database); the rest of a pass uses the Notion MCP server (`node "${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs" enable notion`, then `/mcp` to log in once).

Operations through the MCP server:

-   `LIST`: query the database (`notion-query-data-sources`, or `notion-search` scoped to it) for pages whose Tags contain `tasks.label` and whose Status is the state's name; `ready` also excludes pages tagged `tasks.blockedLabel`. Take the key from the ID property.
-   `GET`: `notion-fetch` the page; the body is the description; the page's comments (`notion-get-comments`) are the activity.
-   `SET`: `notion-update-page` with the Status property set to the state's name. If the property has no such option, comment and leave it.
-   `COMMENT`: `notion-create-comment` on the page.
-   `STATUS`: there is no edit tool for a comment, so every STATUS is a new comment: write the page's comments (`notion-get-comments`) to a file as `[{id, author, created, body}]` without `editId`, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/comment.mjs" status --file <file> --key <KEY> --run <run-id> --phase "<name> <state> head=<sha>"` (it prints `create`), and post its `body` with `notion-create-comment`. Each one carries the run's earlier phases, and `comment.mjs phases` counts each phase once.
-   `LINK`: `notion-update-page` with `Branch` (the branch URL), `Pull request`, `QA verdict` and, when `sources.notion.project` is set, `Project` set. For each screenshot, one file at a time:
    1. `notion-create-file-upload` with the file name. It returns `upload_url` and `upload_headers`.
    2. Send the file with the helper, one command per file, typed out in full:
       `node "${CLAUDE_PLUGIN_ROOT}/scripts/notion-upload.mjs" --file <worktree>/.dev-factory/evidence/<KEY>/run-<N>/<name>.png --url <upload_url> --header "<name: value>" …`
       Every returned header becomes one `--header`. It prints `{"ok":true,"id":"<id>",…}` and exits 1 with an `error` otherwise; the file upload's id is the `file_upload_id` step 1 returned, whatever `id` the helper echoes. It refuses a file outside `.dev-factory/evidence/` and a URL that is not the `upload_url` Notion returned (`…/v1/mcp/file_uploads/<id>/send`). Run it; do not assume the guard refuses it. If the helper cannot run, the same upload as one plain `curl -sS -X POST -H "<header: value>" … -F file=@<path>.png <upload_url>` (an optional `;type=image/png` after the path) is allowed, and nothing broader.
    3. Set `Evidence` to the array of `{"type":"file_upload","file_upload":{"id":"<id>"}}` objects (keep any files already there). If the tool refuses a file property value, put the upload's `markdown_source` into the page body with `notion-update-page` instead and say so in the comment.
       Files over 20 MiB or an upload that fails: leave `Evidence` as it is and say why in the comment; the screenshots are on the PR either way. Screenshots are walked in a test environment, but look at one before attaching if the task touched personal data.
-   The QA report, with `report.publish` `notion-page`: `report.mjs publish` prints `{action: 'notion-page', title: '<KEY> QA report, run <N>', file}`. Create a child page of the task with `notion-create-pages` (parent: the task's page), that title, and the text of `<worktree>/<file>` as its content (it is markdown and was redacted and scrubbed); the TL;DR comment links the new page's URL. If the page cannot be made, say so in the run record and the TL;DR links the PR.
-   `BLOCK`: add the tag `tasks.blockedLabel` (and `tasks.questionLabel` for a question a person can answer), comment, set Status back to the first `ready` name. Who to ask: `node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" people <KEY>` prints the first person in the Assignee property and the page's creator as `{ id, name }` (it reads with `NOTION_TOKEN`). The creator's name is looked up with the integration's user-information capability; without it only the id is available and `name` is null. How a comment written through the MCP server mentions a person has not been verified, so the factory does not rely on a tag: write the assignee's name in the comment's first line when there is one, and the creator otherwise; the comment itself is the notice.
-   `UNBLOCK` (housekeeping and answers): remove both tags with `notion-update-page`. Replies are read with `notion-get-comments`, or `node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" comments <KEY>` (oldest first, with `NOTION_TOKEN`), and passed to `comment.mjs replies --file`. The scheduler's preflight reads the comments of every task carrying `tasks.questionLabel` the same way, so a reply wakes the task; this needs the integration's read-comments capability (Settings of the integration, Capabilities), and without it the comments read as no evidence and a reply is picked up only when a pass runs for another reason.
-   `CREATE`: `notion-create-pages` in the database with Name, Status = first `ready` name, Tags = `tasks.label`, Project = `sources.notion.project` (when set), and the body; put blockers in the Blocked by relation and in a `Blocked by:` line.

Keys come from the unique-ID property: never invent one. A page without it is not buildable; block it with `needs an ID property`.
