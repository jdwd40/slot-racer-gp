# Playtest feedback board

Playtesters report bugs and send feedback from inside the game; every report is listed publicly at
https://slotrush.jdwd40.com/feedback/, where anyone can read it and comment, and the owner can close, reopen or hide it.

## Where players find it

- **Title screen:** a **🐞 Feedback** link among the text links (Local Leaderboards, Online, Sign in…).
- **Pause card:** **🐞 Report a bug or send feedback** under Resume / Restart / Change circuit.
- **Other menu screens** (results, leaderboards, championship, lobbies, account): a small **🐞 Feedback** button in the
  bottom-left corner (icon only on small screens). Nothing is shown while driving (`race`, `netwait`); pause first.

Each opens the same form (`src/feedback/form.ts`) in a modal (a bottom sheet on phones): Bug or Feedback, a title (3–100
characters), details (up to 2000; required for a bug), an optional name for guests (remembered on the device as
`srgp.feedbackName`), and **Include game and device details**, ticked by default, whose exact contents the player can
expand before sending. Keys typed in the modal never reach the game. After posting the player gets the report number and a
link to it on the board.

The entry points appear only in an online build (`VITE_ONLINE=1`) whose server reports `"feedback": true` in
`/api/health` (the board needs the database). A static-only build never contacts `/api`.

### What a report carries

`build` (the static `REVISION`, 12 characters), `screen`, `mode`, `track`, `graphics`, `touch`, `online`, `ua`,
`viewport`, `dpr`, `url`. The server accepts only these keys, each a short string. No address, email or other contact
detail is stored, and IP addresses are used only in memory for rate limits.

## The board page

`feedback/index.html` → `src/feedback/board.ts` (a second Vite entry; it does not load the game or Three.js). Hash routes:
`#/` the list, `#/<id>` one report.

- **List:** Open / Closed / All tabs with counts, a Bug / Feedback filter, newest first, 50 per page with **Show more**.
- **Report:** kind, status, author, body (links made clickable, everything else escaped), the device details, and the
  discussion: comments plus *closed this* / *reopened this* events.
- **Anyone** can comment. Signed-in drivers post under their display name; guests type a name (default *Playtester*).
- **Sign in** in the header uses the same game account and session cookie as the game.
- **Owner** (an account in `SLOTRUSH_FEEDBACK_OWNERS`): a **DEV** badge on their posts, **Close issue** / **Reopen issue**,
  **Close with comment** (the comment box's text becomes the closing note), **Hide (spam)** for a report and **hide** for a
  comment. Hidden items disappear for everyone else (a hidden report answers 404) and can be unhidden from their link.
  Only an owner account gets the badge; a guest who types the owner's name does not.

Layout is phone-first (single column, 44 px tap targets, bottom-sheet forms, safe-area insets) and centres in an 820 px
column on desktop.

## API (`server/feedback.ts`)

All under `/api/feedback`, same origin. Writes need `POST`, an allowed `Origin` and `application/json`, like every other
write; bodies are at most 7.5 KB (under Nginx's 8 KB for `/api/`).

| Method and path | Who | Body / query | Answer |
| --- | --- | --- | --- |
| `GET /api/feedback` | anyone | `status=open\|closed\|all`, `kind=bug\|feedback`, `before=<id>` | `{ issues, more, counts, viewer }` |
| `GET /api/feedback/<id>` | anyone (hidden: owner) | | `{ issue, comments, viewer }` |
| `POST /api/feedback` | anyone | `{ kind, title, body?, name?, context?, website? }` | `201 { id }` |
| `POST /api/feedback/<id>/comments` | anyone | `{ body, name?, website? }` | `201 { comment }` |
| `POST /api/feedback/<id>/status` | owner | `{ status: open\|closed, note? }` | `{ status, changed }` |
| `POST /api/feedback/<id>/hide` | owner | `{ hidden }` | `{ hidden }` |
| `POST /api/feedback/<id>/comments/<cid>/hide` | owner | `{ hidden }` | `{ hidden }` |

Unknown body fields are refused (400). `website` is a honeypot hidden from people: a post that fills it is answered as if
accepted and not stored. Limits per client address (an IPv6 /64), in memory: 8 reports and 30 comments per 10 minutes
(`FEEDBACK_RATE`), then `429`. Without a database the routes answer `503 feedback_unavailable` and health reports
`"feedback": false`.

## Storage

Migration `005_feedback` (additive: two new tables, nothing existing changes; a release before it ignores them):
`feedback_issues` and `feedback_comments`. Status changes are rows in `feedback_comments` with `kind` `closed` or
`reopened`. Accounts deleted later leave their posts with `account_id` NULL.

## Owner setup

1. Have a game account (sign up in the game, or on the board's Sign in → use the game).
2. Add its username to `/etc/slotrush-server/env`: `SLOTRUSH_FEEDBACK_OWNERS=<username>` (comma-separate several).
3. Install the release, back up the database, `migrate`, restart (*Upgrades* in [online-server.md](online-server.md)).
4. Sign in on https://slotrush.jdwd40.com/feedback/ (or in the game): your name shows the **DEV** badge.

## Tests

`test/server/feedback.test.ts` (input rules, owner list) and `test/server/feedback.db.test.ts` (the HTTP flow on
PostgreSQL: guest and driver posts, the honeypot, owner-only close/reopen/hide, hidden rows, filters, paging, Origin guard
and the rate limit).
