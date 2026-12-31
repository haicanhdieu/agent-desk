## Before you start

This connects a project to Gemini CLI with a Gemini API key from Google AI Studio. Google bills the use to the Google Cloud project that owns the key, per token at API rates once billing is set up. A project without billing is on Google's free tier, which has low daily limits and fewer models. Runs show token counts, not cost. To bill through Vertex AI, choose the **Vertex AI** choice.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

These steps are written from Google's documents and tested against stand-in Google servers, not checked with a real account.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Google: a person with a Google account who may create API keys in the Google Cloud project, for example a Project Editor. For a paid tier, the project needs billing set up.

## Create the key

1. Open [Google AI Studio API keys](https://aistudio.google.com/apikey) and sign in.
2. If your Google Cloud project is not listed, import it from the **Dashboard**, under **Projects**.
3. Select **Create API key** and pick the project.
4. Copy the key. A new key can take about a minute to start working.

Google refuses an old key that has no restriction. If you use an existing key, restrict it to the Gemini API or create a new one.

## Enter it in Agent Desk

- **API key**: open [Google AI Studio API keys](https://aistudio.google.com/apikey), select **Create API key** and copy the whole key. If you cannot create one, ask an owner of your Google Cloud project.

| Agent Desk field | Where to find it                       | Required | Secret |
| ---------------- | -------------------------------------- | -------- | ------ |
| Name             | You choose it                          | Yes      | No     |
| Account label    | You choose it, for example Work        | No       | No     |
| API key          | Google AI Studio, **API keys**         | Yes      | Yes    |
| Default model    | Pick it on the form, or leave it empty | No       | No     |

The key is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose Gemini CLI.
2. Enter a **Name**, and under **Authentication** choose **API key**.
3. Paste the key, pick a **Default model** if you want one and select **Save agent**.

During project setup the form is the **Add your agent** step: pick Gemini CLI under **Agent**, choose **API key** under **Credential type**, paste the key, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

Agent Desk lists the models to test the key, and runs call the models. A key that cannot do both is refused or its runs fail.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

Agent Desk tests the key after you save it. The agent shows **Ready**. You can also choose **Test connection** for the agent on **Connections**.

## A run can look like it is still working

A used-up quota, an overloaded service or a wrong model name can leave a run showing as working. If a run makes no progress, check the run's terminal.

## Expiry, replacing and removing

- A key stops working when it is deleted or blocked at Google. Create a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then delete the key in Google AI Studio.

## Common errors

| Problem                         | Fix                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| **Credential rejected**         | The key is wrong, deleted, blocked, unrestricted, copied only in part or too restricted      |
| A run fails at start            | A project variable has the same name as the credential variable, `GEMINI_API_KEY`. Remove it |
| A run keeps showing as working  | Check the run's terminal for a quota, overload or model name message                         |
| Runs stop on a quota or billing | Wait for the limit to reset, set up billing or raise the quota in Google Cloud               |
| Runs cannot use a model         | Pick another model, or check that your project has access to it                              |

The repository's own commands see the run's values too, so connect only repositories you trust with them.

## Official docs

- [Using Gemini API keys](https://aistudio.google.com/docs/api-key), checked 2026-12-30
- [Gemini CLI authentication](https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/authentication.mdx), checked 2026-12-30
- [Gemini CLI quota and pricing](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/quota-and-pricing.md), checked 2026-12-30
