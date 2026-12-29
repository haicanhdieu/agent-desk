## Before you start

This connects a project to OpenAI Codex with an OpenAI API key. Runs are billed per token to your OpenAI API account at standard API rates, and the usage cost shows on each run. To use a ChatGPT plan instead, choose the **Sign-in file** choice.

This is the only choice that works with the model GPT-5.5 (`gpt-5.5`).

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At OpenAI: a member of an organization and project on the API platform who is allowed to create API keys. The organization needs billing set up.

## Create the key

1. Open [OpenAI API keys](https://platform.openai.com/api-keys) and sign in.
2. Check that the right organization and project are selected.
3. Select **Create new secret key**.
4. Enter a name, for example Agent Desk, and pick an expiration date if you want one.
5. Under permissions, keep **All**, or choose **Restricted** and allow listing models and using the Responses API.
6. Copy the key at once.

## Enter it in Agent Desk

- **API key**: open [OpenAI API keys](https://platform.openai.com/api-keys), select **Create new secret key** and copy the whole key. It is shown only once. If you lost it, create a new key. If you cannot create one, ask an owner of your organization or project.

| Agent Desk field | Where to find it                                     | Required | Secret |
| ---------------- | ---------------------------------------------------- | -------- | ------ |
| Name             | You choose it                                        | Yes      | No     |
| Account label    | You choose it, for example Work                      | No       | No     |
| API key          | OpenAI API platform, **API keys**                    | Yes      | Yes    |
| Default model    | Pick it on the form, or leave the first standard one | No       | No     |

The key is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose OpenAI Codex.
2. Enter a **Name**, and under **Authentication** choose **API key**.
3. Paste the key, pick a **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick OpenAI Codex under **Agent**, choose **API key** under **Credential type**, paste the key, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

Agent Desk lists the models to test the key, and runs call the models. A key that cannot do both is refused or its runs fail. An organization admin key is not needed.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

Agent Desk tests the key after you save it. The agent shows **Ready**. You can also choose **Test connection** for the agent on **Connections**.

## Expiry, replacing and removing

- A key stops working at its expiration date, or when it is revoked on the API platform. Create a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then revoke the key on the API platform.

## Common errors

| Problem                           | Fix                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------ |
| **Credential rejected**           | The key is wrong, expired, revoked, copied only in part or too restricted      |
| Runs fail on billing or quota     | Ask an organization owner to add credits or fix billing                        |
| Runs fail on rate or spend limits | Wait, or ask an organization owner to raise the limit                          |
| Runs cannot use a model           | Check that the project of the key has access to the model, or pick another one |

## Official docs

- [API keys and service accounts](https://developers.openai.com/api/docs/guides/api-keys), checked 2026-12-29
- [Assign API key permissions](https://help.openai.com/en/articles/8867743-assign-api-key-permissions), checked 2026-12-29
- [Codex authentication](https://learn.chatgpt.com/docs/auth), checked 2026-12-29
