# Mounted over an agent's commands.sh in the gate's run pods (scripts/smoke-broker.sh): the real entrypoint starts and
# resumes a session that only waits, so commands can be run in its tmux server without a model to sign in to.
# shellcheck disable=SC2034
AGENT_START_CMD='exec sleep 3600'
AGENT_RESUME_CMD='exec sleep 3600'
AGENT_ENDPOINT_URL=''
