# The Funding page's History tab

This is a concepts page. It explains what the History tab of the admin's Funding page shows, where
each line is read from, how a result, an amount and a transaction link read, and how the notices
the admin sends are recorded for it. [funding.md](funding.md) explains the actions themselves.

The history is every funding action taken through the admin, by a signed-in user or by stamp auto
top-up, as one timeline. It is read from the records the admin already keeps of its own actions, so
it holds what the admin did and nothing else.

## A line

A line is one action, and the tab opens with the newest first.

| Column         | Which is                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------- |
| Date           | The moment the action was asked for. For a notice, the moment its channel last tried     |
| Action         | A send, a top-up, a dilution, a purchase, a chequebook move, and so on                   |
| Target         | The node, by the label it had then, and under it the stamp's batch id or a send's wallet |
| Amount         | What it moved or cost, in xBZZ or xDAI, to two decimals; `<0.01` for under a hundredth   |
| Executing user | The user who did it, by the username they had then, or "Auto top-up"                     |
| Result         | Success, Pending, Failure or Unknown                                                     |
| Tx             | A link to its transaction on Gnosis Chain, for an action that has one, its hash short    |

A click on a stamp's batch id or a send's wallet copies it whole. A chequebook move's target is its
node alone: the admin keeps no chequebook's address. A deposit by contract and an added chequebook
are named by their label and their chequebook's address, and an added batch by its label and its
batch id.

Each column but Tx sorts by its header. Date reads the lines again in its order, the newest first
or the oldest first. Another column sorts the lines read so far, and the tab says so while more are
left to read.

The lines scroll in the table's own frame, as tall as the screen leaves below the page's tabs, and
the column names stay at its top. The cells wrap, while an id or a hash in short stays whole, so the
table fits the frame with no sideways scroll on a screen 1024 px wide or wider. A narrower screen, such as a
phone's, scrolls the table sideways rather than cut it off.

A click on a line's Action or its Result, which show a hand cursor on hover, opens a modal with the
line in full: the date, the target with its whole address, the exact amount, the executing user,
the result and why a failed one failed, and the whole transaction hash. Under them
come the details of its kind: the numbers a settings save changed, before and after; a notice's
title and text and how many times its channel was tried; a purchase's steps, each with its moment;
the depth a dilution took a batch from and to; the send or the operation an item was part of.

Last comes what the line holds for debugging: its id, its node's id, its moment in UTC, and the
line whole as the API answered it, which copies as JSON. It is open from the start when the line
failed or its result is unknown, and closed otherwise. The addresses, the batch ids and the
transaction hash in the modal copy as well.

One send from the brand wallet is a line for each of its transfers, and one stamp operation or
chequebook operation is a line for each of its items, since each has a transaction and a result of
its own. The brand wallet's top-up of an added batch is two lines, "Approve by contract" and "Top-up
by contract", and its deposit into an added or a gateway's chequebook one, "Chequebook deposit by
contract" ([funding.md](funding.md#one-top-up-two-routes)). Their details name the contract or the
chequebook called, the amount per chunk of a top-up, the state, the block and the operation.

## The filters, the order and the pages

Each column but Amount has a filter, which the icon in front of its name opens. The icon is filled
while its filter is on, and Clear empties that filter alone. A change reads the first page again.

- **Date** takes From and To, which bound the lines by their moment, as whole days in the browser's
  time zone.
- **Action** picks the groups to show, any number of them:

  | Group                         | Its lines                                                                                                |
  | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
  | Wallet                        | Each transfer of a send from the brand wallet                                                            |
  | Buy stamps                    | Each batch bought: a stage's, the catalogue's, an archive stamp                                          |
  | Top-up                        | Each stamp's top-up, by a person or by auto top-up, and an added batch's approval and top-up by contract |
  | Dilute                        | Each stamp's dilution                                                                                    |
  | Chequebook deposit            | Each node's chequebook deposit, and each deposit by contract                                             |
  | Chequebook withdrawal         | Each node's chequebook withdrawal                                                                        |
  | Added batches and chequebooks | Each batch or chequebook added to its tab, each one taken off, renamed, and each change of its comment   |
  | Auto top-up settings          | The numbers saved, stamps marked and unmarked, a job paused or resumed, Run now                          |
  | Notifications                 | Each notice on each channel, and each test notice                                                        |

- **Target** is a text the line's target holds: the node's name or id, the stamp's batch id with
  its `0x` or its label, a send's wallet, a batch id or node a change of marks names, or an added
  item's label, batch id or address.
- **Executing user** is a text the username holds, or "Auto top-up" for the admin's own.
- **Result** picks among Success, Pending, Failure and Unknown.
- **Tx** is a text the transaction hash holds.

A text is found anywhere in what it is searched in, in any case, and `%`, `_` and `\` stand for
themselves. It is asked for once the typing has stopped for a second. A line with nothing there shows
for no text: a settings save has no target, a notice and a settings save no transaction. The backend
filters, so each page holds only matching lines.

- **Order** is by a line's moment, which the Date column's header turns: the newest first, or the
  oldest first. Lines of one moment, to
  the millisecond, follow their ids as text. A notice line's id is `notice:` and its row's number
  padded with zeros to 19 digits, so the notices of one moment keep their own order among the rest.
- A page holds 50 lines. The tab reads the page after it as the end of the list comes within
  400 px of the bottom of the table's frame, says so when one could not be read, with Retry, and
  says when the last is in. A line that arrives while you page shows on the first page of the next read.

## Where each line is read from

| Line                           | Read from                                                | Its amount              |
| ------------------------------ | -------------------------------------------------------- | ----------------------- |
| Send                           | the send journal, `funding_transfers`, `xdai` and `xbzz` | the transfer's, either  |
| Approve, top-up by contract    | the send journal, `postage_approve` and `postage_topup`  | the top-up's cost, xBZZ |
| Chequebook deposit by contract | the send journal, `chequebook_deposit`                   | the deposit, xBZZ       |
| Top-up                         | the stamp journal, `funding_stamp_operations`            | its cost, xBZZ          |
| Dilute                         | the stamp journal                                        | none                    |
| Chequebook deposit, withdrawal | the chequebook journal, `funding_chequebook_operations`  | the move's, xBZZ        |
| Buy stamp                      | `batch_purchases` and `archive_stamp_purchases`          | the batch's cost, xBZZ  |
| Added to, taken off the list   | the audit log, `funding.added.add` and `.remove`         | none                    |
| Renamed                        | the audit log, `funding.added.label`                     | none                    |
| Comment changed                | the audit log, `funding.added.comment`                   | none                    |
| Auto top-up settings saved     | the audit log, `funding.auto_topup.settings`             | none                    |
| Marked, mark taken off         | the audit log, `funding.auto_topup.mark` and `.unmark`   | none                    |
| Job paused or resumed          | the audit log, `funding.auto_topup.job`                  | none                    |
| Run jobs now                   | the audit log, `funding.auto_topup.run`                  | none                    |
| Notice                         | the record of notices, `notification_sends`              | none                    |
| Test notice                    | the audit log, `notification.channel.test`               | none                    |

- A settings save keeps all six numbers in its audit row. Its line shows them against the save
  before it, or against the defaults for the first save, and names the ones that differ.
- A purchase's steps are the audit rows that name the purchase: asked, bought, each stage
  restarted, the old batch released, done or failed.
- A mark put on several stamps at once is one line, and its details list them.
- The backend reads each source for the page asked for and merges them by moment, so the journals
  stay the one record their own tabs go by.

## Results

| Result  | A send, a stamp operation or a chequebook move | A purchase                                       | Anything else                                                           |
| ------- | ---------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| Pending | `queued`, `submitted`                          | buying, waiting to be usable, restarting, moving |                                                                         |
| Done    | `confirmed`                                    | done, or an archive stamp that is usable         | a saved change, an addition or removal, a notice or test a channel took |
| Failed  | `failed`                                       | failed                                           | a notice or test no channel took, a run that did not go through         |
| Unknown | `unknown`                                      |                                                  |                                                                         |

A failed line carries the reason the source kept: the manager's or the node's sentence for a
transaction, the channel's for a notice. An unknown transaction is settled on its own tab
([funding.md](funding.md#settling-a-send)), and its line follows.

Run jobs now is Done when the jobs ran and each run went through. It is Failed when the manager
could not be read, when a job's run did not go through, and when another backend was running the
jobs.

## Amounts and who

- An amount is kept in base units, PLUR for xBZZ and wei for xDAI, and written as the rest of the
  Funding page writes it: xBZZ with 16 decimals, xDAI with 18.
- A send's amount is what the transfer moved. A top-up's and a purchase's is the cost the node paid
  for it in xBZZ. An approval's and a top-up's by contract is the top-up's cost, which the approval
  allows and the top-up takes, and a deposit's by contract what it moved. The gas a transaction paid shows on the block explorer, behind its link.
- Who is the username the action was recorded under, which stays when the user is renamed or
  removed. An action of the wallet job or the stamp job reads "Auto top-up", the wallet job's top-ups
  of added batches among them.

## The link to Gnosis Chain

A line with a transaction links to it on the block explorer the Balance tab links to:
`https://gnosis.blockscout.com/tx/` followed by the transaction's hash, `0x` and 64 hex digits.
A send and a contract call have their hash from the moment they are signed. A top-up, a dilution, a chequebook move and a
purchase have theirs once the node made the transaction. A settings change and a notice have none.

## Notices

The admin records every notice it sends on a notification channel
([notifications.md](notifications.md)), in `notification_sends`: the channel, the notice's title
and text, when it was raised, whether the channel took it, the reason while it has not, how many
times the channel was tried, and the first and the last try.

- A notice has **one row on a channel**, however many times that channel is tried. A notice no
  channel took is sent again at every tick, and a notice that waits for a channel is tried again at
  every tick: both count on the row the first try made, which ends as sent or stays failed with
  its last reason. A notice sent again after the channel took it, as a daily repeat is, is a new
  row.
- A try is found again by what the notice tells of, the warnings and coming top-ups it names: it
  counts on the channel's latest row that names the same ones, in any order, when that row was
  last tried less than a day before. The other notices tried on the channel meanwhile make no
  difference. A try a day or more after its row's last try makes a new row.
- The notification dispatcher records a try where it tries a channel: when a notice goes out on
  every channel that is on, and when a waiting notice is tried again on its channel.
- A test notice is in the audit log, with the channel and whether it went out.
- The record begins with the upgrade that brings it. A channel keeps how its last notice went from
  before, and the history shows the notices from then on.
- A row stays when its channel is switched off or removed.

## The API

`GET /api/funding/history`, behind the session, answers one page: the lines, and `nextCursor` for
the page after it, or null at the end.

| Query    | It is                                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `group`  | Groups joined by commas: `wallet`, `buy`, `topup`, `dilute`, `chequebook_deposit`, `chequebook_withdraw`, `added`, `auto_topup`, `notification` |
| `result` | Results joined by commas: `pending`, `done`, `failed`, `unknown`                                                                                |
| `from`   | The earliest moment to show, ISO 8601                                                                                                           |
| `to`     | The moment to stop before, ISO 8601                                                                                                             |
| `target` | A text the line's target holds, in any case, up to 100 characters                                                                               |
| `user`   | A text the executing user's name holds, in any case, up to 100 characters                                                                       |
| `tx`     | A text the transaction hash holds, in any case, up to 100 characters                                                                            |
| `order`  | `newest`, the default, or `oldest`                                                                                                              |
| `limit`  | The lines of a page, 50 by default and 200 at most                                                                                              |
| `cursor` | The `nextCursor` of the page before, with the same filters and order                                                                            |

Every signed-in user reads it, as the rest of the Funding page. A value outside the table answers
400 with a sentence for each.

## What other places hold

- An action taken outside the admin, such as xBZZ sent to a node from another wallet or a top-up
  made on a node itself, is on the chain and in the manager's own views.
- The gas each transaction paid is on the block explorer.
- A notification channel saved, switched or removed is in the audit log.
- The alerts and warnings that stand now are on the Auto top-up tab.
