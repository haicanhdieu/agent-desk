# Agent Desk: product brief

For readers new to the project. It covers the main ideas, what the product does, its plugins, who can do what, and how customers are kept apart. For the stack, internals and data model, see the [architecture brief](./architecture-brief.md).

Checked against the code on 2026-12-29. A feature is listed as available only if the code implements it. Partial and planned items are marked.

## 1. Overview

### What it is

Agent Desk lets a team assign tickets to AI coding agents, much as they assign them to people. Someone comments a command on a ticket. Agent Desk starts an agent such as Claude Code in its own sandbox, with the repository checked out. People can watch it work, answer its questions and type into its terminal.

### The problem

An agent on a laptop works for one person. A team needs more:

- a safe machine for each piece of work
- credentials that are not passed around by hand
- a way to start work from the ticket, and to see the result there
- control over who may start, watch and stop work
- limits on compute, and a record of who changed what

Agent Desk provides these around existing agent tools. It does not replace the ticket board, the code host or the agent.

### Who uses it

| Person                | What they do here                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Developer or reviewer | Starts runs from tickets, answers questions, steps into the terminal                           |
| Project admin         | Connects the repository and board, sets up agents, skills, triggers, runners and secrets       |
| Organization owner    | Manages people, projects, plugins, compute shares and the rule for secrets                     |
| Platform admin        | Runs the installation: creates organizations, sets capacity, sign-in methods and plugin access |

### From ticket to run

```mermaid
flowchart TD
  A["Comment /code-build on a ticket"] --> B{"Known command, and<br>author allowed to run it?"}
  B -- no --> C["Ignored, with a reason"]
  B -- yes --> D["Run is queued"]
  D --> E{"Enough CPU and memory?"}
  E -- not yet --> D
  E -- yes --> F["Sandbox starts with<br>repo, skill and agent"]
  F --> G["Agent works.<br>People watch live"]
  G -- has a question --> H["Needs you:<br>/reply or use the terminal"]
  H --> G
  G -- done --> I["Result is posted on the ticket"]
```

**Example.** Dana comments `/code-build` on issue 42.

1. Agent Desk finds the spawner for `/code-build`, the project's rule for that command. It checks that Dana's GitHub account is mapped to an Agent Desk user who may start runs in this project.
2. The run waits for capacity, then starts in a new sandbox. The ticket gets a status comment.
3. Claude Code follows the `code-build` skill. It is unsure about a detail, so the run changes to "needs you" and the question appears on the ticket.
4. Dana answers with `/reply Use the existing table`. The agent continues and opens a pull request.
5. The skill tells the agent to comment `/code-review` on that pull request. This starts a second run, also owned by Dana.

A run can also start on a schedule or from **Run now**. Those runs have no ticket and post no ticket comments.

### Maturity

Agent Desk is a **proof of concept heading toward a multi-tenant enterprise product**.

- **Built:** the full flow above, plus organizations, roles, audit logs, capacity limits and per-run sandboxes.
- **Not built:** an install package. The project publishes container images (arm64 only), but operators must provide the deployment setup themselves.
- **Still to prove:** the per-run network limits have been tested in containers, but not yet on a real Kubernetes cluster.

## 2. Concepts

```mermaid
flowchart LR
  subgraph Org["Organization: Acme"]
    subgraph Proj["Project: Billing"]
      C["Connections"] --> R["Repository"]
      C --> B["Ticket board"]
      B -- comment --> S["Spawner"]
      R -- comment --> S
      T["Schedule"] --> S
      S --> K["Skill or prompt"]
      S --> A["Agent"]
      S --> N["Runner"]
      K --> Run["Run"]
      A --> Run
      N --> Run
    end
  end
```

In short: a comment or a schedule fires a **spawner**. The spawner starts a **run** with a **skill** or prompt, an **agent** and a **runner**. If it names no agent or runner, the project's default is used.

**Where work lives**

| Concept         | Meaning                                                                                   | Example                          |
| --------------- | ----------------------------------------------------------------------------------------- | -------------------------------- |
| Organization    | One customer or company. It holds people and projects                                     | Acme                             |
| Project         | One code repository, optionally a ticket board, and the settings for its agents           | Billing, for `acme/billing`      |
| Connection      | A project's saved link to an outside account, with its credential                         | Billing's GitHub App for `acme`  |
| Repository      | Where the code lives. The product that hosts it is the code host, or SCM (source control) | A GitHub or GitLab repository    |
| Ticket board    | Where tickets come from. It can be the repository's own issues or a separate product      | GitHub Issues, or a Trello board |
| Ticket          | An issue or card, or a pull or merge request, that a run works on                         | Issue 42                         |
| Account mapping | Says which Agent Desk user an outside account belongs to                                  | GitHub user `dana-dev` is Dana   |

**What starts and does the work**

| Concept | Meaning                                                                                  | Example                                        |
| ------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Spawner | A rule that starts runs. Its **trigger** is a ticket command or a schedule               | `/code-build` runs the `code-build` skill      |
| Skill   | Written instructions for one kind of work, stored as a `SKILL.md` file in the repository | "Write a failing test first, then fix the bug" |
| Agent   | A named setup of one AI coding tool: the tool, its model and its credential              | "Fast reviewer": Claude Code with `sonnet`     |
| Runner  | A named sandbox setup: size, setup script, variables, secrets and network rules          | "Large": more memory, and installs Java        |

**While it runs**

| Concept         | Meaning                                                                                   | Example                                 |
| --------------- | ----------------------------------------------------------------------------------------- | --------------------------------------- |
| Run             | One agent session, from start to result. It has an owner                                  | Dana's `/code-build` on issue 42        |
| Sandbox         | The isolated environment of one run, set up from the runner                               | Two runs never share one                |
| Needs you       | The agent is waiting for a person                                                         | "Use the existing table, or a new one?" |
| Terminal attach | Opening the agent's real terminal in the browser. What you type goes to the running agent | Dana opens it and corrects the agent    |

Two names differ in code and permissions: a spawner is a `rule`, and an account mapping is a `connection-user-mapping`.

## 3. Features

Everything here is available unless marked **Partial** or **Planned**.

### Tickets and triggers

- Comment commands on issues, on pull or merge requests, or on both, with an optional label filter.
- Schedules with a time zone, at least 15 minutes apart, and **Run now** for scheduled spawners.
- Comments arrive by webhook or by regular polling, chosen separately for the board and the repository. Polling works without a public URL. A side can also have no automatic trigger, for projects that start runs only from scheduled spawners.
- Status comments on the ticket, and `/reply` to answer a waiting run.
- Guards: a limit on runs per ticket, and no duplicate active run for the same work on a ticket.
- A list of ignored commands with the reason for each.
- **Partial:** taking over a command that was ignored because its author is not linked to a user. The API supports it, but the web app has no button yet.

### Agents and skills

- Several named agent setups per project, one of them the default. A spawner can choose a different agent and model, and an effort level where the agent supports it.
- Skills are viewed, created and edited in the web app. Every change opens a pull or merge request, so a person can review it.
- Two starter skills, `code-build` and `code-review`, are offered during project setup.
- A spawner can use a custom prompt instead of a skill.
- **Partial:** usage and cost. Claude Code runs show tokens and an estimated cost. OpenCode, Gemini CLI and GitHub Copilot CLI show tokens without a cost. Codex shows neither.

### Watching and stepping in

- Live status, a readable transcript, and the agent's real terminal in the browser.
- The agent's current tasks and subagents. Codex and Gemini CLI report subagents only.
- Actions: Finish, Stop, Resume, Cancel, and Keep session for more time.
- Stopped or idle sessions are kept for a set time, so work can resume where it left off.
- If a sandbox crashes, the run is paused rather than failed, and can resume automatically up to a set limit.

### Runners, secrets and network

- Several named runners per project, each with its own size and setup script. A setup can be tested before use, with any agent the project uses, one per test.
- Three ways to handle a runner secret:

| Mode       | What the agent can see                                                            |
| ---------- | --------------------------------------------------------------------------------- |
| Gateway    | A placeholder only. The real value is added outside the sandbox, for listed sites |
| Setup only | Nothing. The value is available only while the sandbox is being prepared          |
| Exposed    | The real value                                                                    |

- Network access of None, Limited or Full, set separately for the setup phase and the agent phase. New runners start as Limited. Blocked sites are listed on the run.

### Capacity

- CPU and memory limits at three levels: platform, organization and project.
- Each organization and project can have a guaranteed share and a maximum. Unused capacity can be borrowed.
- Runs that do not fit yet wait in a queue that shows why.

### Administration

- Joining is by invitation only. Invitations expire after 2 days. Agent Desk sends no email, so the inviter shares a link.
- Audit logs for the platform, each organization and each project.
- Platform admins can suspend an organization, manage sign-in methods, and edit the system prompts for ticket and scheduled runs.

## 4. Introduction to plugins

A **plugin** adds support for one outside product. The core product knows about "a code host" or "an agent". The GitHub plugin knows about GitHub. You see plugins as the choices offered when you connect a repository, add an agent or sign in.

### Kinds of plugin

| Kind         | What it lets you do                                                                        |
| ------------ | ------------------------------------------------------------------------------------------ |
| Repository   | Check out code, open pull or merge requests, manage skills, start runs from their comments |
| Ticket board | Start runs from ticket comments, and post status and results back                          |
| Agent        | Choose which AI coding tool does the work                                                  |
| Sign-in      | Let people sign in to Agent Desk with an account they already have                         |

One plugin can be both repository and board. Signing in with GitHub and connecting a GitHub repository are separate plugins. Signing in does not give Agent Desk access to your code.

### Plugins today

| Plugin                                           | Kind                 | How you connect it                                                          |
| ------------------------------------------------ | -------------------- | --------------------------------------------------------------------------- |
| GitHub                                           | Repository and board | Your own GitHub App, or a personal access token                             |
| GitLab                                           | Repository and board | A bot account's token, or a personal access token                           |
| Jira                                             | Board                | An Atlassian API token. Jira Cloud only                                     |
| Trello                                           | Board                | An API key, secret and token                                                |
| Claude Code                                      | Agent                | A Claude subscription token, or an API key                                  |
| OpenAI Codex                                     | Agent                | A sign-in file, or an API key                                               |
| OpenCode                                         | Agent                | A credentials file, or an API address and key. Can be empty                 |
| Gemini CLI                                       | Agent                | An API key, a Google Cloud API key for Vertex AI, or a Google sign-in file  |
| GitHub Copilot CLI                               | Agent                | A GitHub token, or an API endpoint and key                                  |
| GitHub, GitLab, Google, Keycloak, OpenID Connect | Sign-in              | A platform admin enters the details of an app registered with that provider |

Gemini CLI and GitHub Copilot CLI were tested against stand-in vendor servers only, not checked with a real account. OpenID Connect covers any other identity system that supports that standard. A "fake" plugin exists for development and tests only.

**Planned:** more agents, and more boards, such as Monday and Asana. Ready-made workflows outside software development are also planned. Every project needs a code repository, even if its tickets live elsewhere.

### Turning a plugin on

Repository, board and agent plugins pass through four steps:

| Level        | Who                                        | What they do                                                                                    |
| ------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Installation | Operator                                   | Lists the installed plugins. By default: GitHub and the four agents, not GitLab, Jira or Trello |
| Platform     | Platform admin                             | Switches a plugin on or off for everyone                                                        |
| Organization | Owner or admin                             | Switches it on or off for this organization, if the platform allows it                          |
| Project      | Owner, organization admin or project admin | Connects an account or adds an agent, and enters the credential. There is no on/off switch      |

Installed plugins start switched on, unless the operator changes that default.

**Example.** The operator installs Jira. Acme leaves it on, and Globex switches it off. Acme's Billing project can now connect its Jira site. Globex projects do not see Jira as a choice.

Sign-in plugins work differently. A platform admin adds them as **login methods** for the whole platform. Organizations and projects have no setting for them.

### Turning a plugin off

Nothing is deleted. Connections, agents and credentials stay saved, and work again when the plugin is switched back on.

- **Agent plugin:** new runs that use it fail. Runs that already started can continue and resume.
- **Repository or board plugin:** its comments no longer start runs. Runs in progress or paused can also fail, because they lose their connection.

A coding tool's own plugins, such as those listed in a repository's `.claude/settings.json`, are something else. They add abilities to the agent inside a run. A runner's setup script tab lists, for each agent in the project, which of them will install from the default branch, or that there is no config for it. A setup test that passes with a failed plugin says so.

For how plugins work inside, see the [architecture brief](./architecture-brief.md).

## 5. Who can do what (RBAC)

### The model

Access is built from four ideas:

- **Permission:** one action on one kind of thing, written `resource:verb`. Example: `run:cancel`.
- **Role:** a named set of permissions. Example: `member`.
- **Scope:** where the role applies, either the whole organization or one project.
- **Assignment:** one person has one role at one scope. Example: Dana is `member` on project Billing.

**Assignments add up.** There is no "deny" rule. If any assignment allows an action, it is allowed.

**Example.** Dana is `viewer` for the whole organization and `admin` on Billing. She can view runs in every project, and can manage Billing. Making her a `viewer` on Billing as well would not reduce her access.

### Any and own

A permission normally covers **any** matching item. Three permissions can be limited to **own**: controlling a run (`run:update`), cancelling it (`run:cancel`) and opening its terminal (`terminal:attach`).

**Example.** Dana and Sam are both members. Dana can read Sam's run and its transcript. She cannot cancel it or open its terminal. An admin can do both.

A run belongs to the person who started it. A scheduled run belongs to the person who last saved its spawner. When an agent's comment starts a follow-up run, it belongs to the owner of the first run.

### Roles

There are four built-in roles. Custom roles do not exist, and no screen or API edits a role.

| Role     | Can be given for        | In short                                                      |
| -------- | ----------------------- | ------------------------------------------------------------- |
| `owner`  | Organization            | Everything in the organization                                |
| `admin`  | Organization or project | Everything except the owner-only items below                  |
| `member` | Organization or project | Views projects and runs, starts runs, controls their own runs |
| `viewer` | Organization or project | Views projects and runs                                       |

A "project admin" is simply `admin` given for one project.

### What each role can do

"Project admin" covers only that person's project. The member and viewer columns apply wherever the role was given.

| Action                                              | Permissions                                                  | Owner | Org admin | Project admin | Member | Viewer |
| --------------------------------------------------- | ------------------------------------------------------------ | ----- | --------- | ------------- | ------ | ------ |
| View projects, runs and transcripts                 | `project:read`, `run:read`                                   | Yes   | Yes       | Yes           | Yes    | Yes    |
| Start runs from ticket commands                     | `run:create`                                                 | Yes   | Yes       | Yes           | Yes    | No     |
| Finish, stop, resume or cancel runs; use a terminal | `run:update`, `run:cancel`, `terminal:attach`                | Any   | Any       | Any           | Own    | No     |
| View and manage agents, skills, spawners, runners   | `agent:*`, `skill:*`, `rule:*`, `setup:*`                    | Yes   | Yes       | Yes           | No     | No     |
| Manage connections, account mappings and secrets    | `connection:*`, `connection-user-mapping:*`, `secret:update` | Yes   | Yes       | Yes           | No     | No     |
| Change project settings                             | `project:update`                                             | Yes   | Yes       | Yes           | No     | No     |
| Manage project members, read the project audit log  | `assignment:*`, `project-audit:read`                         | Yes   | Yes       | Yes           | No     | No     |
| Create or delete projects                           | `project:create`, `project:delete`                           | Yes   | Yes       | No            | No     | No     |
| Manage organization members                         | `member:*`                                                   | Yes   | Yes       | No            | No     | No     |
| Rename the organization, read its audit log         | `org:update`, `audit:read`                                   | Yes   | Yes       | No            | No     | No     |
| Set project compute shares, switch plugins          | `resource-allocation:*`, `plugin-setting:*`                  | Yes   | Yes       | No            | No     | No     |
| See the rule for Exposed secrets                    | `secret-policy:read`                                         | Yes   | Yes       | No            | No     | No     |
| Change the rule for Exposed secrets                 | `secret-policy:update`                                       | Yes   | No        | No            | No     | No     |

Notes:

- **Run now** needs `rule:update`, so it is for owners and admins, not members.
- A project admin is told how the Exposed secrets rule affects their project, but cannot open the organization setting.
- Owners also hold `org:delete`, but **deleting an organization is not built**.

### Organization and project permissions

Each permission has a level. Organization-level permissions count only when the role was given for the whole organization. This is why a project admin has the `admin` role but cannot create projects or manage organization members.

### Giving access to others

- You cannot give a role that holds more access than you have at that scope.
- Only an owner can give or remove the `owner` role within an organization.
- You cannot change your own organization role, and members cannot remove the last owner.
- Project admins can invite new people, but only to projects they manage.
- Platform admins act outside these limits. For example, they invite the first owner of a new organization.

### Commands from tickets

The same permissions apply to ticket comments. A project admin maps each outside account to an Agent Desk user. A command from an unmapped person, or from someone without `run:create`, starts nothing.

## 6. Tenancy

### Three levels

```mermaid
flowchart TD
  P["Platform<br>one installation"] --> O1["Organization: Acme"]
  P --> O2["Organization: Globex"]
  O1 --> A["Project: Billing"]
  O1 --> B["Project: Website"]
  O2 --> C["Project: Mobile"]
```

The **organization is the tenant**, meaning the customer boundary. One person can belong to several organizations and works in one at a time.

| Level        | What belongs to it                                                                                                                  | Managed by                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Platform     | Organizations, total capacity and each organization's share, sign-in methods, installed plugins, system prompts, platform audit log | Platform admins; some settings by the operator |
| Organization | Members, invitations, roles, projects, plugin switches, project compute shares, Exposed secrets rule, organization audit log        | Owners and organization admins                 |
| Project      | Repository and board connections, account mappings, agents, spawners, runners, secrets, runs, transcripts, project audit log        | Owners, organization admins and project admins |

Connections belong to a single project. If two projects use the same GitHub account, each one connects it separately. Skills live in the project's repository.

### Platform admins

"Platform admin" is not an organization role. It is a separate list of verified email addresses.

Platform admins can see and manage an organization's details, projects list, members, roles and invitations from the platform area. The role does **not** let them open an organization's runs, transcripts or terminals. For that they need membership and a role, like anyone else.

There is no self-service sign-up. Only platform admins create organizations.

### Isolation guarantees

**Between organizations**

- The database itself limits each tenant query to one organization. A query that forgets its filter does not return another tenant's rows.
- Another organization's record looks the same as one that does not exist. Users get "not found", never a hint that it is there.
- The organization comes from the signed-in session, not from what a request claims.

**Between projects**

- Project access is checked by the application, on every request. The database rule covers organizations only.
- Lists show only the projects a person can access. An admin of Billing gets nothing from Website.
- Live views and open terminals are rechecked while they stay open, so removed access takes effect there too.

**Between runs**

- Each run gets its own sandbox. It accepts no incoming connections, and private network addresses are blocked.
- Secret values are kept out of the main database. Known secret values are removed from saved output.
- In production, credentials for the code host, board and model stay outside the sandbox. The agent can still use them for the sites and actions the run is allowed.

### Suspending an organization

A platform admin can suspend an organization. Its members lose access and no new run starts. Its data is kept, and it can be reactivated.

Runs already in progress are cancelled at their next credential refresh, which can take up to about 45 minutes. Two cases can continue: a paused run can still resume, and a reopened session of a finished run is not cancelled. The rule for resuming is under review.

### Limits to know about

- Runs from all organizations share one capacity pool, controlled by the shares described above.
- An agent can use any Exposed secret, and any site its network setting allows. Give it only the access the job needs.
- Removal of secrets from saved output matches known values. A secret that the agent splits or re-encodes can be missed.
- Production expects a stronger sandbox that does not share the host's kernel. An operator can choose to turn that requirement off.

## Read next

- [Architecture brief](./architecture-brief.md): how it is built
- [Access control (ADR-0104)](./adr/0104-access-control-rbac.md) and [identity and organizations (ADR-0103)](./adr/0103-identity-sign-in-and-orgs.md): the exact rules
- [ADR index](./adr/README.md) and [runbooks](./runbooks/README.md)
