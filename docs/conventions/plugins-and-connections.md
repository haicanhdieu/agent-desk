# Plugins and connections

The product concept behind plugins, enablement and connections, so nav, settings and plugin work all use one model. The rules as built (routes, storage, hard disable) are in [ADR-0114](../adr/0114-plugin-availability.md); plugin parts and credentials are in [ADR-0105](../adr/0105-provider-plugins-and-connections.md). This doc does not restate them.

**Applies to:** any work on nav, settings, connections, or plugin UI or logic (`apps/web`, `apps/api/src/plugins`, `apps/api/src/connections`, `packages/core/src/plugins`).

## 1. The model

- A **plugin** is one installed capability package. Its **kinds** are `agent`, `repo` and `board` today; more kinds will come. A kind comes from what the plugin offers, never from a stored value (ADR-0114).
- **Enablement runs top down:** a platform admin enables a plugin for the deployment, an org admin enables it for the org, and then a project may use it. A project never sees a plugin its org has not enabled.
- **Connecting is how a project uses a plugin:** a project admin connects an enabled plugin with real credentials on the project's **Connections** page. Agent, repo and board plugins are all connected there.
- After connecting, the project picks what to use from its connections (the repository, the board) and configures it.

## 2. Vocabulary

| Word        | Means                                                                       | Not                                    |
| ----------- | --------------------------------------------------------------------------- | -------------------------------------- |
| plugin      | the installed package that can be enabled or disabled (Plugins pages)       | a project's saved credentials          |
| kind        | what a plugin offers: `agent`, `repo`, `board`, ...                         | a separate page or menu per kind       |
| connection  | one project's link to an enabled plugin, with its credentials (Connections) | the plugin itself                      |
| agent       | a plugin of kind `agent`, connected like any other plugin                   | a top-level area with its own nav item |
| repo plugin | an add-on of a coding tool's CLI, listed in the repository's own config     | an Agent Desk plugin                   |

## 3. Rules

- **MUST NOT** add a standalone page or nav item for one plugin kind (no "Agents", "Repos" or "Boards" menu). Why: every kind is enabled on Plugins and connected on Connections; a per-kind page splits one flow in two. A new kind joins the same two places.
- **MUST** keep enablement (Plugins, platform and org) and credentials (Connections, project) on separate pages. Why: different people own them, with different permissions (ADR-0104).
- **MUST** use the words in §2 in UI copy, code names and docs. Why: "connector", "agent" and "plugin" used loosely is how earlier designs went wrong.
- **SHOULD** tell a project admin when a plugin they need is not enabled for the org, instead of hiding it with no reason. Why: a plugin that is missing with no explanation leaves the admin guessing. ADR-0114 lists the org-admin side as a known gap: the org plugin list leaves out a platform-disabled plugin, so an org admin cannot see why it is missing.

- **MUST** keep how an agent reads repo plugins in its own agent plugin (`pluginConfigPaths`, `previewPlugins`); the apps and `core` name no agent's config file or format. Why: a new agent then needs no change outside its package (ADR-0105, ADR-0114).

## Related

- [ADR-0114](../adr/0114-plugin-availability.md), [ADR-0105](../adr/0105-provider-plugins-and-connections.md), [ADR-0104](../adr/0104-access-control-rbac.md)
- Sidebar rules: [frontend.md](frontend.md) §13
