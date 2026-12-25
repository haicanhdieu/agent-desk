# Changelog

## [0.2.0](https://github.com/haicanhdieu/agent-desk/compare/v0.1.0...v0.2.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **contracts:** always allow personal access tokens for runs ([#667](https://github.com/haicanhdieu/agent-desk/issues/667))

### Features

* **ci:** release from a stable branch that takes chosen main commits ([#648](https://github.com/haicanhdieu/agent-desk/issues/648)) ([#660](https://github.com/haicanhdieu/agent-desk/issues/660)) ([ef35987](https://github.com/haicanhdieu/agent-desk/commit/ef359873ececed2e26826d0236fd14c1084ad448))
* **claude-agent:** deny permission prompts instead of pausing the run ([#661](https://github.com/haicanhdieu/agent-desk/issues/661)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **claude-agent:** pin Claude Code 2.1.357 ([#647](https://github.com/haicanhdieu/agent-desk/issues/647)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **contracts:** always allow personal access tokens for runs ([#667](https://github.com/haicanhdieu/agent-desk/issues/667)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **contracts:** runner secret modes and org exposed-secrets policy ([#650](https://github.com/haicanhdieu/agent-desk/issues/650)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **core:** run every plugin through the credential broker ([#639](https://github.com/haicanhdieu/agent-desk/issues/639)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **core:** run pods and providers through the credential broker ([#616](https://github.com/haicanhdieu/agent-desk/issues/616)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **opencode-agent:** pin OpenCode 2.6.7 ([#642](https://github.com/haicanhdieu/agent-desk/issues/642)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **runner:** install repo-declared agent plugins from any source ([#681](https://github.com/haicanhdieu/agent-desk/issues/681)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** make the starter setup script project-independent ([#680](https://github.com/haicanhdieu/agent-desk/issues/680)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** redesign the Gateway part of the secret form ([#668](https://github.com/haicanhdieu/agent-desk/issues/668)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** reorder the project side menu and compact its footer ([#629](https://github.com/haicanhdieu/agent-desk/issues/629)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **worker:** cut run pods over to the credential broker ([#627](https://github.com/haicanhdieu/agent-desk/issues/627)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))


### Bug fixes

* **api:** group a PR under the issue whose run opened it ([#618](https://github.com/haicanhdieu/agent-desk/issues/618)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **api:** refuse an OpenCode credentials file no run can use ([#662](https://github.com/haicanhdieu/agent-desk/issues/662)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **api:** replace the spawner schedule spec on update ([#623](https://github.com/haicanhdieu/agent-desk/issues/623)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **ci:** let the promote job's cleanup find its action ([#664](https://github.com/haicanhdieu/agent-desk/issues/664)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **core:** send broker requests that match no route without a credential ([#635](https://github.com/haicanhdieu/agent-desk/issues/635)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **plugins:** show setup help and links on GitHub and GitLab forms ([#626](https://github.com/haicanhdieu/agent-desk/issues/626)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **runner:** link a /command posted in a call with other comments ([#652](https://github.com/haicanhdieu/agent-desk/issues/652)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **runner:** wait for the broker before the first clone ([#637](https://github.com/haicanhdieu/agent-desk/issues/637)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **scripts:** stop the dev skills waiting for agents that finished ([#670](https://github.com/haicanhdieu/agent-desk/issues/670)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** draw the issue icon as a ticket instead of a circle with a dot ([#643](https://github.com/haicanhdieu/agent-desk/issues/643)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** explain the refused personal token and name its setting ([#657](https://github.com/haicanhdieu/agent-desk/issues/657)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** keep the Needs you pill on one line and fresh in the switcher ([#674](https://github.com/haicanhdieu/agent-desk/issues/674)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** make the sidebar repository and board names the links ([#624](https://github.com/haicanhdieu/agent-desk/issues/624)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** remove the Limits section from the setup test log sidebar ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** remove the outdated guards section from the Spawners page ([#659](https://github.com/haicanhdieu/agent-desk/issues/659)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** show only the total duration for finished runs in the run list ([#658](https://github.com/haicanhdieu/agent-desk/issues/658)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **web:** show the board name, not its id, in the Runners side menu ([#675](https://github.com/haicanhdieu/agent-desk/issues/675)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **worker:** count run time per runner pod, not across pauses ([#644](https://github.com/haicanhdieu/agent-desk/issues/644)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))
* **worker:** install the Kubernetes client the broker entrypoint imports ([#631](https://github.com/haicanhdieu/agent-desk/issues/631)) ([f62e13e](https://github.com/haicanhdieu/agent-desk/commit/f62e13ea9bf6ca895a36524e54617e916254bc11))

## 0.1.0 (2026-12-22)


### Features

* **ci:** publish versioned releases with release-please ([#597](https://github.com/haicanhdieu/agent-desk/issues/597)) ([525ac6d](https://github.com/haicanhdieu/agent-desk/commit/525ac6dd45a1ea3957890a0f410d9f0b57cc30d9))
* **contracts:** hold bot commands until a run claims the comment ([#612](https://github.com/haicanhdieu/agent-desk/issues/612)) ([ec0d58d](https://github.com/haicanhdieu/agent-desk/commit/ec0d58d2f1c59a88a44bd71454a78b36de32d86d))
* **core:** credential broker foundation, not wired to runs ([#609](https://github.com/haicanhdieu/agent-desk/issues/609)) ([87505f0](https://github.com/haicanhdieu/agent-desk/commit/87505f020d6405008ce25088220700e30c0bb4c5))


### Bug fixes

* **api:** harden dev login, sign-in rate limits, redaction and run pod runtime ([#594](https://github.com/haicanhdieu/agent-desk/issues/594)) ([59e8bd2](https://github.com/haicanhdieu/agent-desk/commit/59e8bd26c377e1a12e43ef75f926270730881a09))
* **contracts:** show CPU, RAM and free runs per spawner on Runs ([#596](https://github.com/haicanhdieu/agent-desk/issues/596)) ([10732c2](https://github.com/haicanhdieu/agent-desk/commit/10732c205da33af2fb844773d4e73ab01e825a04))
