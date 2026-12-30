# Spec sections (phase 2)

The Spec writer writes the spec in this outline, from the area files the human confirmed at gate AR. `<…>` are slots; no slot survives into the file. A part with nothing in it says so in one line ("No schema change.", "No new endpoint."); it is never dropped.

## Spec outline

Sections in this order. `## UI and Storybook` only when the ui-ux area is active; `## E2E requirements` is added later by phase 5, at the end.

````markdown
# <Topic> design

Status: draft. Sensitive paths: <none | each one touched>.
Source: <issue #<n> | file | text>

## Summary

<the user problem and what changes for whom; at most 5 lines>

### User and data flow

```mermaid
flowchart TD
    subgraph key["Key"]
        direction LR
        k1["existing"] ~~~ k2["modified"] ~~~ k3["new"]
    end
    subgraph people["People"]
        <USER>(["<role>"])
    end
    subgraph ours["Agent Desk (our system)"]
        direction TB
        subgraph web["Web app · <area>"]
            <SCREEN>["<screen or tab>"]
        end
        subgraph api["Backend · API"]
            <MODULE>["<module>"]
        end
        subgraph data["Data"]
            <TABLE>[("<table>")]
        end
        subgraph work["Backend · Worker"]
            <JOB>["<what it does here>"]
        end
        subgraph infra["Infra · Kubernetes"]
            <POD>["<pod: container>"]
        end
    end
    subgraph third["Third party (outside our system)"]
        <EXTERNAL>["<service>"]
    end
    key ~~~ people
    <USER> ==>|"1 <does what>"| <SCREEN>
    <SCREEN> -->|"2 <what moves>"| <MODULE>
    <MODULE> --o|"<n> <result the user sees>"| <SCREEN>
    classDef existing fill:#f6f8fa,stroke:#6e7781,stroke-width:1px,color:#1f2328
    classDef modified fill:#ffd866,stroke:#9a6700,stroke-width:3px,color:#1f2328
    classDef new fill:#116329,stroke:#4ac26b,stroke-width:5px,color:#ffffff
    classDef layer fill:transparent,stroke:#8c959f
    class <every existing node>,k1 existing
    class <every modified node>,k2 modified
    class <every new node>,k3 new
    class key,people,ours,web,api,data,work,infra,third layer
    style ours fill:transparent,stroke:#8c959f,stroke-width:3px
    style third fill:transparent,stroke:#8c959f,stroke-width:3px,stroke-dasharray:6 4
```

## Business rules

<from the business area>

## Architecture

<from the architecture area>

## UI and Storybook

<from the ui-ux area>

## Testing

<from the testing area>

## Today and what to build

<from the developer area>

## Needs approval

- <dependency>: <what for>. <approved by the human | refused | undecided>

## Agent calls

- Agent call: <decision> (<area>: <one-line reason>)

## Open questions

- <anything still open, and who must answer it; or "None.">
````

Leave out `## Needs approval` when no dependency is proposed.

## User and data flow diagram

Every spec has it, under `## Summary`: one Mermaid `flowchart TD` of the whole path as the system will be after the change, from who starts it to where it takes effect and what the user then sees. The subsection holds only the diagram: no text, list or notes around it.

- **Complete path.** Draw every component a request or piece of data passes through, touched by the change or not. Before drawing, trace each hop from source to destination in the current code, the ADRs and `docs/architecture-brief.md`. An arrow never skips a component: a request that needs a credential goes through the credential broker to the outside site, never straight there. "Unchanged" is no reason to leave a part out. Draw every branch that changes where data goes, such as a bypass.
- **Start.** Begin at the person's action or the outside trigger (webhook, schedule, CLI call), not at the first changed part.
- **Existing, modified, new** is shown by the node's class (exactly one per node), never by words in a label. A thick arrow is a new or modified step, a thin one an existing step. A result the user sees has a round end: `==o` new or modified, `--o` existing. Copy the `Key` and the `classDef` lines as they are.
- **Layers.** Every component sits in a labelled `subgraph`, in flow order: People; Web app (screens, by area); Backend (API, worker, other services, by area); Data (tables, stores); Infra (Kubernetes, the run pod and its containers); Third party. Leave out a group with nothing in it, with its name in the `class … layer` line and its `style` line (a leftover `style` line draws a stray box).
- **Boundary.** Everything we run is inside one `Agent Desk (our system)` subgraph with a thick border; third parties are outside it, dashed.
- **Arrow labels** are numbered in flow order (`13a`, `13b` for a branch) and make sense on their own in a few plain words: what is done or what moves, and for a branch, when.
- **Layout.** Arrows run downwards, except results. To avoid a backward arrow, split a layer by job (Backend · API above Data, Backend · Worker below it). Keep `direction TB` in the `ours` group. Reorder nodes and arrows until few or no arrows cross and it reads at about 900px wide.
- **Names** are the real ones. Nothing stored: no Data group. Internal only: start at the caller or job and end at what it affects. Never invent a screen or table, and never drop the diagram.

Example, modelled on the change that added secret modes and the organization's rule for Exposed secrets, drawn on today's system:

```mermaid
flowchart TD
    subgraph key["Key"]
        direction LR
        k1["existing"] ~~~ k2["modified"] ~~~ k3["new"]
    end
    subgraph people["People"]
        owner(["Organization owner"])
        admin(["Project admin"])
    end
    subgraph ours["Agent Desk (our system)"]
        direction TB
        subgraph web["Web app"]
            general["Settings › General"]
            tab["Runners › Environment"]
        end
        subgraph api["Backend · API"]
            policy["Secret policy"]
            env["Runner env"]
        end
        subgraph data["Data"]
            rule[("org_secret_policies")]
            store[("Secret store")]
            vars[("project_env_vars")]
        end
        subgraph work["Backend · Worker"]
            start["Run start"]
        end
        subgraph infra["Infra · Kubernetes"]
            agent["Run pod: agent"]
            gateway["Run pod: gateway sidecar"]
            broker["Credential broker"]
        end
    end
    subgraph third["Third party (outside our system)"]
        site["Outside site"]
    end
    key ~~~ people
    owner ==>|"1 sets rule for Exposed secrets"| general
    general ==>|"2 saves rule"| policy
    policy ==>|"3 stores rule"| rule
    admin ==>|"4 adds secret, picks mode"| tab
    tab ==>|"5 saves secret"| env
    env ==>|"6 checks rule"| rule
    env -->|"7 stores value"| store
    env ==>|"8 stores mode, sites"| vars
    env ==o|"9 shows mode, or refusal"| tab
    rule ==>|"10a reads rule"| start
    store -->|"10b reads value"| start
    vars ==>|"10c reads mode, sites"| start
    start ==>|"11 Gateway mode: real value, allowed sites"| broker
    start ==>|"12 placeholder, or real value if Exposed"| agent
    agent -->|"13b full network, site needs credential"| broker
    agent -->|"13a limited network"| gateway
    gateway -->|"14a site needs credential"| broker
    gateway -->|"14b other allowed site"| site
    agent -->|"13c full network, other site"| site
    broker -->|"15 adds real value"| site
    classDef existing fill:#f6f8fa,stroke:#6e7781,stroke-width:1px,color:#1f2328
    classDef modified fill:#ffd866,stroke:#9a6700,stroke-width:3px,color:#1f2328
    classDef new fill:#116329,stroke:#4ac26b,stroke-width:5px,color:#ffffff
    classDef layer fill:transparent,stroke:#8c959f
    class owner,admin,store,agent,gateway,broker,site,k1 existing
    class general,tab,env,vars,start,k2 modified
    class policy,rule,k3 new
    class people,ours,web,api,data,work,infra,third,key layer
    style ours fill:transparent,stroke:#8c959f,stroke-width:3px
    style third fill:transparent,stroke:#8c959f,stroke-width:3px,stroke-dasharray:6 4
```

## Business rules section

```markdown
## Business rules

Confirmed by the human at planning time.

### Goal

<GOAL>

### Actors

| Actor | May do |
| ----- | ------ |

### Rules

Surface: <UI | API | CLI | webhook | …> (<why it is the outermost surface the change reaches>)

| Id   | Category   | Rule                                                          |
| ---- | ---------- | ------------------------------------------------------------- |
| BR-1 | <category> | When <condition>, <actor> <does what> → <what they then see>. |

### Not observable

<each decision no user can see at the surface, why, and the rule that covers its effect if any; or "None.">

### States

<each state move, allowed or forbidden, and who or what makes it; or "No state change.">

### Limits and validation

<each input: format, required, limits, defaults; or "No new input.">

### Edge cases

<each edge case and its outcome>

### Tenancy and permission

<who may see and change what, and the org/project scope>

### Lifecycle, compatibility and side effects

<create, change, delete, retention, audit; existing data and behaviour; what a user sees happen; or "No change.">

### Out of scope

<only what the requirement states; or "None stated.">
```

## Architecture section

````markdown
## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    <PART_A>["<part> (<package/app>)"] -->|"<what flows>"| <PART_B>
```

<the parts and the flow between them, by layer; where each piece lives (packages/contracts, packages/db, packages/core, apps/api, apps/worker, apps/web, runner)>

### Data model

Migration: <the new migration that adds these changes | "No schema change.">

```mermaid
erDiagram
    <ENTITY_A> ||--o{ <ENTITY_B> : "<relationship>"
```

#### <entity / table name> (<new | changed>; scope: <org | project>)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |

RLS: <policy and tenant scope | "unchanged">

<one `####` block per new or changed entity>

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |

<WebSocket and webhook changes, with their auth and signature check>

Naming: every path follows `docs/conventions/backend.md` §12 <| or the existing paths it keeps as they are>.

### Folder structure

```text
<package root>/
├── <folder>/
│   ├── <new-file>.ts          # A  <what it holds>
│   └── <changed-file>.ts      # M  <what changes>
└── <removed-file>.ts          # D
```

<one tree per package touched; a moved file is `R <old path> → <new path>`>

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |

<or "No config change.">

### Other decisions

<events, workflows, sensitive paths touched, ADR needed>

Docs to update: <each doc file and what changes in it | "No doc change: <reason>">
````

Overview: the Mermaid `flowchart` is high level: each part the change touches (web, api, worker, runner, Postgres, Temporal, Kubernetes, external services), grouped by layer with `subgraph` when it helps, and the calls or data flows between them as labelled arrows. Mark new or changed parts distinctly (e.g. `classDef new`, `classDef changed`). Keep it to the parts this change involves; detail stays in the text below it.

Data model: the Mermaid `erDiagram` is high level: each new or changed entity, the existing entities it relates to, and the relationships with their cardinality; field lists stay in the tables. Mark new entities in the relationship label or a `%%` comment. `Change` is `added`, `changed` (say from what) or `removed`; list only new, changed or removed fields of an existing table, and every field of a new one.

API: `Path` is the full path as it goes into `routes.*` in `packages/contracts`, and it follows `backend.md` §12: plural nouns, lowercase-hyphen, no verbs or CRUD words, resource-named params (`:runId`), no org id, filters and paging in the query, non-CRUD actions as a `POST` to a noun sub-resource. A path that breaks it is a spec defect, not a choice.

Folder structure: from the architecture area's `FILES:` field, every line of it. Only the folders on the way to a changed file are shown, from the package root (`apps/api/`, `packages/core/`, …), with unchanged siblings left out. Each changed file ends with its mark: `A` added, `M` changed, `R` moved, `D` removed, then a few words on what it holds or what changes. Tests, stories, fixtures and the migration are in it.

Configuration: `Kind` is `env var`, `setting`, `feature flag` (only a mechanism the repo already has) or `secret`. A secret is listed by name only, never its value (rule 5), with `Where it is set` naming the SecretStore entry or k8s Secret. `Where it is set` names the file or system (`.env.example`, Helm values, devbox, `packages/core` config schema, …).

`Approval` is `existing`, or `approved by the human` / `refused` as recorded in `answers.md`. A new library is also listed under `## Needs approval`.

## UI and Storybook section

Written into every spec whose ui-ux area is active, whether or not next stories were drawn.

```markdown
## UI and Storybook

Screens and components this changes: <each one, with the states it gains or changes>

User flows: <each flow, step by step>

Copy: <each label and message decided>

Next stories: <"`apps/web/design/next-stories/<slug>/`: <title>#<export>, …" | "skipped by the human at planning time">

**Blocker: stories first.** <With next stories: "The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts." | Without: "Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, with each new screen story listed in `screens/storyIds.ts` `screenStories`."> No UI implementation work begins until that is done.
```

## Testing section

```markdown
## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |

Rule is the `BR-<n>` the row proves, or `—` for a behaviour no user sees. Every `BR-<n>` of `## Business rules` has a row. Layer is unit, integration, contract, component/story, or e2e. E2E env is `mock`, `local` or `—` (then the rule is under "Not provable by e2e").

### Not provable by e2e

<each behaviour, the reason, and the layer that proves it; or "None.">

### Fakes and fixtures

<each fake or fixture: existing or new; or "None new.">

### Security tests

<cross-tenant denial, authz, signature, redaction tests; or "None apply.">

### Coverage risks

<where the coverage gate could drop and which tests cover it; or "None.">
```

## Today and what to build section

```markdown
## Today and what to build

Confirmed by the human at planning time. Checked against the code at `<short sha of the worktree's HEAD>`.

### Today

| Part of the requirement | Today                      | What the code does now | Where         |
| ----------------------- | -------------------------- | ---------------------- | ------------- |
| <part>                  | exists, partial or missing | <one line>             | `<path:line>` |

### Work items

| Id   | Build or change | Today          | Where               | For                       |
| ---- | --------------- | -------------- | ------------------- | ------------------------- |
| WI-1 | <what>          | <what's there> | `<package or path>` | <BR-<n>, design decision> |

### Reuse

<each existing piece, its path and the work item that uses it; or "None.">

### Could break

<each caller or feature, why, and what protects it; or "None.">

### Rollout and setup

<old data, running workflows, old pods, deploy order, env and setup; or "Nothing special.">

### Order and size

<what comes first and why; one PR, or where to split>

### Checked

<each technical doubt, what was run or read, and the result; or "None.">
```

The plan covers every `WI-<n>` with a task. Ids are the developer area's, unchanged.
