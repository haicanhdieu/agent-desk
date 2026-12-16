# Jira fixtures

Built from the examples in Atlassian's published documentation, with names, hosts, ids and tokens replaced by invented
values. No real account or token appears here.

| File                    | Source                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `myself.json`           | Jira Cloud REST API v3, "Myself": `GET /rest/api/3/myself`                                                                          |
| `projects.json`         | Jira Cloud REST API v3, "Projects": `GET /rest/api/3/project/search`                                                                |
| `issue.json`            | Jira Cloud REST API v3, "Issues": `GET /rest/api/3/issue/{key}` with `fields=summary,...`                                           |
| `search.comments.json`  | Jira Cloud REST API v3, "Issue search": `POST /rest/api/3/search/jql` with `comment`                                                |
| `comment_created.json`  | "Webhooks": the `comment_created` event payload                                                                                     |
| `search.page1.json`     | Jira Cloud REST API v3, "Issue search": `POST /rest/api/3/search/jql`, first page with `nextPageToken`                              |
| `search.page2.json`     | The same search, last page: no `nextPageToken`                                                                                      |
| `tenant_info.json`      | `GET https://<site>/_edge/tenant_info`: a JSON object with `cloudId` (Atlassian support KB "Retrieve my Atlassian site's Cloud ID") |
| `myself.403.json`       | Jira Cloud REST API v3 error body for a refused request (HTTP 403)                                                                  |
| `rate_limited.503.json` | An error body for HTTP 503 sent with a `Retry-After` header (the header lives in the test, not the file)                            |

## Facts checked (Task 2)

- `/_edge/tenant_info` answers a JSON object with a `cloudId` field. Atlassian's support article documents it, but a
  community reply (Apr 2026) says it is not a supported API; a missing id is handled as `null`.
- Admin webhooks document only the `sha256=` signature method; there is no `sha1=`.
