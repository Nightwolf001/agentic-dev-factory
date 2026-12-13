# Notion

Notion is a scripted source: `scripts/tasks.mjs` performs every operation over the Notion API, as it does for `local` and `github`. The commands are the ones in `SKILL.md` under Scripted sources; nothing here needs an MCP server or a model.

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

The last six are optional: a database without one still works, and LINK (`tasks.mjs link`) reports the properties it could not write, so the run's comment can carry those facts instead. `tasks.mjs init` lists the properties the database is missing; it creates none, because a Notion schema is a person's.

One database can serve several repositories. Set `sources.notion.project` (for example `acme/project-name`, the repository's `owner/name`) and the factory lists only pages whose Project is that value, and writes it on every page it creates. Leave `project` null and no Project clause is used.

## The integration and its capabilities

Set `sources.notion.databaseId`, and `NOTION_TOKEN` in `.env.local`: an internal integration shared with the database. On the integration's page, under Capabilities, it needs

-   **read content** and **update content**, to list tasks, read a description and move a task;
-   **insert content**, to create a task;
-   **read comments** and **insert comments**, for the activity and the run's status comment. Without insert comments every comment is refused with a message naming the capability, and a pass cannot report anything on the task.
-   **read user information** is optional: without it a question names a person by id only, and `people` answers `name: null`.

The page body is the description. The key always comes from the unique-ID property: never invent one. A page without it is not buildable; block it with `needs an ID property`.

## What the adapter does that is worth knowing

-   **STATUS**, the run's status comment, is rewritten in place, so a run's phases stay in one comment instead of one comment per phase. Notion only lets an integration rewrite a comment it wrote itself; anything else answers 404, and `tasks.mjs status` writes a new comment instead, so a phase is never lost. A comment the factory made through the Notion MCP server before this release is such a case: the run after it starts a fresh status comment.
-   **The QA screenshots** go up through Notion's file-upload API and onto the Evidence property. Only an image under the run's own `.dev-factory/evidence/<KEY>/run-<N>/` folder, no larger than Notion's single-part limit, can be sent (`scripts/notion-upload-lib.mjs`). One that is refused leaves the files already on the page alone and is named in `link`'s answer; the PR carries them either way.
-   **The QA report**, with `report.publish` `notion-page`: `report.mjs publish` prints `{action: 'notion-page', title: '<KEY> QA report, run <N>', file}`. Making that child page of the task is not scripted, so a session that has the Notion MCP server can create it with that title and the text of the file; otherwise the TL;DR comment links the PR.
