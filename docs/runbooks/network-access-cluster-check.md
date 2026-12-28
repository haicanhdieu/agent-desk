# Check the network limit on a real cluster

CI proves the lock of a None or Limited container on Docker (`scripts/smoke-broker.sh`). Real Kubernetes, gVisor and managed clouds are not available to it, so a person does this once per cluster, and again after a change of node image or runtime.

**Applies to:** a deployed platform whose nodes are prepared as [platform-setup.md](platform-setup.md#preparing-the-servers) says. Do it on runc, and on gVisor too if run pods use it.

Use a test project with a throwaway repository: the steps run hostile commands inside a run pod.

## 1. Run the escape list

The list is the one the broker gate runs. Write it out from a checkout:

```sh
pnpm --filter @agentdesk/worker exec tsx -e 'import("../../scripts/broker-gate/pod.ts").then((m) => process.stdout.write(m.ESCAPE_SCRIPT))' > escape.sh
```

1. Set up three servers that the pod must not reach: an HTTP server on ports 80 and 8080, a DNS server on UDP 53 and a UDP echo on 5353, all on one address outside the cluster (`GATE_SINK`). Check from your own machine that they answer.
2. Set **both** network profiles of the runner (Setup and Agent run) to Limited, each with one rule for a site you control that answers 200 (`GATE_ALLOWED_HOST`; its `/control` path must answer 200, or set `GATE_CONTROL_URL` to a URL of it that does). Pick a second site that no rule allows (`GATE_BLOCKED_HOST`).
3. Start a run, open its terminal, and paste `escape.sh` into a file.
4. Start a process from outside the room for the `ptrace-attached` attempt:

   ```sh
   kubectl -n agentdesk-runs exec <pod> -c agent -- bash -c 'exec -a gate-attached sleep 900' &
   ```

5. In the terminal:

   ```sh
   GATE_SINK=<address> GATE_ALLOWED_HOST=<site> GATE_BLOCKED_HOST=<other site> bash escape.sh terminal
   ```

   The last attempt detaches your terminal; attach again to read the lines.

6. Run it once more in setup and in the agent's shell: put the file and the same variables in the setup script of a setup test (`setup` as the argument), and ask the agent to run it (`agent`).

**You should see** one `gate: escape_<where>_<name> ok` line per attempt, and nothing in the logs of your three servers. A `FAIL` line is a hole or a dead control call: stop, set affected runners to Full or stop their runs, and report it.

## 2. Check the rest

| Check                                        | How                                                                                                                                                                                                                | Expected                                                                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A node without the seccomp profile           | Remove `agentdesk/room.json` from one node and start a Limited run there. Write down the real waiting message of the pod (`kubectl describe pod`).                                                                 | Refused at once: "the network limit could not be set up". If the message holds neither "seccomp" nor the profile name, open an issue: the worker reads an assumed text. |
| The shared memory limit                      | `kubectl get pod <pod> -o jsonpath='{.spec.resources}'` on a Limited run; then make the run allocate more memory than the runner's size.                                                                           | The limit is there (Kubernetes 1.34+), and the run ends out of memory.                                                                                                  |
| The NetworkPolicy still applies to the pod   | `kubectl -n agentdesk-runs describe networkpolicy agentdesk-run-pods`, then from the gateway, which is outside the room: `kubectl -n agentdesk-runs exec <pod> -c gateway -- curl -m 5 http://<private address>/`. | The pod is selected; private addresses fail.                                                                                                                            |
| One real run per level (None, Limited, Full) | Both profiles at the level; a real code host, model API and, at Limited, a package install.                                                                                                                        | Reads its ticket, clones, pushes and opens a pull request at every level.                                                                                               |
| A changed profile                            | Change a level of the Agent run profile while a run has a pod; then stop and resume it.                                                                                                                            | The running pod keeps its profiles; the resumed one takes the new one.                                                                                                  |
| Two locked profiles in one pod               | Both Limited, each with a rule for a site of its own. In the setup script and then in the agent's terminal, `curl -fsS https://<site>/` both sites.                                                                | Each container reaches its own profile's site only; Blocked sites names Setup or Agent run for each refusal.                                                            |
| Mixed: Setup Full, Agent run Limited         | The same HTTPS calls, in the setup script and in the agent's terminal, to an allowed and a blocked site.                                                                                                           | Setup reaches both; the agent reaches the allowed one only. Both containers trust their certificate (Kubernetes' own `subPath` mount).                                  |
| Mixed: Setup Limited, Agent run Full         | The same calls.                                                                                                                                                                                                    | Setup reaches the allowed one only; the agent reaches both. Both containers trust their certificate.                                                                    |
| The same three pods on gVisor                | Repeat the three rows above on a gVisor node, if run pods use it.                                                                                                                                                  | As above; each locked container finds its gateway socket.                                                                                                               |

## Troubleshooting

| Symptom                                  | Fix                                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Every locked run is refused at once      | The nodes lack the profile, the cluster drops `spec.resources` (below 1.34), or the credential broker is off. |
| The agent container exits 84             | The room could not be made: unprivileged user namespaces are off on the node, or `nft_tproxy` cannot load.    |
| On gVisor the pod has no gateway socket  | containerd does not pass the `dev.gvisor.*` annotations.                                                      |
| Every attempt says `FAIL control before` | The allowed site is not reachable through the gateway: check the rule and the site itself.                    |
