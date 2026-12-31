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
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#works-with">Works with</a> ·
  <a href="#security">Security</a>
</p>

<img src="docs/images/run-detail.png" alt="A live run: the agent's terminal beside its ticket, runner, time and token usage">

## What is Agent Desk?

Most teams already run their work on a ticket board. Someone writes the problem on a ticket, assigns it to a person, and that person does the job and reports back on the ticket.

Agent Desk lets you give the same ticket to an AI agent. Comment a command such as `/code-build`, and an agent like Claude Code starts in its own sandbox, with your repository checked out and your team's written instructions to follow. It reports back on the ticket. You can watch it work, answer its questions and type into its terminal.

An agent on a laptop works for one person. Agent Desk adds what a team needs around it: a separate machine for each job, credentials that nobody passes around, control over who can start and stop work, and limits on what it uses.

## How it works

```mermaid
flowchart LR
  T["Ticket or pull request"] -- "comment /command" --> D["Agent Desk"]
  S["Schedule or Run now"] --> D
  D -- "starts" --> R["Sandbox<br>agent + repository + skill"]
  R -- "reports back" --> T
  P["People"] -- "watch, answer, step in" --> D
  D <--> R
```

1. **Connect your sources:** a code repository and, if your tickets live elsewhere, a board.
2. **Write a skill:** the instructions for one kind of work, stored in your repository.
3. **Add a spawner:** the rule that says which command or schedule runs which skill, with which agent and on which runner.
4. **Start it:** comment `/code-build` on an issue, or wait for the schedule.
5. **Follow along:** watch the run, answer its question with `/reply` on the ticket, or step into its terminal.

Steps can chain. A skill can tell the agent to comment `/code-review` on the pull request it just opened. That starts the next run, which belongs to the person who owned the first one.

The [product brief](docs/product-brief.md) explains each concept with examples.

## Quick start

Try it on your laptop with a built-in fake provider and fake runner: no GitHub App or Kubernetes needed. You need [devbox](https://www.jetify.com/devbox) and Docker or Podman.

```bash
git clone https://github.com/haicanhdieu/agent-desk.git
cd agent-desk
devbox run dev
```

Then open <http://localhost:5173/auth/dev-login?handle=admin&redirect=/>. To trigger your first run, follow [Run Agent Desk locally](docs/runbooks/local-dev.md). For real agents on a local Kubernetes, see [connect-github-app-local.md](docs/runbooks/connect-github-app-local.md).

## Features

### Start work from a ticket or a schedule

<img src="docs/images/spawners.png" alt="Spawners: four start from ticket commands and two run on a schedule">

- **Commands:** comment on an issue, a pull or merge request, or either, with an optional label filter. Commands work in the repository and on a separate board.
- **Schedules:** set times in your time zone, at least 15 minutes apart, or press **Run now** on a scheduled spawner. These runs need no ticket.
- **Triggers:** choose webhook, polling or no automatic trigger, separately for the repository and the board. Polling works without a public URL.
- **Replies on the ticket:** Agent Desk posts the run's status there, and `/reply` answers an agent that is waiting for you.
- **Guards:** limit the runs per ticket. A second run of the same work on a ticket is refused while the first is active. Every ignored command is listed with the reason.

### Choose the agent and its instructions

- **Several agents per project:** each has its own tool, model and credential, and one is the default. A spawner can pick another agent, model or effort level.
- **Your own accounts:** sign in with a subscription or use an API key. Claude Code, OpenCode and GitHub Copilot CLI can also point at your own API address.
- **Skills:** `SKILL.md` files in your repository, shared by all agents in the project. You can edit them in the web app, and every change opens a pull or merge request for review.
- **Starting points:** project setup offers two starter skills, `code-build` and `code-review`. A spawner can also use a custom prompt instead of a skill.
- **Agent plugins:** plugins that your repository declares for Claude Code, Codex or OpenCode are installed for each new run.

### Watch, answer and step in

<img src="docs/images/runs.png" alt="Runs grouped by ticket: one waits for an answer, two are running, one is queued and one has succeeded">

- **Live view:** the agent's real terminal in your browser, with the tasks and subagents it reports beside it.
- **Transcript:** a saved, readable record that looks like the agent's own command line, subagents included.
- **Control:** Finish, Stop, Resume or Cancel a run, or keep a waiting session open longer.
- **Pause and continue:** a run that waits too long gives its machine back. Reply or resume within the keep time, and it continues where it stopped.
- **Crash recovery:** if a sandbox crashes, the run is paused instead of failed. It can resume by itself, up to a set number of tries.

### Give each job the right sandbox

<img src="docs/images/runners.png" alt="Runner settings: environment variables, and secrets in Setup only, Gateway and Exposed mode">

- **Runners:** named setups with their own CPU, memory, variables, secrets and setup script. Test a setup before you use it.
- **Network access:** None, Limited or Full, set separately for setup and for the agent. New runners start at Limited, and a run lists the sites that were blocked.
- **Secrets:** each secret has one of three modes.

| Mode       | What the agent can see                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------- |
| Gateway    | A placeholder. The real value is added outside the sandbox, only for the sites you list           |
| Setup only | Nothing, unless your setup script saves it. The value is there only while the sandbox is prepared |
| Exposed    | The real value. An organization can restrict or forbid this mode                                  |

### Control capacity and cost

<img src="docs/images/limits.png" alt="Project limits: runs per ticket, run time, pause after no activity and how long sessions are kept">

- **Capacity:** CPU and memory limits for the platform, each organization and each project, with a guaranteed share and a maximum. Unused capacity can be borrowed. Runs that don't fit wait in a queue that shows why.
- **Run limits:** how long a run may work, how long it may wait for you, and how long its session is kept.
- **Usage:** Claude Code runs show tokens and an estimated cost. OpenCode, Gemini CLI and GitHub Copilot CLI runs show tokens only, and Codex runs show neither yet.

### Manage people and access

- **Organizations and projects:** people join by invitation only.
- **Four roles:** owner, admin, member and viewer. Admin, member and viewer can be given for one project. A member controls only their own runs.
- **Ticket commands follow the same rules:** a comment starts a run only if its author is matched to an Agent Desk user who may start runs.
- **Audit logs:** for the platform, each organization and each project.
- **Platform admin area:** organizations, capacity, sign-in methods, plugins, and the system prompts for ticket and scheduled runs.

## Works with

| Area          | Today                                                               | Planned       |
| ------------- | ------------------------------------------------------------------- | ------------- |
| Agents        | Claude Code, OpenAI Codex, OpenCode, Gemini CLI, GitHub Copilot CLI |               |
| Code hosts    | GitHub, GitLab                                                      |               |
| Ticket boards | GitHub Issues, GitLab Issues, Jira Cloud, Trello                    | Monday, Asana |
| Sign-in       | GitHub, GitLab, Google, Keycloak, any OpenID Connect provider       |               |

Agents, code hosts and boards are plugins, which can be switched off for the platform or for one organization. A new installation starts with GitHub and the five agents, and the operator adds GitLab, Jira and Trello in the configuration. A platform admin sets up the sign-in methods.

The [connection guides](docs/user-guides/README.md) show how to connect each one. Gemini CLI and GitHub Copilot CLI were tested against stand-in vendor servers only, not checked with a real account. To add an agent, see [build-an-agent-plugin.md](docs/runbooks/build-an-agent-plugin.md).

### Work outside software

Agent Desk can run any step you can write as a skill. Today a few things still assume code:

- Every project needs a code repository, because skills live there and each run starts with a checkout of it. Tickets can live on a Jira or Trello board.
- On Jira and Trello, the agent can read its own ticket and post comments. For anything else on the board, add your own token as a runner secret.
- The default prompt talks about tickets and a repository. A platform admin can rewrite it.

## Security

- **One sandbox per run:** a separate Kubernetes Job that runs as non-root, with all Linux capabilities dropped and no Kubernetes API token.
- **Credentials stay outside:** in production, the sandbox gets placeholders for the code host, board and model credentials. A separate service adds the real ones to the requests a run may make.
- **Secrets stay out of the database:** they live in Kubernetes Secrets, and known secret values are removed from saved output, transcripts and prompts.
- **Checked triggers:** webhook signatures are verified before Agent Desk acts on a delivery.
- **Separated customers:** Postgres row-level security keeps organizations apart, and every API route, live stream and terminal has a permission check.

**What to know before you give agents access:**

- Claude Code, Codex, Gemini CLI and GitHub Copilot CLI run without permission prompts inside the sandbox, and a ticket can contain text written by a stranger. Give a run only the access you would give the job.
- An agent can use its connection for as long as the run lives. On GitHub, that can include merging a pull request.
- Blocking private network addresses needs a cluster network plugin that enforces network policies. Limited and None network access need [prepared servers](docs/runbooks/platform-setup.md#preparing-the-servers), and have been tested in containers but not yet on a real Kubernetes cluster.

The [architecture brief](docs/architecture-brief.md#6-security) covers the design and its known gaps. To report a vulnerability, use GitHub's private vulnerability reporting, not a public issue.

## Run your own

There is no install package or Helm chart yet, so you provide the deployment: Postgres, Temporal, and a Kubernetes cluster for the runs. Start with [Set up the platform](docs/runbooks/platform-setup.md).

`main` is where development happens and can be unstable. For a stable version, pick one from the [releases page](https://github.com/haicanhdieu/agent-desk/releases). Each release lists its changes and its images, `ghcr.io/haicanhdieu/agent-desk-{api,worker,web,runner}:X.Y.Z` (linux/arm64 only for now). To read the matching code, clone its tag:

```bash
git clone --branch vX.Y.Z https://github.com/haicanhdieu/agent-desk.git
```

The `stable` branch holds only changes chosen for a release. To upgrade, see [releases.md](docs/runbooks/releases.md).

## Roadmap

Not built yet, and subject to change:

- More agents and more ticket boards, as listed under [Works with](#works-with).
- Templates and integrations for work outside software development.
- An install package, so you don't have to write the deployment yourself.

## Learn more

- [Docs site](https://agent-desk-docs.myairi.app/)
- [Product brief](docs/product-brief.md): concepts, features, plugins, roles and tenancy
- [Architecture brief](docs/architecture-brief.md): components, data model, code layout and security
- [Connection guides](docs/user-guides/README.md): GitHub, GitLab, Jira, Trello, agents and sign-in
- [Runbooks](docs/runbooks/README.md): local setup, tests, platform setup and releases
- [Architecture decisions](docs/adr/README.md)

## Contributing

Read [AGENTS.md](AGENTS.md) and the [conventions](docs/conventions/README.md) before sending a change.

## License

[Apache License 2.0](LICENSE). If you redistribute this project, keep the copyright notice, include [NOTICE](NOTICE) and state your changes.
