# 0049. Skills are stored once in `.agent/skills`; each agent's folder holds a symlink to it

- Status: Accepted
- Date: 2026-12-07
- Source: issue #432

## Context

A skill used to live in the default agent's own folder (`.claude/skills`, `.agents/skills`, `.opencode/skills`), so a project with several agents either had a skill for one agent only or a copy per agent.

## Decision

- **One store.** A new skill is `.agent/skills/<name>/SKILL.md`. The contracts name the folder (`SKILL_STORE_FOLDER`), the link folder of each agent kind (`skillLinkFolder`) and the relative link target (`skillLinkTarget`, for example `../../.agent/skills/<name>`). Plugins repeat the folder and target helper in `plugin-sdk` (a plugin may not import contracts); a core test pins that both agree.
- **One link per agent folder.** Creating a skill commits the file and a symlink (git mode 120000) in the folder of every configured agent, as one change. Agents that share a folder share one link. A path that exists and is not the expected link is a conflict: it is reported and never overwritten. Delete removes the shared skill and only the links that resolve to it.
- **Repair on the Skills page.** `GET /api/projects/:id/skill-links` (`skill:read`, project) reports each agent's links; `POST` (`skill:update`, project) creates the missing links of one agent. No new permission, so no role migration. The branch policy is the one of a skill write: a commit, or a change request on a protected branch.
- **Existing skills stay.** Skills in the provider folders are still listed and read after the shared store, and are edited and deleted where they are. Nothing is moved or deleted by this change.
- **How a link is written.** GitHub: the Git Data API (blob, tree entry with mode 120000, commit, a non-forced ref update). GitLab: its commits API cannot create a symlink, so the API process runs `git` in a throwaway clone (commit with mode 120000, push without force). The token goes only in the environment of the git process (an HTTP header), never in an argument, URL or file. The API image now contains `git` (human-approved, issue #432).

## Consequences

The API image gains the `git` package and `ca-certificates`. GitLab writes that carry links need network access from the API to the GitLab host. The GitLab link check assumes the repository files API returns a symlink blob's content (its target); a real GitLab run is needed to confirm it.
