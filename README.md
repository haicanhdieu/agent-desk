<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="apps/web/public/agent-desk-horizontal.svg" alt="Agent Desk" width="360">
  </picture>
</p>

<p align="center"><strong>Assign tickets to AI agents, the way you assign them to people.</strong></p>

<p align="center">
  <a href="https://github.com/haicanhdieu/agent-desk/actions/workflows/ci.yml"><img src="https://github.com/haicanhdieu/agent-desk/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="License"></a>
</p>

<p align="center">
  <a href="https://agent-desk-docs.myairi.app/">Docs</a> ·
  <a href="#what-works-today">Features</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#security">Security</a>
</p>

<img src="docs/images/run-detail.jpg" alt="A live run: the agent terminal beside its ticket, time and token usage">

## What is Agent Desk?

Most teams already run their work on a ticket board. Someone writes the problem on a ticket, assigns it to a person, and that person follows the team's instructions for the step, does the job and reports back on the ticket.

Agent Desk lets you assign the same ticket to an AI agent instead. The agent follows the same written instructions (skills) and reports back on the same ticket. To do that, an agent needs more than a model: a machine to run its command-line tool on, credentials, a way to read the ticket and the skills, to know when it has been asked, and to post the result. Agent Desk provides that. It is the glue between your ticket tracker and your agents, with runner sandboxes, access control and an operator view around it.

The first version ships what a software development workflow needs (build, review, fix). The model is not tied to code, and the plan is to extend it to any business workflow. See [Beyond software](#beyond-software) for what that takes today.

## Where it fits

```mermaid
flowchart LR
  T["Ticket tracker<br>issues, boards"] -- "comment /command" --> D["Agent Desk"]
  S["Schedule or Run now"] --> D
  D -- "starts" --> R["Runner sandbox<br>agent CLI + repository + skills"]
  R -- "reports back" --> T
  P["People"] -- "watch, answer, step in" --> D
  D <--> R
```

1. **Write a skill:** the procedure for one step, stored in your repository.
2. **Add a spawner:** which comment command or schedule runs which skill, with which agent.
3. **Trigger it:** comment `/code-review` on a pull request, wait for the schedule, or press **Run now**.
4. **Follow along:** watch the run, answer its question with `/reply` on the ticket, or type into its terminal.

Steps can chain. A skill can have the agent comment the next command, such as `/code-review` on the pull request it just opened; Agent Desk runs that follow-up as the person who owned the first run.

## What works today

### Tickets and triggers

<img src="docs/images/spawners.jpg" alt="Spawners that start runs from comment commands">

- Comment commands on issues, pull or merge requests, or both, with an optional label filter.
- Schedules (cron with a time zone, at least 15 minutes apart) and **Run now** for runs with no ticket.
- Webhook or polling, chosen per side (board and code), so a deployment without a public URL still works. A side can also have no automatic trigger, for projects that start runs only from scheduled spawners.
- Status comments on the ticket: queued, started, question, paused, finished. Answer a question with `/reply`.
- Guards: a limit on runs per ticket, one active run per spawner and ticket, and a list of ignored commands with the reason.

### Skills

- Skills are `SKILL.md` files in the project's repository, shared by every agent in the project through links.
- Create and edit them in the web app. Every change opens a pull or merge request, so a person reviews what agents are told.
- Project setup offers two starter skills, `code-build` and `code-review`.

### Agents

- Several named agent configurations per project, one of them the default; a spawner can pick another, plus the model and effort.
- Use a subscription token or sign-in file, or an API key. Claude Code and OpenCode can also point at your own API address.
- Each run records its prompt, token usage and an estimated cost (priced for Claude Code today).

### Watch and step in

<img src="docs/images/runs.jpg" alt="Active runs grouped by ticket, with status, trigger and cost">

- Live status, the agent's task list and subagents, a readable transcript, and the terminal in the browser.
- Finish, Stop, Resume or Cancel. A stopped or idle session is kept on its own disk and resumes where it left off.
- A crashed or lost pod parks the run instead of failing it, and Agent Desk can resume it automatically, up to a set number of tries.

### Runners and capacity

<img src="docs/images/runners.jpg" alt="Runner settings with CPU, memory and runs at once">

- Named runners per project, each with its own CPU, memory, setup script, variables and secrets. Test a setup before you use it.
- CPU and memory limits for the platform, each organization and each project, with a guaranteed share and a maximum. Extra runs wait in a queue that shows why.

### Teams, access and operations

- Organizations and projects. Joining is by invitation only.
- Four roles (owner, admin, member, viewer), granted for a whole organization or one project. A member controls only their own runs.
- Ticket commenters are mapped to Agent Desk users, so a comment starts a run only for someone allowed to.
- Audit logs for the platform, each organization and each project.
- A platform admin area: organizations (including suspend), capacity, sign-in methods, which plugins are on, and the system prompts for ticket and scheduled runs.

## Works with

| Area            | Today                                      | Planned                                  |
| --------------- | ------------------------------------------ | ---------------------------------------- |
| Agents          | Claude Code, OpenAI Codex, OpenCode        | Gemini CLI, GitHub Copilot CLI and more  |
| Code hosts      | GitHub, GitLab                             |                                          |
| Ticket trackers | GitHub Issues, GitLab Issues, Jira, Trello | Other trackers, such as Monday and Asana |
| Sign-in         | GitHub, GitLab, Google, Keycloak, OIDC     |                                          |

Agents, code hosts and trackers are plugins, switched on or off for the platform and for each organization. A new one is a plugin package; see the [docs](https://agent-desk-docs.myairi.app/) and [build-an-agent-plugin.md](docs/runbooks/build-an-agent-plugin.md).

## Beyond software

Agent Desk can run any step you can write as a skill, but today a few things are code-shaped:

- **Every project needs a code repository.** Skills live in it, and each run starts with a checkout of it.
- **Tickets can live elsewhere.** A project can pair its repository with a Jira or Trello board.
- **Board access covers the run's own ticket.** On Jira or Trello, the agent can read its ticket and post comments. The real credentials stay outside the sandbox. For anything else on the board, add your own token as a runner secret.
- **The default prompt talks about tickets and a repository.** A platform admin can rewrite it.

## Vision

Not built yet, and subject to change:

- More agents (Gemini, Grok and others) and more trackers (Monday, Asana and others).
- Templates and integrations for workflows outside software development.
- A supported way to deploy it: releases publish versioned images, but there is no install package or chart yet.

## Security

- **One sandbox per run.** A separate Kubernetes Job, non-root, with all Linux capabilities dropped and no Kubernetes API token.
- **Secrets stay out of the database.** They live in Kubernetes Secrets, and stored run output, transcripts and prompts are redacted.
- **Checked triggers.** Webhook signatures are verified, and a comment starts a run only if its author is mapped to a user allowed to run it.
- **Separated tenants.** Organizations are isolated with Postgres row-level security, and every API route, stream and terminal has a permission check.
- **Reviewed instructions.** Skill changes go through a pull or merge request.

Agents run without permission prompts inside their sandbox. Each runner sets how much of the network its setup and its agent can reach: None, Limited (the default for a new runner) or Full. By default Agent Desk also installs a Kubernetes network policy that blocks private addresses, which works only if your cluster's network plugin enforces it. Give agents only the access you would give the job.

To report a vulnerability, use GitHub's private vulnerability reporting, not a public issue.

## Quick start

Try it on your laptop with a built-in fake provider and fake runner: no GitHub App or Kubernetes needed. You need [devbox](https://www.jetify.com/devbox) and Docker or Podman.

```bash
git clone https://github.com/haicanhdieu/agent-desk.git
cd agent-desk
devbox run dev
```

Then open <http://localhost:5173/auth/dev-login?handle=admin&redirect=/>. To trigger your first run, follow [Run Agent Desk locally](docs/runbooks/local-dev.md). For real agents on a local Kubernetes, see [connect-github-app-local.md](docs/runbooks/connect-github-app-local.md).

## Use a stable release

`main` is where development happens and can be unstable. To run a stable Agent Desk, pin a release from the [releases page](https://github.com/haicanhdieu/agent-desk/releases): clone its tag (`git clone --branch vX.Y.Z https://github.com/haicanhdieu/agent-desk.git`) or the `stable` branch, which holds only promoted changes, or use its images, `ghcr.io/haicanhdieu/agent-desk-{api,worker,web,runner}:X.Y.Z` (linux/arm64). Each release lists its changes and image references. To upgrade, see [releases.md](docs/runbooks/releases.md).

## Learn more

- [Docs](https://agent-desk-docs.myairi.app/)
- [Product brief](docs/product-brief.md): concepts, features, plugins, roles and tenancy
- [Architecture brief](docs/architecture-brief.md): components, data model, code layout and security
- [Runbooks](docs/runbooks/README.md): local setup, tests, connecting providers
- [Architecture decisions](docs/adr/README.md)

## Contributing

Read [AGENTS.md](AGENTS.md) and the [conventions](docs/conventions/README.md) before sending a change.

## License

[Apache License 2.0](LICENSE). If you redistribute this project, keep the copyright notice, include [NOTICE](NOTICE) and state your changes.
