# GitLab fixtures

Built from the examples in GitLab's published documentation, with names, hosts and tokens replaced by invented values.
No real account or token appears here.

| File                        | Source                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `user.json`                 | REST API, "Users": `GET /user`                                                       |
| `oauth.token.json`          | "OAuth 2.0 identity provider API": the access token response (code and refresh)      |
| `issue.json`                | REST API, "Issues": `GET /projects/:id/issues/:issue_iid` with `with_labels_details` |
| `issue.notes.json`          | REST API, "Notes": `GET /projects/:id/issues/:issue_iid/notes` (one system note)     |
| `project.members.json`      | REST API, "Members": `GET /projects/:id/members/all` (access levels 40 and 20)       |
| `note.issue.json`           | "Webhook events", "Comment events": a comment on an issue                            |
| `note.merge_request.json`   | "Webhook events", "Comment events": a comment on a merge request                     |
| `token.self.json`           | REST API, "Personal access tokens": `GET /personal_access_tokens/self`               |
| `project.json`              | REST API, "Projects": `GET /projects/:id` (the fields the plugin reads)              |
| `group.json`                | REST API, "Groups": `GET /groups/:id` (the fields the plugin reads)                  |
| `user.project-bot.json`     | REST API, "Users": `GET /user` for a project access token (`project_<id>_bot_*`)     |
| `user.group-bot.json`       | REST API, "Users": `GET /user` for a group access token (`group_<id>_bot_*`)         |
| `user.service-account.json` | REST API, "Users": `GET /user` for a service account token (`service_account_*`)     |
