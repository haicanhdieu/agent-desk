# Changelog

## [0.3.0](https://github.com/haicanhdieu/agent-desk/compare/v0.2.0...v0.3.0) (2026-12-30)


### ⚠ BREAKING CHANGES

* **runner:** network access profiles per phase (Setup, Agent run) ([#740](https://github.com/haicanhdieu/agent-desk/issues/740))

### Features

* **agent:** add a developer analyst to dev-plan's brainstorm ([#728](https://github.com/haicanhdieu/agent-desk/issues/728)) ([39b5f9a](https://github.com/haicanhdieu/agent-desk/commit/39b5f9a1542753b9acb35d63d6ab20bd0c4f2451))
* **contracts:** change the default ticket prompt for new runs ([#695](https://github.com/haicanhdieu/agent-desk/issues/695)) ([1966588](https://github.com/haicanhdieu/agent-desk/commit/19665887f5443b6047483a667837c26994b96e25))
* **contracts:** give each trigger type its own platform prompt ([#754](https://github.com/haicanhdieu/agent-desk/issues/754)) ([6249df8](https://github.com/haicanhdieu/agent-desk/commit/6249df80106dc8da429d8ff34f42801aa596de00))
* **contracts:** limit run network access ([#727](https://github.com/haicanhdieu/agent-desk/issues/727)) ([fa14bf8](https://github.com/haicanhdieu/agent-desk/commit/fa14bf81252bae53d9ee95fbc787245f5969310c))
* **contracts:** rebuild repository and board settings per side ([#691](https://github.com/haicanhdieu/agent-desk/issues/691)) ([2e4078d](https://github.com/haicanhdieu/agent-desk/commit/2e4078dc621154a8040229264799d68a313a75c0))
* **contracts:** release idle run pods and resume on reply ([#702](https://github.com/haicanhdieu/agent-desk/issues/702)) ([7bbc161](https://github.com/haicanhdieu/agent-desk/commit/7bbc1612dfba21c7d074971e88a0b628cf8aa586))
* **core:** link hidden-output bot comments to their run ([#705](https://github.com/haicanhdieu/agent-desk/issues/705)) ([76891fe](https://github.com/haicanhdieu/agent-desk/commit/76891fe2ee34ac64bace568bd69ccdfdc704197e))
* **core:** send only declared hosts through the broker, rest direct ([#700](https://github.com/haicanhdieu/agent-desk/issues/700)) ([cb63c77](https://github.com/haicanhdieu/agent-desk/commit/cb63c775fc857d940ed792180a62844b14f62d27))
* **runner:** network access profiles per phase (Setup, Agent run) ([#740](https://github.com/haicanhdieu/agent-desk/issues/740)) ([609a187](https://github.com/haicanhdieu/agent-desk/commit/609a187ec1bb749f91821dd85dd839af332def8e))
* **runner:** show run transcripts the way each agent's CLI does ([#704](https://github.com/haicanhdieu/agent-desk/issues/704)) ([39da1f2](https://github.com/haicanhdieu/agent-desk/commit/39da1f2b1b216c8bf7f561cb05d9c23ebdea4d6b))
* **web:** format Markdown in what people and subagents wrote ([#713](https://github.com/haicanhdieu/agent-desk/issues/713)) ([dc315c9](https://github.com/haicanhdieu/agent-desk/commit/dc315c942305a2bf025317ce74ec39906cc5aea2))
* **web:** give each Desk destination its own route, rename to Sources ([#738](https://github.com/haicanhdieu/agent-desk/issues/738)) ([559f59f](https://github.com/haicanhdieu/agent-desk/commit/559f59ffe9ebe36ad52cd05c0f3ad95fe9688574))
* **web:** rebuild the Limits page and keep each run's time limit ([#725](https://github.com/haicanhdieu/agent-desk/issues/725)) ([0fe6c64](https://github.com/haicanhdieu/agent-desk/commit/0fe6c64aade7bbad5bf8d9d374ee24bae6e1179a))


### Bug fixes

* **api,web:** finish a first GitHub App connection that GitHub never sends back ([#724](https://github.com/haicanhdieu/agent-desk/issues/724)) ([8ee7254](https://github.com/haicanhdieu/agent-desk/commit/8ee7254891c07c4f51251fb7cd7f5aca7483168a))
* **ci:** let a promotion to stable get past harmless stops ([#686](https://github.com/haicanhdieu/agent-desk/issues/686)) ([0586dd4](https://github.com/haicanhdieu/agent-desk/commit/0586dd412ceea57e7936f738738f492889149650))
* **contracts:** default ticket prompt is just the ticket and args lines ([#701](https://github.com/haicanhdieu/agent-desk/issues/701)) ([a43e392](https://github.com/haicanhdieu/agent-desk/commit/a43e3926545e4ea0aad713d992cd9dee00b8899a))
* **core:** the local fake gateway now trusts the dev CA for the dev Gateway ([fa14bf8](https://github.com/haicanhdieu/agent-desk/commit/fa14bf81252bae53d9ee95fbc787245f5969310c))
* **runner:** install plugins in setup for Claude Code and Codex ([#744](https://github.com/haicanhdieu/agent-desk/issues/744)) ([5b9a2f9](https://github.com/haicanhdieu/agent-desk/commit/5b9a2f94b17125b70f29e6e285f80e4a2ab0ff9f))
* **scripts:** stop broker smoke checks piping into grep -q ([#747](https://github.com/haicanhdieu/agent-desk/issues/747)) ([18cc5b6](https://github.com/haicanhdieu/agent-desk/commit/18cc5b635d92e8b16e3416b16dc6642d2e898f00))
* **web:** align run header refs and link them with icons ([#749](https://github.com/haicanhdieu/agent-desk/issues/749)) ([e75bfd3](https://github.com/haicanhdieu/agent-desk/commit/e75bfd3c6cfe82fc26c44b2181d5185453863249))
* **web:** draw a gear icon on the project Advance menu item ([#745](https://github.com/haicanhdieu/agent-desk/issues/745)) ([f7bc679](https://github.com/haicanhdieu/agent-desk/commit/f7bc67906122f01af6268a6f908306a288e255ec))
* **web:** keep a settings block's Edit button in view at 240 px ([#720](https://github.com/haicanhdieu/agent-desk/issues/720)) ([5bbb4c9](https://github.com/haicanhdieu/agent-desk/commit/5bbb4c96ea75f738412b78ee548612532972c0d3))
* **web:** make every run sidebar section collapsible and capped ([#732](https://github.com/haicanhdieu/agent-desk/issues/732)) ([45a4d8e](https://github.com/haicanhdieu/agent-desk/commit/45a4d8e6148c6c9720b3fdba29ec6b4ded57d248))
* **web:** make repository, board and trigger mode selectors dropdowns ([#731](https://github.com/haicanhdieu/agent-desk/issues/731)) ([790820a](https://github.com/haicanhdieu/agent-desk/commit/790820a16f88634946e39e2039315a51502b7b2c))
* **web:** use danger style for Remove from project in the side edit pane ([#737](https://github.com/haicanhdieu/agent-desk/issues/737)) ([003b29b](https://github.com/haicanhdieu/agent-desk/commit/003b29b61bb41bcf86386f08a5c2715098166919))
* **worker:** keep asking for a capacity slot for 15 minutes ([#739](https://github.com/haicanhdieu/agent-desk/issues/739)) ([700227c](https://github.com/haicanhdieu/agent-desk/commit/700227c14ea9561da3426e9ae9458ced3d4d7908))
* **worker:** retry a setup test's first slot request for 15 minutes ([#756](https://github.com/haicanhdieu/agent-desk/issues/756)) ([41fef2a](https://github.com/haicanhdieu/agent-desk/commit/41fef2a3ddfab5c0bb339def0e492e72a604b642))
* **worker:** stop recording a pushed branch's PR as the run's opener ([#715](https://github.com/haicanhdieu/agent-desk/issues/715)) ([5be60e4](https://github.com/haicanhdieu/agent-desk/commit/5be60e4ce3aae8df6845bfec66a83af409f9f25e))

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
