# Changelog

## [0.1.1](https://github.com/haicanhdieu/agent-desk/compare/v0.1.0...v0.1.1) (2026-12-24)


### Features

* **claude-agent:** pin Claude Code 2.1.357 ([#647](https://github.com/haicanhdieu/agent-desk/issues/647)) ([0219e4e](https://github.com/haicanhdieu/agent-desk/commit/0219e4e83b8df0fd415a59b5793f903d50ac83ed))
* **core:** run every plugin through the credential broker ([#639](https://github.com/haicanhdieu/agent-desk/issues/639)) ([631c0b6](https://github.com/haicanhdieu/agent-desk/commit/631c0b612b6b5d48ca03b1ddb26b64fe20a3d796))
* **core:** run pods and providers through the credential broker ([#616](https://github.com/haicanhdieu/agent-desk/issues/616)) ([97f712b](https://github.com/haicanhdieu/agent-desk/commit/97f712b8519a3bd985de7199c1ca8fb9be52cd53))
* **opencode-agent:** pin OpenCode 2.6.7 ([#642](https://github.com/haicanhdieu/agent-desk/issues/642)) ([c94b482](https://github.com/haicanhdieu/agent-desk/commit/c94b482566772ee7d3b9d890df8384b7343cc270))
* **web:** reorder the project side menu and compact its footer ([#629](https://github.com/haicanhdieu/agent-desk/issues/629)) ([6173d28](https://github.com/haicanhdieu/agent-desk/commit/6173d285e6f61b64b70c3fd3248dfab0b0d73c43))
* **worker:** cut run pods over to the credential broker ([#627](https://github.com/haicanhdieu/agent-desk/issues/627)) ([a04b29c](https://github.com/haicanhdieu/agent-desk/commit/a04b29cdbcbc261eb0978e67f1d4a4eef7c46a18))


### Bug fixes

* **api:** group a PR under the issue whose run opened it ([#618](https://github.com/haicanhdieu/agent-desk/issues/618)) ([557216c](https://github.com/haicanhdieu/agent-desk/commit/557216c91829f694a0f88013bd444b634db40143))
* **api:** replace the spawner schedule spec on update ([#623](https://github.com/haicanhdieu/agent-desk/issues/623)) ([399163a](https://github.com/haicanhdieu/agent-desk/commit/399163a73bcb94d079bbc02c1a4d590b00478a41))
* **core:** send broker requests that match no route without a credential ([#635](https://github.com/haicanhdieu/agent-desk/issues/635)) ([dbbb6b0](https://github.com/haicanhdieu/agent-desk/commit/dbbb6b05cd5b183cc03f499f99b1721ecd2055f9))
* **plugins:** show setup help and links on GitHub and GitLab forms ([#626](https://github.com/haicanhdieu/agent-desk/issues/626)) ([975c599](https://github.com/haicanhdieu/agent-desk/commit/975c599368f3c9e057bf2e2b5c837d0a154a8687))
* **runner:** link a /command posted in a call with other comments ([#652](https://github.com/haicanhdieu/agent-desk/issues/652)) ([dee6358](https://github.com/haicanhdieu/agent-desk/commit/dee6358f5e0a45cd450962978c4e3489f8d4ce0e))
* **runner:** wait for the broker before the first clone ([#637](https://github.com/haicanhdieu/agent-desk/issues/637)) ([8067836](https://github.com/haicanhdieu/agent-desk/commit/80678360fa7d207f3657f84aa118d4d158036432))
* **web:** draw the issue icon as a ticket instead of a circle with a dot ([#643](https://github.com/haicanhdieu/agent-desk/issues/643)) ([d3b402b](https://github.com/haicanhdieu/agent-desk/commit/d3b402be47af41c6e73aac2b7fa38242e2dff9e9))
* **web:** explain the refused personal token and name its setting ([#657](https://github.com/haicanhdieu/agent-desk/issues/657)) ([de1e00e](https://github.com/haicanhdieu/agent-desk/commit/de1e00e1fb096ec79554a17da86c75e056c78f6d))
* **web:** make the sidebar repository and board names the links ([#624](https://github.com/haicanhdieu/agent-desk/issues/624)) ([3c8a283](https://github.com/haicanhdieu/agent-desk/commit/3c8a283ffc4fe3e30455688375b663a8219e9523))
* **web:** show only the total duration for finished runs in the run list ([#658](https://github.com/haicanhdieu/agent-desk/issues/658)) ([26313a8](https://github.com/haicanhdieu/agent-desk/commit/26313a88a03389927ac50a4afd4b46c9b6254565))
* **worker:** comment re-wrap; docs(adr): failed reopen restore ([4a2a128](https://github.com/haicanhdieu/agent-desk/commit/4a2a1286d5453f1ac85f11606873c00d365044c3))
* **worker:** count run time per runner pod, not across pauses ([#644](https://github.com/haicanhdieu/agent-desk/issues/644)) ([4a2a128](https://github.com/haicanhdieu/agent-desk/commit/4a2a1286d5453f1ac85f11606873c00d365044c3))
* **worker:** install the Kubernetes client the broker entrypoint imports ([#631](https://github.com/haicanhdieu/agent-desk/issues/631)) ([528007b](https://github.com/haicanhdieu/agent-desk/commit/528007b1d9a65dcd498d3a74d3847f47f45977dd)), closes [#603](https://github.com/haicanhdieu/agent-desk/issues/603)

## 0.1.0 (2026-12-22)


### Features

* **ci:** publish versioned releases with release-please ([#597](https://github.com/haicanhdieu/agent-desk/issues/597)) ([525ac6d](https://github.com/haicanhdieu/agent-desk/commit/525ac6dd45a1ea3957890a0f410d9f0b57cc30d9))
* **contracts:** hold bot commands until a run claims the comment ([#612](https://github.com/haicanhdieu/agent-desk/issues/612)) ([ec0d58d](https://github.com/haicanhdieu/agent-desk/commit/ec0d58d2f1c59a88a44bd71454a78b36de32d86d))
* **core:** credential broker foundation, not wired to runs ([#609](https://github.com/haicanhdieu/agent-desk/issues/609)) ([87505f0](https://github.com/haicanhdieu/agent-desk/commit/87505f020d6405008ce25088220700e30c0bb4c5))


### Bug fixes

* **api:** harden dev login, sign-in rate limits, redaction and run pod runtime ([#594](https://github.com/haicanhdieu/agent-desk/issues/594)) ([59e8bd2](https://github.com/haicanhdieu/agent-desk/commit/59e8bd26c377e1a12e43ef75f926270730881a09))
* **contracts:** show CPU, RAM and free runs per spawner on Runs ([#596](https://github.com/haicanhdieu/agent-desk/issues/596)) ([10732c2](https://github.com/haicanhdieu/agent-desk/commit/10732c205da33af2fb844773d4e73ab01e825a04))
