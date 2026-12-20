<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="apps/web/public/agent-desk-horizontal.svg" alt="Agent Desk" width="360">
  </picture>
</p>

<p align="center"><strong>Your ticket board, staffed by coding agents.</strong></p>

<p align="center">
  <a href="https://github.com/haicanhdieu/agent-desk/actions/workflows/ci.yml"><img src="https://github.com/haicanhdieu/agent-desk/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="License"></a>
</p>

<p align="center">
  <a href="https://agent-desk-docs.myairi.app/">Docs</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#security">Security</a>
</p>

<img src="docs/images/run-detail.jpg" alt="A live run: the agent terminal beside its ticket, time and token usage">

## What is Agent Desk?

Agent Desk turns tickets into coding agent runs. Comment `/code-review` on a pull request, or set a schedule, and an agent does the work in its own Kubernetes sandbox. You watch it live, step into its terminal when it needs you, and get the result back on the ticket.

It is for teams that want agents working from the board they already use, with control over who can start what.

> **Status:** proof of concept, moving toward a multi-tenant product. Expect breaking changes.

## How it works

```mermaid
flowchart LR
  A[Ticket comment<br>or schedule] --> B[Spawner]
  B --> C[Sandboxed run]
  C --> D[Result on the ticket]
  C <--> E[Live view and terminal]
```

1. **Write a skill.** A procedure the agent follows, stored in your repository.
2. **Add a spawner.** It says which command or schedule runs which skill, with which agent.
3. **Trigger it.** Comment on a ticket, wait for the schedule, or press **Run now**.
4. **Follow along.** Watch the run, attach to its terminal, or answer its question with `/reply`.

The agent reports back on the ticket. A skill can also have it post the next command, so a build run can hand over to a review run.

## Features

### Watch and step in

<img src="docs/images/runs.jpg" alt="Active runs grouped by ticket, with status, trigger and cost">

Live status, activity and terminal for every run. Stop it, resume it later with its session intact, or cancel it.

### Skills and spawners

<img src="docs/images/spawners.jpg" alt="Spawners that start runs from comment commands">

Manage both in the web app. Every skill edit opens a pull or merge request, so a person reviews each change to what your agents are told.

### Runners and limits

<img src="docs/images/runners.jpg" alt="Runner settings with CPU, memory and runs at once">

Give each project named runners with their own CPU, memory, setup script, variables and secrets. Set capacity limits per organization and project; extra runs wait in a queue.

### Teams and access

Organizations, projects and four roles (owner, admin, member, viewer), with invitations and an audit log.

## Works with

| Area            | Supported                                  |
| --------------- | ------------------------------------------ |
| Agents          | Claude Code, OpenAI Codex, OpenCode        |
| Code hosts      | GitHub, GitLab                             |
| Ticket trackers | GitHub Issues, GitLab Issues, Jira, Trello |
| Sign-in         | GitHub, GitLab, Google, Keycloak, OIDC     |
| Triggers        | Comment commands, schedules, Run now       |

Providers are plugins, switched on or off per platform and per organization.

## Security

- **One sandbox per run.** A separate Kubernetes Job, non-root, with all Linux capabilities dropped and no Kubernetes API token.
- **Secrets stay out of the database.** They live in Kubernetes Secrets, and stored run output is redacted.
- **Checked triggers.** Webhook signatures are verified, and a comment starts a run only if its author is mapped to a user allowed to run it.
- **Separated tenants.** Organizations are isolated with Postgres row-level security, and every API route has a permission check.

Agents run without permission prompts inside their sandbox. Give them only the access you would give the job.

To report a vulnerability, use GitHub's private vulnerability reporting, not a public issue.

## Quick start

Try it on your laptop with a built-in fake provider: no GitHub App or Kubernetes needed. You need [devbox](https://www.jetify.com/devbox) and Docker or Podman.

```bash
git clone https://github.com/haicanhdieu/agent-desk.git
cd agent-desk
devbox run dev
```

Then open <http://localhost:5173/auth/dev-login?handle=admin&redirect=/>. To trigger your first run, follow [Run Agent Desk locally](docs/runbooks/local-dev.md).

## Learn more

- [Docs](https://agent-desk-docs.myairi.app/)
- [Runbooks](docs/runbooks/README.md): local setup, tests, connecting providers
- [Architecture decisions](docs/adr/README.md)

## Contributing

Read [AGENTS.md](AGENTS.md) and the [conventions](docs/conventions/README.md) before sending a change.

## License

[Apache License 2.0](LICENSE). If you redistribute this project, keep the copyright notice, include [NOTICE](NOTICE) and state your changes.
