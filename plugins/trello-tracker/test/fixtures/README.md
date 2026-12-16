# Trello fixtures

Built from the examples in Trello's published REST API reference and webhook guide, with names, ids and tokens replaced
by invented values. No real account, board or token appears here.

| File                      | Source                                                                     |
| ------------------------- | -------------------------------------------------------------------------- |
| `action.commentCard.json` | Webhooks guide: the delivery body of a `commentCard` action                |
| `card.json`               | REST API, "Cards": `GET /1/boards/{id}/cards/{idCard}` (short id accepted) |
| `board.actions.json`      | REST API, "Boards": `GET /1/boards/{id}/actions?filter=commentCard`        |
| `members.me.boards.json`  | REST API, "Members": `GET /1/members/me/boards?filter=open`                |
| `members.me.json`         | REST API, "Members": `GET /1/members/me`                                   |
