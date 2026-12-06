# Jira fixtures

Built from the examples in Atlassian's published documentation, with names, hosts, ids and tokens replaced by invented
values. No real account or token appears here.

| File                   | Source                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `myself.json`          | Jira Cloud REST API v3, "Myself": `GET /rest/api/3/myself`                                |
| `oauth.token.json`     | "OAuth 2.0 (3LO) apps": the token response for an authorization code or refresh token     |
| `projects.json`        | Jira Cloud REST API v3, "Projects": `GET /rest/api/3/project/search`                      |
| `issue.json`           | Jira Cloud REST API v3, "Issues": `GET /rest/api/3/issue/{key}` with `fields=summary,...` |
| `search.comments.json` | Jira Cloud REST API v3, "Issue search": `POST /rest/api/3/search/jql` with `comment`      |
| `comment_created.json` | "Webhooks": the `comment_created` event payload                                           |
