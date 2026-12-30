# Agent Desk runner image (ADR-0107, ADR-0113). Local/dev build:
#   podman build -t agentdesk-runner:dev images/runner
FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

# Pinned (security.md). The keyring checksum guards the apt repo's signing key.
ARG GH_VERSION=2.108.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git tmux ca-certificates curl openssh-client \
 && mkdir -p -m 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "6084d5d7bd8e288441e0e94fc6275570895da18e6751f70f057485dc2d1a811b  /etc/apt/keyrings/githubcli-archive-keyring.gpg" | sha256sum -c - \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "gh=${GH_VERSION}" \
 && rm -rf /var/lib/apt/lists/*
# Agent CLIs (ADR-0105, ADR-0107): each plugin's runner dir has a runner.json naming the package and its exact version;
# install-agents.mjs installs them from there (global, bins in /usr/local/bin). The build context is assembled by
# scripts/runner-context.mjs: images/runner plus plugins/<id>-agent/ for each plugin that has a runner dir.
COPY install-agents.mjs /tmp/agentdesk-build/install-agents.mjs
COPY plugins/ /tmp/agentdesk-build/plugins/
RUN node /tmp/agentdesk-build/install-agents.mjs /tmp/agentdesk-build/plugins /usr/local \
 && npm cache clean --force

# uid 10001 matches the Job's securityContext.
RUN groupadd -g 10001 runner \
 && useradd -u 10001 -g 10001 -m -d /home/runner -s /bin/bash runner \
 && mkdir -p /workspace \
 && chown -R 10001:10001 /workspace /home/runner

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
# Plugin-declared CLI tools (e.g. glab) installed at pod start and linked on PATH (ADR 0107).
COPY install-tools.mjs /usr/local/lib/agentdesk/install-tools.mjs
# The loopback proxy entrypoint.sh starts when the credential broker is on (ADR 0107).
COPY pod-proxy.mjs /usr/local/lib/agentdesk/pod-proxy.mjs
# The run pod's gateway and locked room (ADR 0107): the gateway container runs gateway.mjs (bundled into the context by
# scripts/runner-context.mjs), setup and agent start through room.sh. Perl and util-linux come with the base image. The
# seccomp profile is for the nodes (docs/runbooks/platform-setup.md); the image only carries it.
COPY gateway.mjs /usr/local/lib/agentdesk/gateway.mjs
COPY room.sh /usr/local/bin/room.sh
COPY room-relay.pl /usr/local/lib/agentdesk/room-relay.pl
COPY seccomp/room.json /usr/local/share/agentdesk/seccomp/room.json
# Rotating workspace token: the git credential helper reads $AGENTDESK_TOKEN_FILE on every call.
COPY git-credential-agentdesk /usr/local/lib/agentdesk/git-credential-agentdesk
# The same token in the env var of every CLI: the entrypoint points BASH_ENV at it for `bash -c`; login shells
# read it from /etc/profile.d and interactive ones from /etc/bash.bashrc (below).
COPY shell/token-env.sh /usr/local/lib/agentdesk/shell/token-env.sh
# git hook: adds the bot as a Co-Authored-By trailer (the run's commits are authored by the person who triggered it).
COPY hooks/prepare-commit-msg /usr/local/lib/agentdesk/hooks/prepare-commit-msg
# One named tmux attach client per terminal (pid file under /run/agentdesk, an in-memory volume in the pod).
COPY bin/agentdesk-attach /usr/local/lib/agentdesk/bin/agentdesk-attach
COPY bin/agentdesk-detach /usr/local/lib/agentdesk/bin/agentdesk-detach
# The tmux pane command (writes the agent's exit code) and the worker's stop request (both use /run/agentdesk too).
COPY bin/agentdesk-session /usr/local/lib/agentdesk/bin/agentdesk-session
COPY bin/agentdesk-end /usr/local/lib/agentdesk/bin/agentdesk-end
# Status protocol: agent-neutral declare command + the Claude Code adapter (hooks via managed settings,
# which a repo's .claude/settings.json cannot override).
COPY agentdesk-status.mjs /usr/local/lib/agentdesk/agentdesk-status.mjs
# Agent-neutral files (activity-line.mjs, endpoint-guard.mjs) sit directly in agents/.
COPY agents/ /usr/local/lib/agentdesk/agents/
# Each plugin runner dir (commands.sh, prepare.sh, hook.mjs, transcript.mjs, ...) becomes agents/<id>/ (plugins/claude-agent
# -> agents/claude), the layout the managed configs and the entrypoint name. Each runner.json managedConfigs entry is
# copied to its target under /etc: Claude managed settings (a repo's .claude/settings.json cannot override them), the
# Codex requirements layer (hooks run without the hook-trust step), the lowest-priority OpenCode system config and one
# Gemini system settings file per sign-in choice. Each is root-owned, mode 0644.
RUN node -e ' \
  const fs = require("node:fs"), path = require("node:path"); \
  const root = "/tmp/agentdesk-build/plugins", lib = "/usr/local/lib/agentdesk/agents"; \
  for (const d of fs.readdirSync(root)) { \
    const m = /^([a-z][a-z0-9-]*)-agent$/.exec(d); \
    if (!m) continue; \
    const dir = path.join(root, d); \
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "runner.json"), "utf8")); \
    fs.cpSync(dir, path.join(lib, m[1]), { recursive: true }); \
    for (const c of spec.managedConfigs ?? []) { \
      if (!/^[/]etc[/][A-Za-z0-9._/-]+$/.test(c.target) || c.target.includes("..") || !/^[A-Za-z0-9._-]+$/.test(c.file)) throw new Error("bad managedConfigs entry in " + d); \
      fs.mkdirSync(path.dirname(c.target), { recursive: true }); \
      fs.copyFileSync(path.join(dir, c.file), c.target); \
      fs.chmodSync(c.target, 0o644); \
    } \
  }' \
 && rm -rf /tmp/agentdesk-build
RUN chmod 0755 /usr/local/bin/entrypoint.sh /usr/local/lib/agentdesk/git-credential-agentdesk \
    /usr/local/lib/agentdesk/hooks/prepare-commit-msg /usr/local/lib/agentdesk/bin/agentdesk-attach \
    /usr/local/lib/agentdesk/bin/agentdesk-detach /usr/local/lib/agentdesk/bin/agentdesk-session \
    /usr/local/lib/agentdesk/bin/agentdesk-end /usr/local/bin/room.sh \
 && chmod 0644 /usr/local/lib/agentdesk/gateway.mjs /usr/local/lib/agentdesk/room-relay.pl \
    /usr/local/share/agentdesk/seccomp/room.json /usr/local/lib/agentdesk/install-tools.mjs /usr/local/lib/agentdesk/pod-proxy.mjs /usr/local/lib/agentdesk/agentdesk-status.mjs \
    /usr/local/lib/agentdesk/shell/token-env.sh \
 && ln -s /usr/local/lib/agentdesk/shell/token-env.sh /etc/profile.d/agentdesk-token-env.sh \
 && printf '%s\n' '. /usr/local/lib/agentdesk/shell/token-env.sh' >> /etc/bash.bashrc \
 && find /usr/local/lib/agentdesk/agents -type d -exec chmod 0755 {} + -o -type f -exec chmod 0644 {} + \
 && chown -R root:root /usr/local/lib/agentdesk/agents \
 && printf '#!/bin/sh\nexec node /usr/local/lib/agentdesk/agentdesk-status.mjs "$@"\n' > /usr/local/bin/agentdesk-status \
 && chmod 0755 /usr/local/bin/agentdesk-status \
 && mkdir -p /home/runner/.agentdesk && chown 10001:10001 /home/runner/.agentdesk \
 && mkdir -p /run/agentdesk && chown 10001:10001 /run/agentdesk
# Run pods keep HOME on the per-run volume; the entrypoint copies this skeleton into it without overwriting.
# /home/runner itself stays as is for setup-test pods.
RUN mkdir -p /usr/local/share/agentdesk \
 && cp -a /home/runner /usr/local/share/agentdesk/home-skel \
 && chown -R 10001:10001 /usr/local/share/agentdesk/home-skel

USER 10001:10001
ENV HOME=/home/runner
ENV AGENTDESK_STATE_DIR=/home/runner/.agentdesk
ENV PATH=/usr/local/lib/agentdesk/bin:$PATH
ENV DISABLE_AUTOUPDATER=1
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
