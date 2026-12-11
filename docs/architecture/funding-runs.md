# Funding runs

This is a concepts page. It explains how the funding wizard runs on the admin server: what a run
holds, how the admin reads where it stands, how runs share the brand wallet and the manager, and
how every signed-in user finds a run in the header of every page.
[funding.md](funding.md#the-funding-wizard) explains the wizard's steps and what each funds.

A **run** is one use of the funding wizard. Start Wizard starts it, and it lives on the server
until it has finished and someone dismisses it. A reload, another page, another browser and another
user's console all show the same run at the same step.

## What a run holds

| What            | In full                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What was chosen | The operation and its details: the ticked batches with their days or steps, the ticked chequebooks and their target, Buy new's node, depth, days and kind, an archive stamp's depth, days and label, and for the archive panel's stamp the archive it is for |
| Its title       | The operation as its button or its dialog named it, such as "Top up 3 batches"                                                                                                                                                                               |
| The needs       | What each node is sent, as the console worked it out when the run started, and each node's target: the xBZZ it held when the admin fixed the need, plus what it is sent                                                                                      |
| The sends       | Each send the run made from the brand wallet, by its id in the send journal                                                                                                                                                                                  |
| The operation   | The operation's own record, once asked for: the stamp bulk, the chequebook bulk, the batch purchase, or the archive stamp's purchase, an archive's among them                                                                                                |
| Who did what    | Who started it, who made each send, who asked for the operation, who cancelled, ended or dismissed it, and when                                                                                                                                              |
| Its state       | `open`, `done` or `failed`                                                                                                                                                                                                                                   |

The price, the costs and the chequebook moves are read again at the Run step, so the run holds none
of them.

A run names its send and its operation's record before it asks for either: it writes the id first,
and the send or the operation is then journalled under that id. A record therefore always has its
run, whatever stops the admin between the two writes, and an id that no record carries was never
asked for. For 5 minutes after an operation's id was written, the admin takes an id with no record
for a request still on its way. After that the read drops the id, and the run takes its confirm
again, or Cancel run while nothing was sent.

## Starting a run

Start Wizard, on the Stamps tab, the Chequebooks tab, Buy new, Buy archive stamp, the archive
panel's new stamp and the upload panel's "Buy an archive stamp", starts a run with what was chosen
and what each node needs. The admin checks that the choice names nodes and batches the manager
lists, and that each need names a node the choice makes pay. It then fixes each node's target from
its own reading of the node.

- **Five runs at once.** At most five runs are open, for the whole admin. A sixth Start Wizard is
  refused with "All five funding runs are in use. Wait for one to finish, then start the wizard
  again." A finished run holds no place.
- **A run holds what its operation acts on.** Start Wizard on anything an open run holds opens that
  run's wizard. A finished run holds nothing.
- **A run takes the ticks.** A run that starts takes the ticks of the Stamps or the Chequebooks tab.
  Once it finishes, done or failed, the Funding page unticks the batches or chequebooks it held,
  should any still be ticked, so an operation that is done is not asked for again by mistake.
- **The holder comes first.** A start on something an open run holds answers with that run, also
  while all five places are in use.
- **With nothing to fund** the run starts at Run.
- **Start Wizard stays on while another operation of its kind is on its way.** The run starts, and
  waits its turn at Run.

| The run                                                       | Holds                                                       |
| ------------------------------------------------------------- | ----------------------------------------------------------- |
| A top-up or a dilution                                        | Each ticked batch                                           |
| Chequebook moves                                              | Each ticked chequebook                                      |
| Buy new                                                       | The row it buys for, as a purchase under way holds that row |
| The archive panel's new stamp                                 | The archive it is for                                       |
| Buy archive stamp, on the Stamps tab, and in the upload panel | Nothing                                                     |

A run holds no node. A top-up, chequebook moves and a purchase on one node run side by side, and
several runs fund one node at once.

## Runs that fund one node

A node's wallet is one wallet, and every operation of that node pays from it. Each run counts what
its own operation needs, at its own reading of the node:

- **The need and the target are the run's own.** The target is what the node held when the admin
  fixed the need, plus what the run sends: the xBZZ this run's operation needs the node to hold.
  What another run sends the node, or pays from its wallet, is no part of it.
- **The first send takes the whole need.** A run sends what its own operation needs, whatever
  another run's send brought the node meanwhile, so two runs that fund one node send it both needs.
- **Arrival is read once.** The read that first finds every node of a run holding its target
  records that the funds arrived. From then the run is at Run for good, whatever another run's
  operation pays from the same wallet after.
- **The Run step decides at the price read afresh.** A node that another operation paid down shows
  as short there, and the run takes its needs anew and sends the difference alone.
- **A send that never shows whole.** When another operation pays from the wallet before a run's
  funds were read arrived, the node stays under the run's target. After 2 minutes the arrival is
  slow, and Send what is still missing sends the difference.

## Where a run stands

A run stores its state and no step. Each time it is read, the admin works out where it stands from
three live readings: the state of its send, the nodes' balances against their targets, and the
progress of its operation's record. Beside them it keeps one mark, that its funds were once read
arrived. It takes the first line that holds:

| The reading                                                                               | Step          | The wizard shows                                       |
| ----------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------ |
| The run has finished, or its operation is at its end                                      | Done          | The results, and whether it is done or failed          |
| The operation's record exists                                                             | Run           | The operation's progress                               |
| A send of the run has a transfer that is still on its way                                 | Send          | The transfers                                          |
| Every node held its target at this read or an earlier one, or the run had nothing to fund | Run           | The operation's confirm step, at the price read afresh |
| A send was made and has settled, and a node is under its target                           | Arrival       | The transfers and what is still missing                |
| A node is under its target, and no send was made for it                                   | What's needed | Each node and what it is sent                          |

- A node the manager cannot read counts as under its target, and no send is offered until it is
  read.
- The send a run stands on is the latest it made since its needs were last fixed.
- Arrival is slow once the send has been settled for 2 minutes with a node still under its target.
  The run then offers **Send what is still missing**, which sends the difference alone.
- A run found at Run with a node short again at the price read afresh takes its needs anew: the
  console says what each node needs now, the admin fixes the targets again from its own reading,
  and the run is at What's needed with the difference.
- The read that first finds every node holding its target records the arrival, once for the needs
  as last fixed.
- The read that finds the operation at its end finishes the run: it writes `done` or `failed`,
  frees the run's place and releases what it held. A run finishes at the first end its record comes
  to. What is done to the record after that, such as Try again on a failed batch purchase, is the
  record's own, on its tab.

**When an operation is at its end:**

| The record                      | Under way while                                                | Done                 | Failed                                      |
| ------------------------------- | -------------------------------------------------------------- | -------------------- | ------------------------------------------- |
| A stamp bulk, a chequebook bulk | an item still holds up a new bulk                              | every item confirmed | an item failed or its outcome stays unknown |
| A batch purchase                | it is buying, waiting for a usable batch, restarting or moving | the purchase is done | the purchase failed                         |
| An archive stamp's purchase     | it is buying or waiting for a usable stamp                     | the stamp is usable  | the purchase failed                         |

The admin runs no timer for a run and sends no notice about one. A run moves when someone reads it,
and every console reads the runs every few seconds.

## Taking turns

Runs share the brand wallet and the manager, each of which carries one thing at a time.

- **The brand wallet sends one send at a time.** While another send is on its way, a run's, the
  Balance tab's or auto top-up's, a run at What's needed waits, and its status says "Waits for
  another send from the brand wallet". Send comes on once that send has settled.
- **The manager carries one stamp bulk and one chequebook bulk at a time.** While another stamp
  operation is on its way, a stamp run at Run waits and says so, and a chequebook run waits the
  same way for other chequebook moves.
- **The admin buys one archive stamp at a time.** While an archive stamp's purchase is under way,
  from the Stamps tab or for an archive, another archive stamp's run at Run waits and says so.
  Several such runs fund the catalogue node meanwhile.
- **The brand wallet's contract calls take its turn too.** The top-up of an added batch and the
  deposit into an added or a gateway's chequebook are signed by the brand wallet
  ([funding.md](funding.md#one-top-up-two-routes)), one at a time, behind any other send or call of
  the brand wallet that is on its way.
- **Buy new waits for nothing.** One purchase runs on a node's row at a time, and a row is in one
  run.
- **A wait is a step held, never a step queued.** The admin stores no password and no confirm. Once
  the turn is free, a user presses Send or confirms the operation.

The Balance tab's send and the jobs of [auto top-up](funding.md#auto-top-up) work outside the runs.
They take their turn at the brand wallet and the manager as a run does.

## The steps a user takes

| Step                  | When it is offered                                                       | What the admin does                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send                  | At What's needed, and at Arrival once it is slow, while the turn is free | Checks the acting user's own password, then makes one send: each node's need at What's needed, and what each node still lacks of its target at a slow arrival                                                    |
| Fix the needs afresh  | At Run, before the operation is asked for                                | Replaces the needs with what the console read, and fixes the targets from its own reading                                                                                                                        |
| Ask for the operation | At Run, while the turn is free                                           | Checks the acting user's own password when the run holds an item the brand wallet pays for by contract, checks that the request names what the run chose and nothing else, then asks the operation's own service |
| Cancel run            | While nothing has moved: no send made and no operation asked for         | Gives the run up. It leaves the list at once and frees its place and what it held                                                                                                                                |
| End run               | Once a send was made and has settled, before the operation is asked for  | Ends the run as failed. What was sent stays on the nodes. It frees its place and what it held                                                                                                                    |
| Dismiss               | Once the run has finished, done or failed                                | Takes it off the list, for everyone                                                                                                                                                                              |

- The operation's request is the one its confirm step built at the price read then. It carries the
  same batches, each once, with the same days or steps; the same target, and the chosen chequebooks
  that still move; the same node, purpose, depth, kind and days; the same archive stamp. The
  operation's own service checks the rest as it does outside a run, and its refusal is said in the
  confirm step: a price that moved, a wallet that is short, a batch whose depth changed.
- A run of added batches, added chequebooks or gateways' chequebooks has nothing to fund: What's
  needed, Send and Arrival read "Not needed", and only the brand wallet is checked. A run that holds
  them beside the nodes' own items funds the nodes as usual. The password asked at Run is not kept:
  a wrong one is said in the confirm step, and Cancel in its dialog asks for nothing.
- A run ended by a user says "Ended by" the user "before the operation was asked for. What was sent
  stays on the nodes."
- Cancel run and End run ask first, "Cancel this run?" and "End this run?". The question's button
  takes the step, and its X leaves the run as it is.
- Each step gets an audit entry with the run's id and who took it: `funding.run.start`,
  `funding.run.needs`, `funding.run.send`, `funding.run.operation`, `funding.run.cancel`,
  `funding.run.end` and `funding.run.dismiss`. The read that finishes a run records
  `funding.run.finish`, and the read that drops an id with no record `funding.run.ask_dropped`,
  both as the admin itself. The send and the operation keep their own audit entries.

## The header and the list

The header of every page shows one **Funding** indicator beside the export's, the archive's and the upload's, for
every signed-in user, while there is a run. It shows how many runs there are, such as "3 funding
runs", and where they stand: one run in its own line, and several by how many wait for a person,
have failed, are under way and are done, such as "1 waits for a person, 2 under way". On a phone it
is its icon with the number of runs in a badge of the indicator's colour. The console reads the
runs every 10 seconds, and every 5 seconds while a run's wizard is open, so the indicator follows
a run without anything being open.

The indicator opens the list of the runs. Its first line says how many places are taken, such as
"3 of 5 places in use. A finished run holds none." Then come the open runs, oldest first, and the
finished ones nobody dismissed. Each line shows the run's title, who started it and where it
stands, in the colour of its own state:

| Where the run stands                          | The line says                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| What's needed                                 | Waits for a send to 2 nodes                                                                            |
| What's needed, another send on its way        | Waits for another send from the brand wallet                                                           |
| Send                                          | Sending to 2 nodes                                                                                     |
| Arrival                                       | Waits for the funds to arrive on 1 node                                                                |
| Arrival, slow                                 | The funds are slow to arrive on 1 node                                                                 |
| Run, before the confirm                       | Waits for its confirm                                                                                  |
| Run, another operation of its kind on its way | Waits for another stamp operation, for other chequebook moves, or for another archive stamp's purchase |
| Run, the operation under way                  | Under way                                                                                              |
| Done                                          | Done, or Failed with the reason                                                                        |

A line opens the run's wizard, over whichever page is shown. A finished run's line has Dismiss.
Dismiss all, on the line that says how many places are in use, dismisses every finished run, one
after the other.

The indicator is orange while a run waits for a person or has failed: at What's needed or at the
confirm with the turn free, at a slow arrival, and once failed. It is green when every run in the
list is done, and takes the look's accent otherwise.

With a run open, the admin reads the manager for the runs at most once in 5 seconds, whoever asks:
every console's read within that time shares one reading. A step a user takes reads afresh. A
finished run in the list reads its own sends and its operation's record by their ids, and asks the
manager for neither the nodes nor whose turn it is. With no run open, the admin asks the manager
for neither.

## The wizard

The wizard draws the run it is given and holds no step of its own. Every step it takes goes to the
admin, and the answer is the run as it stands then.

- It closes at any moment with the X or Esc. Closing it stops nothing: the run stays in the list,
  and anyone opens it again there.
- The arrow at its top left goes back: it closes the wizard and opens the list of the runs.
- A run that left the list, cancelled or dismissed by another user, closes its wizard.
- Any signed-in user opens and continues any run. Send asks for the password of the user who
  presses it.
- The Run step reads the nodes and the price afresh each time it is shown.
- The archive panel's new stamp is a run of its own kind. It names the archive it is for, and its
  operation is the confirm of that archive's purchase. The archive then follows the purchase as it
  does any other.

## The API

Every route is a session route under `/api/funding/runs`, and the writes pass the same-site check.
The shapes are in the admin's common package, `fundingRun.ts`.

| Route                 | Takes                            | Answers                                                                                                                  |
| --------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /`               |                                  | The runs: the open ones and the finished ones nobody dismissed                                                           |
| `POST /`              | The choice, the title, the needs | 201 and the run; 409 `funding_run_refused` with `in_run` and the id of the run that holds what it names, or with `limit` |
| `GET /:id`            |                                  | The run; 404 `funding_run_not_found`                                                                                     |
| `POST /:id/needs`     | The needs                        | The run                                                                                                                  |
| `POST /:id/send`      | The acting user's password       | 202 and the run; 401 `invalid_credentials`, 429 `too_many_attempts`                                                      |
| `POST /:id/operation` | The operation's own request      | 202 and the run                                                                                                          |
| `POST /:id/actions`   | `cancel`, `end` or `dismiss`     | The runs                                                                                                                 |

A step that does not apply where the run stands is refused with 409 `funding_run_refused` and
`not_now`, one that waits its turn with `turn`, and an operation that names something the run did
not choose with `not_chosen`. A run answers what can be done to it now in `actions`, so the console
offers those steps alone.

## The tables

Migration 038 adds three tables:

- `funding_runs`: one row a run, with the choice, the needs and the state. An open run holds one of
  five slots, each once, so the database keeps open runs to five.
- `funding_run_holds`: what the open runs hold. Its primary key is the kind and the key of a hold,
  so the database keeps each batch, chequebook, Buy new row and archive to one open run. A run's
  rows go when it leaves `open`.
- `funding_run_events`: what was done to a run, in order, with who did it, and for a send and for
  the operation the id of its record.
