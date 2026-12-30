## Before you start

This connects a project to Gemini CLI through Vertex AI with a Google Cloud API key. Google now also calls Vertex AI the Gemini Enterprise Agent Platform. Google bills the use to the Google Cloud project that owns the key, per model and token. Runs show token counts, not cost. To use a Google AI Studio key instead, choose the **API key** choice.

Agent Desk asks for the key only: it needs neither a project ID nor a region.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

These steps are written from Google's documents and tested against stand-in Google servers, not checked with a real account.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Google: a person allowed to create API keys in the Google Cloud project (the API Keys Admin role, with Service Usage Viewer to use the console). The project needs billing, or Vertex AI express mode. Your organization's policies may forbid these keys; then ask your Google Cloud administrator.

## Create the key

1. Open the [Google Cloud credentials page](https://console.cloud.google.com/apis/credentials) and pick your project.
2. Make sure billing is on and the Vertex AI API (`aiplatform.googleapis.com`) is enabled.
3. Select **Create credentials**, then **API key**. If Google asks for a service account, create the key on the [Vertex AI API keys page](https://console.cloud.google.com/agent-platform/studio/settings/api-keys) and select one.
4. Restrict the key to the Vertex AI API, then copy it.

A new user without a Google Workspace account can instead make a key in [express mode](https://console.cloud.google.com/expressmode).

## Enter it in Agent Desk

- **Google Cloud API key**: create it as above and copy the whole key. It is not the key from Google AI Studio. If you cannot create one, ask your Google Cloud administrator.

| Agent Desk field     | Where to find it                       | Required | Secret |
| -------------------- | -------------------------------------- | -------- | ------ |
| Name                 | You choose it                          | Yes      | No     |
| Account label        | You choose it, for example Work        | No       | No     |
| Google Cloud API key | Google Cloud console, **Credentials**  | Yes      | Yes    |
| Default model        | Pick it on the form, or leave it empty | No       | No     |

The key is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose Gemini CLI.
2. Enter a **Name**, and under **Authentication** choose **Vertex AI**.
3. Paste the key, pick a **Default model** if you want one and select **Save agent**.

During project setup the form is the **Add your agent** step: pick Gemini CLI under **Agent**, choose **Vertex AI** under **Credential type**, paste the key, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

The key must be able to call the Vertex AI API. There are no scopes to choose.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

A Vertex AI key cannot be tested on its own, so the agent shows **Not checkable**. Start a run with this agent and see that it begins to work.

## A run can look like it is still working

A used-up quota, an overloaded service or a wrong model name can leave a run showing as working. If a run makes no progress, check the run's terminal.

## Expiry, replacing and removing

- A key stops working when it is deleted or restricted at Google. Create a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then delete the key in Google Cloud.

## Common errors

| Problem                                  | Fix                                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| A run fails at start                     | A project variable has the same name as the credential variable, `GOOGLE_API_KEY`. Remove it |
| "API keys are not supported by this API" | Your organization restricts API keys. Ask your administrator, or use another choice          |
| A run keeps showing as working           | Check the run's terminal for a refused key, quota, overload or model name message            |
| Runs stop on a quota or billing          | Fix billing or raise the quota in Google Cloud                                               |

The repository's own commands see the run's values too, so connect only repositories you trust with them.

## Official docs

- [Vertex AI API keys](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/api-keys), checked 2026-12-30
- [Gemini CLI authentication](https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/authentication.mdx), checked 2026-12-30
