# 0112. Skills store and writes

- Status: Accepted
- Last verified: 2026-12-16 against 687979dc5a5c1ebd50f499e5ef4eadc63501b60c
- Replaces: ADR-0049 (old number, for search)

## Scope

Where skills live in a repository, how Agent Desk reads, writes and links them, and who may. Skills are files in the project's repository, not database rows. Rules that run a skill are in [0111](0111-agents-models-prompts-usage.md); plugins in [0105](0105-provider-plugins-and-connections.md).

## Access

All project level; `packages/contracts/src/route-access.ts`.

| Route                              | Permission     |
| ---------------------------------- | -------------- |
| List, get, link status             | `skill:read`   |
| Create, edit, create missing links | `skill:update` |
| Delete                             | `skill:delete` |

The tenant data touched is the project row, its agents and its code connection's repository.

## Decision

### Layout

- A new skill MUST be `.agent/skills/<name>/SKILL.md`; names match `^[a-z0-9-]+$`. `packages/contracts/src/skill-store.ts`, `packages/contracts/src/schemas/common.ts`
- Each configured agent's own folder (`.claude/skills`, `.agents/skills`, `.opencode/skills`) holds a relative symlink `<folder>/<name>` to the store. Agents sharing a folder share one link. `packages/contracts/src/skill-store.ts`
- Plugins MUST NOT import contracts, so the store folder and link target helper are repeated in the SDK; keep both in step; `packages/core/test/providers/skill-link-target.test.ts` checks this. `packages/plugin-sdk/src/skills.ts`
- A link MUST point at exactly `.agent/skills/<name>`; plugins check this before writing. `packages/plugin-sdk/src/skills.ts`
- Reads search the shared store first, then the folders the project's default agent kind loads. The first folder with a name wins. `apps/api/src/skills/skills.service.ts`
- Skills already in agent folders stay where they are and are edited and deleted there. `plugins/github-scm/src/skills.ts`, `plugins/gitlab-scm/src/skills.ts`

### Writes

- Creating a shared skill MUST commit the file and its links together. A taken link path is a conflict and nothing is written. `plugins/github-scm/src/skills.ts`, `plugins/gitlab-scm/src/skills.ts`
- A path that exists and is not the expected link MUST NOT be overwritten. A link folder that is itself a symlink is never written through. `plugins/github-scm/src/skills.ts`
- Deleting a shared skill removes the file and only the links that resolve to it, in one commit. `plugins/github-scm/src/skills.ts`
- Missing links are reported by `GET /api/projects/:projectId/skill-links` and created per agent by `POST`; conflicts are only reported. `apps/api/src/skills/skills.service.ts`
- An edit MUST send the `sha` it read; a different current sha is a conflict (409). `plugins/github-scm/src/skills.ts`
- Every skill write (create, update, delete, link) goes to a new branch `agent-desk/skill-<action>-<name>-<suffix>` and opens a change request, whether or not the default branch is protected, so a person reviews each change to the agent's instructions. Nothing is committed to the default branch; a failed write is never retried another way. `plugins/github-scm/src/skills.ts`, `plugins/gitlab-scm/src/skills.ts`
- The response schema is a union of `commit` and `change_request`, but both plugins now return only `change_request`. The skill on the default branch is unchanged until a change request is merged. `packages/contracts/src/schemas/skills.ts`
- Pushes and ref updates MUST NOT force. `plugins/github-scm/src/skills.ts`, `plugins/gitlab-scm/src/git.ts`
- Provider error text MUST NOT reach the client. `apps/api/src/skills/skills.service.ts`

### Per provider

- GitHub writes one regular file with the contents API, and any commit carrying links with the Git Data API (tree mode 120000, fast-forward ref update). `plugins/github-scm/src/skills.ts`
- GitLab writes one regular file with the commits API. Its API cannot create a symlink, so link commits run `git` in a throwaway clone inside the API process. `plugins/gitlab-scm/src/git.ts`
- That clone MUST pass the token only in `GIT_CONFIG_*` env (an HTTP header), never in an argument, URL or file, with redirects off, and MUST refuse unsafe paths and symlinked parent folders. The directory is removed afterwards. `plugins/gitlab-scm/src/git.ts`
- The API image therefore ships `git` and `ca-certificates`. `apps/api/Dockerfile`

## Why

One copy serves every agent in a project, and symlinks let each CLI load it from its own folder without drifting copies. A change request respects the repository's own review rule. Rejected: one copy per agent folder.

## Consequences and known gaps

- GitLab edits compare the `sha` before committing but do not send it with the commit, so a change made in between is overwritten.
- A failed GitLab change request can leave its branch behind; GitHub tries to delete it.
- GitHub follows symlinked skill files and folders when reading; the GitLab store does not.
- A GitLab link check assumes the files API returns a symlink's target as its content; this needs a real GitLab to confirm.
- Saving a skill rule checks that the skill exists in the default agent's folders, even when the rule names another agent.
- GitLab link commits need network access from the API to the GitLab host.

## Related

[0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0111](0111-agents-models-prompts-usage.md), [0113](0113-build-ci-and-deployment.md). Issue #432.
