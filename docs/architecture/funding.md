# Funding from the admin

This is a concepts page. It explains how a brand keeps its stages funded from the admin: the brand
wallet, the four tabs of the Funding page, who signs and pays for each operation, and the rules
that keep the money safe. Every funding operation goes through the manager, and the admin talks
to no Bee node and no chain itself.

Three kinds of balance keep a stage alive. Each Bee node has a wallet on Gnosis Chain, holding xDAI
for gas and xBZZ, the Swarm token. Each node that uploads holds postage batches (stamps), bought in
xBZZ, which pay for the storage of what it writes and expire when their balance runs out. And each
node has a chequebook, a contract it pays its peers from for bandwidth.

## The brand wallet

The admin creates a brand wallet on its first start with `BRAND_WALLET_SECRET` set. Its private
key is stored in the admin's database, encrypted with AES-256-GCM under that secret, and its
address is shown on the Funding page with a QR code. The brand sends xDAI and xBZZ to that address
from any wallet it likes.

- The key is decrypted only to sign, and is never logged or answered.
- A wallet created under one secret opens under no other, so the secret stays with the env file.
- `wallet:export`, a command run on the host, prints the key once, as the backup a brand receives
  at handover. With it the brand can move the funds from any wallet app.
- The wallet has no spending limits. The brand keeps in it only what the coming months need.

One admin holds one brand wallet.

## The Funding page

The page has five tabs. The first three keep what you tick, type and choose while you stay on the Funding
page, so switching tabs loses nothing. A reload starts the tabs afresh, and a funding wizard's run
stays where it was, in the header of every page.

### Balance tab

The brand wallet's balances, then every node grouped by stage, each with its wallet's balances.
You type an amount beside a node, which ticks its row, and send from the brand wallet. Clear all
empties every amount at once. The password is asked again before every send. The funding wizard of
the Stamps and Chequebooks tabs sends on its own and leaves these amounts as they are.

A node shows as the same card on all three tabs: its name, its stage and role in grey under it,
then its wallet address in short with a copy button. Beside the address, a chip says New address
or Address changed while the brand wallet may not send to it yet; a confirmed address shows no
chip. An added batch or chequebook takes the same card, as the tabs below say.

### Stamps tab

The catalogue batch first, then the archive stamps, then each stage's batches. You choose Top up or Dilute and tick batches,
one at a time, a stage at a time or all at once. One days slider, any whole number of days from 1,
or 1 or 2 dilution steps, applies to every ticked batch, and each row shows what its batch has left
after the operation and what it costs. The bar under the tables says what the ticked top-ups come
to with the funding wizard's 10% price margin, and the margin in brackets. Each node's amount is
rounded up as the wizard sends it. An added batch counts at its cost, since the brand wallet tops
it up by contract without a margin, and while no node's batch is ticked the line names no margin.
The total, rounded up to three decimals, is the most the brand wallet pays for the top-ups, so a
brand wallet that holds it is not left short. Start Wizard, in that bar, opens the funding
wizard for the operation, such as "Top up 3 batches" ([Funding the nodes](#funding-the-nodes)): it
sends each node what it lacks for the operation, then asks for the operation in a confirm step
without the password, because each node pays from its own wallet and nothing more leaves the brand
wallet.

- Every batch the manager reads whole, usable and not expired can be topped up.
- A dilution takes at most 2 steps and must leave the batch 7 days or more.
- The catalogue batch can be topped up and diluted like any other. A move of the catalogue to
  another batch is not handled here: the tab lists only the designated catalogue batch.
- **Auto top-up** is a switch on the row of every batch the tab tops up. Marking takes a session
  and no password, as a top-up by hand does. A marked row shows its last automatic top-up, when the
  next one falls due and what it costs, and what stopped the last attempt.
  [Auto top-up](#auto-top-up) says what a mark does.
- **Buy new** is on the row of a rung's batch, of a single-node stage's batch and of the catalogue
  batch once that batch has expired, once its node holds it no more, and where none is set. A batch
  that is ending or full keeps Top up and Dilute. [Buying a new batch](#buying-a-new-batch) says
  what the button does.
- **Archive stamps** are the immutable batches on the catalogue node that recordings are archived
  onto ([web2-admin.md](web2-admin.md#archiving-a-recording)). They have a group of their own,
  "Archive stamps", under the catalogue batch and above the stages. The group lists each with its
  label, the node that holds it, depth, time left, room and the qualities on it, and tops them up
  and dilutes them like any other, through the node that holds it, whose wallet pays. A stamp
  that is not written any more takes top-ups only.
  **Buy archive stamp** opens the buy dialog: a depth with what it holds, the days it lasts and
  what it costs. It is the same form as Buy new's: the catalogue node's wallet and what it is short
  of, in xBZZ, and Start Wizard, which opens the funding wizard
  ([The funding wizard](#the-funding-wizard)). The wizard confirms the stamp without the password,
  since the catalogue node pays, buys it, and follows it until it is usable or failed. A stamp being
  bought shows in the group until it is usable. With a manager that offers no purchases the wizard
  says so. A stamp left on a node that is the catalogue node no
  longer is not topped up or diluted here unless that node is a stage's node, since its wallet is
  funded outside the admin.
  A stamp that has run out has a trash button at the end of its row. It asks first, then the admin
  asks the manager's funding API to take the stamp off its list. The manager reads the stamp from
  its node then, and refuses one with time left or one its node did not answer for. A stamp
  removed leaves the tab, and recordings archived only on it show as expired. Nothing changes on
  Swarm or on the chain, and adopting the batch again in the manager brings it back.
- **Added batches** come last, in a group of their own: batches no node of the manager holds, such
  as a gateway's, that the brand wallet tops up itself by contract
  ([Added batches and chequebooks](#added-batches-and-chequebooks)). Each row shows the batch id,
  then, under it, a node's card in which its label is the name and its comment, when it has one, the
  grey line under it, with the pencil and the trash button at the end of the card's last line; then
  depth and time left. Ticked, it shows its time left after, its cost, and as its wallet after what
  the brand wallet holds once it has paid for every ticked added batch, with "Brand wallet" under
  it, in red with what it lacks when it cannot pay. It shows no fill. An added batch takes top-ups
  only, no dilution and no Buy new, and an expired one is not topped up. It can be marked for auto
  top-up. **Add batch**, under the group, asks for the batch id, a label and an optional comment,
  without the password. The batch id's field shows a fixed `0x` and takes the 64 hex digits as a
  Bee node prints them, dropping a pasted `0x`. The pencil on its row, **Edit**, changes the label
  and sets, changes or clears the comment without the password. The trash button beside it asks
  for the password and takes the batch off the list.

### Chequebooks tab

Each stage's nodes with their chequebooks: the available balance, the total and the uncashed
cheques, to the last digit. The available balance is the one that matters, because the total
includes cheques already written that a peer has not cashed yet. The catalogue node is listed
first: it pays its peers for every recording it copies onto an archive stamp.

You type one target in xBZZ, 1 xBZZ or more, and tick chequebooks. One under the target takes a
deposit of the difference from its node's wallet, one over it a withdrawal of the difference into
its node's wallet, and one at the target is left as it is. Start Wizard, under the tables, opens the
funding wizard for the moves, counting only the chequebooks that move, such as "Apply 2 chequebook
moves": it sends each node what it lacks for its deposit or its gas, then asks for the moves in a
confirm step without the password.

- The admin works each move out again from the balance it reads when the request arrives, and
  never moves more than the confirm step showed. A chequebook that grew since takes a smaller deposit,
  and one that paid out since a smaller withdrawal, so a withdrawal never leaves it under the
  target. A chequebook already at the target or past it refuses the request.
- A busy node keeps paying its peers, so a deposit lands near the target rather than on it.
- A gateway's chequebook takes deposits only, paid by the brand wallet by contract, since the
  manager moves only a deployment's own Bee node's chequebook. It keeps its available balance from
  its node's reading.
- **Added chequebooks** come last, in a group of their own: chequebooks of nodes the manager does
  not run ([Added batches and chequebooks](#added-batches-and-chequebooks)). Each shows a node's
  card: its label as the name, its comment as the grey line under it when it has one, and its
  address in short with a copy button, the pencil and the trash button beside it where a node's
  chip sits. Then its total, read from the chain; its
  available balance is not known, so its deposit is worked out against its total. It takes deposits
  only, paid by the brand wallet by contract, and its Wallet column says "Brand wallet". Ticked,
  its Wallet after, as a gateway's, shows what the brand wallet holds once it has paid for every
  deposit it makes by contract, with "Brand wallet" under it. **Add
  chequebook**, under the group, asks for the address, a label and an optional comment, without the
  password. The pencil, **Edit**, changes the label and sets, changes or clears the comment without
  the password. The trash button asks for the password and takes the chequebook off the list.
- The manager carries each move out through its own chequebook path and journal, so a move from the
  admin shows in the manager's chequebook history too.

### Auto top-up tab

The settings of [auto top-up](#auto-top-up), and what its three jobs are doing.

- **The numbers:** Top up when under (7 days), Top up to (14 days), Look ahead (1 day), Margin
  (10%), the xDAI warning (0.1 xDAI), the chequebook warning (1 xBZZ), under which any node's
  chequebook is warned about, and the daily ceiling, which is half the monthly estimate while the
  field is empty. Saving them asks for the password.
- **A pause switch for each job**, with the job's last run and its outcome, and **Run jobs now**
  under them, which runs the jobs that are not paused at once.
- **Where things stand:** the monthly estimate for the marked stamps beside the brand wallet's
  balances, what the wallet job sent in the last 24 hours, the top-ups coming up with each stamp's
  time left now (Time Left (Current), the manager's reading the jobs work from), the warnings that
  stand, and each notification channel: whether it is on, when it last took a notice and why one
  failed. The channels are set on the Notifications page ([notifications.md](notifications.md)).
- **Disable auto top-up for this stamp**, under a warning about a marked stamp, a top-up that
  failed or a stamp that expired, takes the stamp's mark off, and the warning goes with it. It is
  how a stamp the Stamps tab no longer lists, such as a batch its node holds no more, is switched
  off.

### History tab

Every funding action taken through the admin, by a user or by auto top-up, as one timeline: the
sends, the top-ups and dilutions, the purchases, the chequebook moves, the brand wallet's contract calls, the added batches and chequebooks, the changes of auto top-up's
settings and the notices sent. Each line has its result, and a link to its transaction on Gnosis
Chain where it has one. Each column's filter picks a range of dates, the kind of action or the
result, or searches the target, the executing user or the transaction.
[funding-history.md](funding-history.md) explains it.

### Funding the nodes

Each node pays for its own stamp and chequebook operations, so the Stamps and Chequebooks tabs show
any node short of xBZZ or out of xDAI. The funding wizard ([The funding wizard](#the-funding-wizard))
sends each short node what it needs from the brand wallet before it asks for the operation:

- **For a stamp operation**, a top-up or a dilution on the Stamps tab, and buying a batch or an
  archive stamp too: enough xBZZ to bring the node to the operation's cost plus 10% of that cost,
  `cost × 1.10 − what it holds`, rounded up to three decimals. The margin covers a price that rises
  while the xBZZ is on its way.
- **For a chequebook deposit**, on the Chequebooks tab: exactly the xBZZ the node lacks, rounded up
  to three decimals. A deposit's amount does not move with the price.
- **For the gas**, 0.01 xDAI for a node with none.

The wizard sends to a node only while it lacks what the operation itself costs: the margin changes
the amount, not when funding is asked for.

### The funding wizard

Every funding operation is asked for through the funding wizard: the Stamps tab's Top up and
Dilute, the Chequebooks tab's Apply, Buy new, Buy an archive stamp, and the archive panel's new stamp
([web2-admin.md](web2-admin.md#archive-stamps)). None has a confirm of its own. The button that
opens the wizard reads Start Wizard. It is on while every check passes, and while the only problems
are funding ones, a node short of xBZZ or holding no xDAI. Any other problem turns it off. The wizard
is a dialog that funds the short nodes from the brand wallet and then runs the operation, all in the
one modal, in five steps. Its title is "Fund the nodes for" the operation.

Each use of the wizard is a **run** on the admin server ([funding-runs.md](funding-runs.md)). The
run holds what was chosen, what each node needs, its sends and its operation, and the admin reads
where it stands each time it is asked. A reload, another page and another user's console show the
run at the same step.

- **Start Wizard** starts a run and opens its wizard. On a batch, a chequebook, a Buy new row or an
  archive that an open run holds, it opens that run's wizard. It stays on while another operation
  of its kind is on its way: the run waits its turn at Run.
- **Five runs** are open at most, for the whole admin. A sixth start is refused with "All five
  funding runs are in use. Wait for one to finish, then start the wizard again."
- **The header** of every page shows a Funding indicator with the number of runs, for every
  signed-in user. It opens the list of the runs, each with where it stands, and a run in the list
  opens its wizard.
- **Any signed-in user** opens and continues any run. Send asks for the password of the user who
  presses it.
- **Several runs fund one node**, each for its own operation: a top-up, chequebook moves and a
  purchase on one node run side by side.

With nothing to fund, the run starts at Run. What's needed, Send and Arrival read "Not needed", and
the title names the operation alone, such as "Buy an archive stamp".

An added batch, an added chequebook and a gateway's chequebook are paid for by the brand wallet
itself, by contract ([One top-up, two routes](#one-top-up-two-routes)). For them only the brand
wallet is checked, and Send and Arrival read "Not needed". Run asks for the password when the run
holds one of them, and Done shows each of their transactions' links on Gnosis Chain. One run can
hold both kinds.

The steps:

1. **What's needed:** each node and what it needs, sized as [Funding the nodes](#funding-the-nodes)
   says. The admin fixes each node's target as the run starts: what the node held at its own
   reading, plus what it needs.
   While the brand wallet is short, the wizard names the shortfall of each token and the wallet's
   address, and goes no further until Check again finds the wallet funded. A node whose address is
   not confirmed stops it too: confirm it on the Balance tab. While another send from the brand
   wallet is on its way, the run waits its turn and says so.
2. **Send:** the transfers from the brand wallet, behind the password, as the Balance tab sends them,
   each followed until it is mined.
3. **Arrival:** the admin reads the nodes until each holds its target. After 2 minutes the wizard
   says the funds are slow to arrive, and Send what is still missing sends only the difference.
4. **Run:** the operation's confirm step: the batches, chequebook moves or stamp to buy, read
   again with today's price, what each comes to, and the button that asks for it. The choice is the
   run's own. Cancel run gives the run up while nothing has moved, and End run ends it once a send
   was made, leaving what was sent on the nodes; each asks first. Then the operation's progress, as its tab shows it. A
   node that is short again at today's price takes the run back to What's needed with just the
   difference. While another stamp operation, other chequebook moves or another archive stamp's
   purchase is on its way, the run waits its turn and says so.
5. **Done:** once the operation has come to its end, the wizard says so under its results: each
   transaction's link on Gnosis Chain's block explorer for a stamp operation or a chequebook move,
   the purchase's lines for Buy new, and the purchase's line for an archive stamp once it is usable
   or failed. The run has finished, done or failed, and stays in the header's list until someone
   dismisses it.

While a send is on its way, the nodes are waited for or the operation runs, the step under way
shows a spinner and a line says what is happening. The X at the wizard's top right and Esc close it
at any moment, and a click beside it leaves it open. Closing it stops nothing: the run stays in the
header's list, and anyone opens it again there.

### Select all

The Stamps and Chequebooks tabs take Select all and Clear, and a checkbox before each group's name
ticks or clears that group. The Balance tab takes Clear all only.

### Progress

A stamp operation or a transfer counts as done once it is mined. A chequebook move reads Mined once
its block is in and Confirmed once that block is final, about 3 minutes later on Gnosis Chain.

## Buying a new batch

A batch that has run out cannot be topped up, and the node drops it some time later. **Buy new** on
its row buys the batch that takes its place, and the manager and the admin put it to use by
themselves.

**The dialog** opens with the manager's recommendation: the depth and the kind of the batch being
replaced, and 30 days (`BATCH_BUY_DEFAULT_DAYS`). The depth, the kind for a rung, and the days can
be changed, a whole number of days from 2. The calculator shows the cost in xBZZ, the life in days
at today's price, what the batch holds before its fullest bucket fills (Swarm's effective volume of
an unencrypted batch without erasure coding, not its `2^depth` chunks), the paying node's wallet,
and what the wallet is short of, in xBZZ rounded up to three decimals as the funding wizard rounds,
such as "The node's wallet is 0.219 xBZZ short of the batch's cost.". The archive stamp's dialog
shares this form and says the same of the catalogue node's wallet.
The dialog's one button, Start Wizard, closes it and opens the funding wizard, named for the
dialog, such as "Buy a new batch for rung-720p" ([The funding wizard](#the-funding-wizard)). The
wizard fills a short wallet with the price margin, then buys the batch as chosen in its own modal.
Its confirm step names the batch, the exact cost and what follows the purchase, and asks no
password, since the node pays from its own wallet. A price that moved since that step read it
refuses the purchase with the new cost, and the wizard prices the batch again. Once the node's row
offers no purchase, the wizard says so and buys nothing.

**A rung's batch**, and a single-node stage's own:

1. The manager buys the batch on the rung's node and reads the node until it calls the batch
   usable, which takes some minutes. After an hour without it the purchase stops as failed, and
   **Try again** takes it up from there. Nothing is bought a second time.
2. The manager sets the batch on the rung, as its own buy form does, which writes the pool string
   of every uploader that follows the rung.
3. The manager restarts those uploaders one stage at a time with the stage's settings Apply, the one
   its own console runs. Before it restarts a stage it reads the batch of every rung that stage's
   uploader pays with, on each rung's node, and judges it as the uploader's start check does, under
   the stage's own `STAMP_MIN_TTL_HOURS`, `STAMP_MAX_UTILIZATION` and `UPLOADER_START_GATES`. An
   uploader restarted while one of its rungs has a batch that check refuses does not start, so the
   stage waits instead, naming those rungs, and the manager reads them again every 30 seconds. Once
   every rung passes, it applies the stage when the batch is the only setting the running uploader is
   behind on and no broadcast is live. Live is read twice, 15 seconds apart.

While the bought batch waits to become usable, the row already shows each stage whose other rungs
all have usable batches, as "Restarts once the new batch is usable.", with its two buttons shown and
disabled, since there is nothing to skip. A stage another of whose rungs has no usable batch shows
once the batch is set, waiting for the other rungs.

The row shows a line for each stage:

| Line                                 | What it means                                                                                                                                                                                                              | What to do                                |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Restarting, then restarted           | The Apply runs, and then the uploader pays with the new batch                                                                                                                                                              | nothing                                   |
| A broadcast is live                  | The manager looks again every 30 seconds and restarts the uploader when the broadcast ends                                                                                                                                 | wait, or **Restart now**                  |
| Cannot tell whether one is           | The manager could not read the engine, and waits as if a broadcast were live                                                                                                                                               | wait, or **Restart now**                  |
| Other saved settings wait            | An Apply would carry more than the batch, so the manager applies nothing                                                                                                                                                   | apply the stage in the manager            |
| Waiting for the other rungs' batches | A rung the uploader pays with has no batch its start check takes, and the reason names the rungs. The manager restarts the stage on its own once every rung has one                                                        | wait, **Try again** or **Skip restart**   |
| Waiting for an earlier deploy        | A deploy holds the stage: an earlier one of its own, which is released on the manager's stage page, or another stage's on the host, which ends on its own. The manager restarts the stage on its own once nothing holds it | wait, **Try again** or **Skip restart**   |
| The restart did not go through       | The uploader did not start, and the manager's stage page shows why                                                                                                                                                         | **Try again** or **Skip restart**         |
| Restart skipped                      | The batch stays set on the rung, and the uploader takes it at its next restart                                                                                                                                             | nothing                                   |
| Stopped                              | The stage does not run. It takes the batch at its next start                                                                                                                                                               | nothing                                   |
| Pool string set by hand              | The stage's pool string is another than the pool's own, so the manager leaves it                                                                                                                                           | set the batch on the stage in the manager |

**Restart now** asks first and then restarts the uploader although a broadcast is live, once every
rung has a batch the uploader starts with. The broadcast pauses while the uploader is recreated,
seconds for a short one and up to about five minutes for a long one, and the recording is kept.
After the restart a stream's feed goes on from where the uploader finds its head, and from the start
where the network holds none of it.

**Try again** and **Skip restart** sit in the line of a stage that waits for its rungs' batches or
for an earlier deploy, or whose restart did not go through. Try again asks the manager to look at
the stage again at once; the manager answers straight away and does the work behind its answer. Skip
restart asks nothing first. It ends the purchase once every other stage is settled, and the batch
stays on the rung and goes into use with the uploader's next restart. The purchase then reads "Set
on the rung. It goes into use at the uploader's next restart." When a stage line offers Try again,
the purchase offers none of its own.

**The catalogue batch**:

1. The manager buys an immutable batch of depth 18 or more on the catalogue node and waits until it
   is usable, as for a rung.
2. The manager designates it as a move from the batch designated before.
3. The admin moves the catalogue onto it by itself: every slot of the feed is stamped again from the
   bytes the admin recorded, then the thumbnails, then the switch
   ([stages.md](stages.md#a-batch-bought-on-the-stamps-tab)). The feed keeps its owner and its
   topic, so the viewer and the gateway read on as before. The row shows the slots done.
4. The admin asks the manager to release the previous batch, and the purchase is done.

With the catalogue move switched off (`CATALOGUE_MOVE_ENABLED=false`) the catalogue row offers no
purchase and says so.

One purchase runs on a node at a time. Every purchase, restart and release gets an audit entry.

A purchase that failed after its batch was bought holds its row, whatever its age: the batch was
paid for and never put to use, so the row offers **Try again** in place of **Buy new**, until a
later purchase of that node is done. The hold lasts only while the bought batch is still on its node
with time left:

- The manager itself refuses a second purchase for that node and that purpose, with a sentence that
  names the check, while its node still holds the bought batch with time left. A node it cannot read
  keeps the refusal.
- The purchase carries the bought batch's state as the manager last read it (`batchState`). Once it
  reads expired or gone, no check can put the batch to use, and the row offers **Buy new** again.
  While the state is absent, the purchase holds its row.

A release the manager refuses ends the catalogue purchase as done, with the manager's sentence on
its row: the catalogue is written with the new batch, and the previous one is released on the
manager's own page.

## One top-up, two routes

A top-up of a batch and a deposit into a chequebook go one of two routes, behind one interface in
the admin, and the admin reaches both through the manager's funding API alone.

- **The node route**, for the manager's own nodes: the node signs and pays from its own wallet,
  through its Bee API, and the brand wallet sends the node what it lacks first.
- **The contract route**, for added batches, added chequebooks and gateways' chequebooks: the
  brand wallet signs and pays the contracts itself, and the manager relays the signed calls. No node
  and no Bee API takes part.
  - A batch takes two calls: the xBZZ token's `approve` of the postage contract for exactly the
    top-up's cost, the amount per chunk times 2^depth, then the postage contract's `topUp` once the
    approval is mined.
  - A chequebook takes one xBZZ `transfer` of the deposit.
  - Contract calls go one at a time, under the send lock of the brand wallet's sends and the 30
    minutes an `unknown` one holds the next back ([Settling a send](#settling-a-send)).
  - `approve` sets the allowance rather than adding to it: a `topUp` that fails leaves its
    allowance behind, and the next approval replaces it.

## Added batches and chequebooks

The Stamps and Chequebooks tabs take batches and chequebooks that no node of the manager holds, so
the brand wallet can keep them funded. The manager keeps the list in its own database and reads
each item from the chain at each inventory reading.

- **Adding a batch** takes its id, a label and an optional comment, and asks for no password. The
  manager checks that the postage contract holds it, that it has not expired, that it is none of
  the manager's own and that it is not on the list already.
- **Adding a chequebook** takes its address, a label and an optional comment, and asks for no
  password. The manager checks that Swarm's chequebook factory deployed it, that it is not the
  chequebook of a node it lists, gateways included, and that it is not on the list already. The
  factory is Bee's own for Gnosis Chain.
- **The comment** is up to 120 characters, kept by the manager beside the label. It shows only in
  the item's row, under the label: History lines and alerts name the item by its label.
- **Editing** one, with the pencil beside the trash button, opens "Edit" and the item's label:
  the label, by the rule of an addition, and the comment, which an empty field clears. Save sends
  only what changed, and nothing when nothing did. An edit asks for no password, since it changes
  nothing on the chain and pays nothing. A rename shows in History as "Renamed", with the label
  before and after; lines written before it keep the label they had.
- **Removing** one asks for the password and changes nothing on the chain. A marked added batch
  that is removed keeps its mark, which reads as gone on the Auto top-up tab until it is taken off.
- Every addition, removal, rename, comment change and contract call shows in the
  [History tab](#history-tab).

## Auto top-up

A stamp marked for auto top-up is kept alive by the admin. A marked stamp with under 7 days left is
topped up to 14 days at the price of that moment, paid by the node that holds it. When that node's
wallet is short, the brand wallet sends it what the top-up lacks, a day after an alert announced
it.

Every batch the Stamps tab tops up can be marked: the catalogue batch, the archive stamps, each
stage's batches and the added batches. An added batch is topped up by the wallet job itself, from
the brand wallet by contract, and its time left is the manager's reading of the chain. A mark belongs to one batch. A new batch starts unmarked, and so does one bought
with Buy new in place of a marked stamp. The time a stamp has left decides, read from a node whose
view of the chain is within 120 blocks of the tip. How full a batch is plays no part.

### The three jobs

A tick every 10 minutes reads the manager's inventory once and runs three jobs in order. Each has a
pause switch on the Auto top-up tab. One backend runs a tick at a time, under a lock in the
database.

**Run jobs now** on the Auto top-up tab runs a tick at once, or right after the one under way. It
runs what the next tick would run, by the same rules, so it needs no password. While another
backend holds the lock it is refused, and that backend's run shows on the tab once it ends.

1. **The alert job** moves no money. For a marked stamp within a day of the threshold it works out
   the days the top-up adds, its cost, the cost plus the margin, and what the brand wallet will
   send the stamp's node. It records that alert, shows it on the Auto top-up tab and sends it as a
   notice. For an added batch the send is the top-up's cost, which the brand wallet pays by contract,
   with no gas. It checks every node's chequebook against the chequebook warning, marked stamps or
   none, and every added chequebook's total, and sends the notices of every warning that stands.
2. **The wallet job** sends from the brand wallet, signed with no password. For a due top-up whose
   node holds less xBZZ than it costs, it sends the node what it lacks for the cost plus the
   margin. A node that holds less than 0.001 xDAI for each of its due top-ups is sent 0.01 xDAI.
   One send carries a transfer for each node, over the path a send from the Balance tab takes.
   A due added batch it tops up itself, by contract, one batch a run, under the same notice rule,
   amount rule, daily ceiling and send lock, with no password. It follows each top-up up at its
   next runs, sends the `topUp` once the approval is mined, and clears the batch's "a top-up
   failed" once the top-up is confirmed. Pausing the wallet job pauses these too.
3. **The stamp job** asks for one stamp operation with the top-up of every due stamp whose node
   holds its cost in xBZZ and 0.001 xDAI for its gas. A top-up adds the whole days missing to the
   level. A short node's stamps follow at a later tick, once the wallet job's send is mined. It
   leaves added batches to the wallet job.

Several stamps on one wallet are counted together, the one with the least time left first. A job
that meets a person's open send or stamp operation waits for the next tick.

### From alert to top-up

| Time left on the stamp | What happens                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 14 days                | It was just topped up                                                                                             |
| Under 8 days           | The alert is recorded and sent as a notice: the 7 days the top-up adds, its cost, the cost plus 10%, and the send |
| Under 7 days           | The top-up is due. A node that holds enough is topped up in that tick. A short node is sent what it lacks         |
| About 10 minutes later | The send is mined, the stamp is topped up and is back at 14 days                                                  |

- **The notice rule.** The wallet job sends for a top-up once its alert is a day old. The day
  counts from one notification channel taking the alert's notice, or, with no channel on, from the
  alert showing on the tab. A stamp with under 2 days left is sent for at once, and the notice says
  so. The Auto top-up tab shows when the send goes: whichever of the two comes first, and not
  before the top-up is due.
- **The amount rule.** A send is at most what its alert said. When a top-up lacks more than that,
  a new alert goes out with the new figure and its day counts again. The margin covers a day of
  the price's fastest rise: the price oracle moves it by at most 0.08% each 152 blocks, 9.5% a day.
- **One alert, one top-up.** An alert covers the one top-up it names. Once a top-up of the stamp,
  by the stamp job or by hand, is confirmed, the next tick whose reading holds it records the next
  top-up's alert afresh, and its day counts again. When the numbers are saved, the next tick records
  every alert again with the new figures; the notice already given still counts while the send is
  no larger and adds no gas. The top-ups coming up on the Auto top-up tab show the alert's figures,
  so they show the next top-up's within a tick of a top-up or a save.

What a marked stamp's state means for the stamp job:

| The stamp                                              | What happens                                                           |
| ------------------------------------------------------ | ---------------------------------------------------------------------- |
| At the threshold or above                              | Nothing                                                                |
| Under the threshold, its node holds enough             | Topped up to the level                                                 |
| Under the threshold, its node is short                 | Waits for the wallet job's send                                        |
| Expired, or its node holds it no more                  | One notice goes out, and the row keeps Buy new                         |
| Bought and waiting to be usable                        | Waits until the node calls it usable                                   |
| Its node is unread, or its view of the chain is behind | Left for that tick. After an hour it is a failure                      |
| Full                                                   | Topped up like any other. Room is a dilution's or a new batch's matter |
| Topped up automatically a short while ago              | Topped up like any other once it is under the threshold again          |

### Notices and warnings

The alerts and warnings show on the Auto top-up tab and go out as notices on every notification
channel that is on: email, Slack and Telegram ([notifications.md](notifications.md)). With no
channel on they show on the tab alone.

Every notice is short: its title says what is wrong and where, and starts with `[Funding]`; its
text is a line of numbers and a line of what to do, with no explanation and no footer. A time left
reads `7 d 20 h`, a moment `08 Dec 05:00 UTC`, a batch `0xefef…efef`, and the brand wallet's
address is given whole.

| Notice                                | When it goes                                                                               | What it says                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[Funding] 2 stamp top-ups coming up` | A marked stamp comes within a day of its top-up. Once for each top-up                      | Each stamp with its node, time left, when it falls due, the days it gets and their cost; what a short node is sent and when; the brand wallet and if it is enough |
| `[Funding] Brand wallet low on xBZZ`  | Its xBZZ is under the monthly estimate. Once, then daily                                   | The balance, a month of top-ups, how long the balance lasts, and how much xBZZ to send to the address                                                             |
| `[Funding] Brand wallet low on xDAI`  | Its xDAI is under 0.1. Once, then daily                                                    | The balance, the warning, and the address to send xDAI to                                                                                                         |
| `[Funding] Top-up failed: <stamp>`    | A due marked stamp could not be topped up, or for an hour its node was unread or unfunded  | The time left, the cause with the node it concerns, and what to do                                                                                                |
| `[Funding] Stamp expired: <stamp>`    | Once                                                                                       | Its node and batch, and to buy a new one, mark it and unmark this one                                                                                             |
| `[Funding] Chequebook low: <node>`    | A node's chequebook can pay out less than the chequebook warning, 1 xBZZ. Once, then daily | What it can pay out, the warning, and where to deposit: the Chequebooks tab, where the brand wallet pays a gateway's or an added one by contract                  |

A warning keeps its subject, the notice title without `[Funding]`, on the first line of its
message, and the Auto top-up tab shows the message as it is kept. Warnings raised by the same tick
go together as `[Funding] 3 new warnings`, each with its subject and lines. The daily repeat,
`[Funding] 2 warnings still open`, lists each by its subject and since when, and points to the Auto
top-up tab.

A warning is recorded by the job that sees its cause, at once and in the database, so it stands
whichever backend runs the next tick. The alert job sends the notices of every warning that stands.

| Warning                             | Raised by      | For                                                                                                                                                            |
| ----------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A top-up failed                     | the stamp job  | An operation refused or failed, a node the admin funds no more                                                                                                 |
| A top-up failed                     | the wallet job | A stamp due for an hour that no send can go for: the daily ceiling, a short brand wallet, an unconfirmed or changed address, an `unknown` send                 |
| A top-up failed                     | the alert job  | A node unread or behind for an hour, a node short for an hour while the wallet job is paused, and an added batch due for an hour while it is paused            |
| The brand wallet is low, both kinds | the alert job  | The brand wallet's xBZZ under the monthly estimate, its xDAI under the threshold                                                                               |
| A marked stamp expired              | the alert job  | A marked stamp that ran out                                                                                                                                    |
| A node's chequebook is low          | the alert job  | A node's chequebook under the chequebook warning, for every node the manager lists, each once, marked stamps or none, and an added chequebook's total under it |

The stamp job clears "a top-up failed" after a top-up, and the alert job clears it once the stamp
is due no longer. The alert job also keeps, for every marked stamp, since when its node is unread
or behind; a node whose view of the chain the manager does not report counts as behind. For an
unread node it raises "a top-up failed" only for a stamp whose top-up was coming at its last
reading.

The alert job clears "a node's chequebook is low" once the chequebook holds the chequebook warning
or more, when the node answers that it has no chequebook, and when the manager lists the node no
more. It leaves the warning as it stands while the chequebook cannot be read, and while a tick
reads no inventory, since then no job runs. A gateway's chequebook and an added chequebook are
warned about too, an added one against its total; their warning points to the Chequebooks tab,
where the brand wallet deposits by contract. Nothing deposits into a chequebook automatically.

- The monthly estimate is 30 days of top-ups for every marked stamp that can be topped up, added
  batches included, at today's price, with no margin.
- Every amount in the notices, the warnings and the jobs' outcomes, and on the Auto top-up tab, is
  rounded half up to two decimals, such as `0.19 xBZZ`, and one above zero that rounds to nothing
  reads `<0.01`. The jobs count the exact amounts.
- A "top-ups coming up" notice also lists every other top-up falling due within two days, and
  those are announced by it. At most one such notice goes out a day for top-ups that come up as
  time passes, and each of those is announced a day ahead or more. A top-up already due, a stamp
  marked since the last such notice and numbers saved since then are told of at the next tick, so
  the alert's day starts at once.
- A standing warning's first notice goes at once, together with the others raised by the same
  tick. The daily repeats go as one notice that lists every warning still open.
- A notice is given once one channel took it. One that no channel took is sent again at the next
  tick. A channel that could not take a notice another channel took gets it again at each tick for
  a day, with the time it was raised, while something it tells of still stands. The tab says why a
  channel failed. The top-ups go on.
- The alert job sends every notice and tries the waiting ones again, so while it is paused no
  notice goes out.

## Who does what

| Action                                          | Who signs                      | Paid from                   | Carried out by                                                               |
| ----------------------------------------------- | ------------------------------ | --------------------------- | ---------------------------------------------------------------------------- |
| Fund node wallets                               | the brand wallet, in the admin | the brand wallet            | the manager sends the admin's signed transfer out                            |
| Top up batches                                  | the node                       | the node's wallet           | the manager, through each node's Bee API                                     |
| Dilute a batch                                  | the node                       | the node's xDAI (gas)       | the manager, through each node's Bee API                                     |
| Buy an archive stamp                            | the catalogue node             | the catalogue node's wallet | the manager, through the catalogue node's Bee API                            |
| Buy a rung's batch                              | the rung's node                | the rung's node's wallet    | the manager, which then sets it and restarts the uploaders that follow       |
| Buy a catalogue batch                           | the catalogue node             | the catalogue node's wallet | the manager, which then designates it; the admin moves the catalogue onto it |
| Move chequebooks                                | the node                       | the node's wallet           | the manager, through each node's Bee API                                     |
| Top up an added batch                           | the brand wallet, in the admin | the brand wallet            | the manager relays the admin's signed `approve` and `topUp`                  |
| Deposit into an added or a gateway's chequebook | the brand wallet, in the admin | the brand wallet            | the manager relays the admin's signed xBZZ transfer                          |

Auto top-up runs the first two rows by itself, and an added batch's top-up: the wallet job is the
brand wallet funding a node wallet or topping up an added batch, and the stamp job is a node topping
up its batch.

An archive stamp stays with the node that bought it: one left on a former catalogue node is topped
up by that node, from its own wallet, and never diluted, since nothing is written to it any more.
The admin sends that node no transfer, since transfers go only to the stages' nodes and the
designated catalogue node, so its wallet is funded outside the admin, and the admin refuses to top
up or dilute its stamps, unless that node is also a stage's node. Before the catalogue moves to another node, top up the archive stamps it leaves
behind for as long as their recordings are needed.

The brand wallet's key never leaves the admin. For a transfer the admin builds and signs the
transaction itself, and the manager supplies the nonce and the fee, sends it and reports the
receipt. The admin checks a fee the manager supplies against a sane bound before it signs, and the
chain id is fixed in the admin.

## The manager's funding API

The manager serves the admin a funding API under `/api/admin-funding`, behind a bearer token, the
manager's API token, `MANAGER_API_TOKEN`. The admin holds the manager's address in
`MANAGER_API_URL` and the same token under the same name, `MANAGER_API_TOKEN`. Neither the token
nor a session cookie works on the other's routes. With the token unset in the manager the API is
off and every path under it answers 404.

It answers:

- every stage's nodes, with their wallet balances, batches (depth, time left, fill) and
  chequebook balances, and how many blocks each node's view of the chain is behind the tip,
- the catalogue node and its batch,
- the archive batches, each with the node that holds it,
- the brand wallet's balances,
- the added batches and chequebooks, read from the chain,
- the price of a top-up.

It does:

- send a signed transfer and report its receipt,
- top up and dilute batches,
- buy a batch on one route for three purposes: for a rung, for the catalogue, and as an archive
  stamp on the catalogue node. Only the parameters differ: the purpose, the node, the depth, the
  amount, the kind, a label, and the batch it replaces,
- follow a rung's and a catalogue's purchase up in the background: wait for a usable batch, set it
  or designate it, and restart the uploaders that follow a rung. Each step is in the manager's
  journal, so a manager that restarts goes on from it,
- restart a waiting stage now, take a stopped follow-up up again, and release the catalogue's
  previous batch, each as a call under the purchase,
- deposit into and withdraw from chequebooks,
- add a batch or a chequebook to its list, change its label, set or clear its comment, and take one
  off,
- relay the brand wallet's signed contract calls: the `approve` and the `topUp` of an added batch,
  and the xBZZ transfer into an added or a gateway's chequebook.

Each operation is a list, run item by item with each item's result reported, under a request id, so
a retry never runs an item twice. The manager journals each item before it starts it. The API never
answers a Bee API address, an RPC endpoint or a key. It takes https, or plain http only on the same
host.

## Safety rules

- An operation names only the manager's own nodes and batches, or an added batch or chequebook, or
  a gateway's chequebook.
- A contract call goes only to an item on the manager's list or a gateway's chequebook as the
  inventory reads it now. An approval allows exactly the top-up's cost, and a top-up is relayed only
  once its approval is mined. An added batch takes top-ups only, and not once it has expired; an
  added or a gateway's chequebook takes deposits only. The password is asked before a run's
  contract calls, and before every addition and removal.
- Transfers go only to node wallets the manager lists. The admin remembers each node's address, and
  a changed one needs an operator's confirmation before the admin sends to it.
- A dilution takes at most two steps, leaves at least 7 days, and is refused if the batch's depth
  moved since it was read.
- An archive stamp is named with the node that holds it, which pays for it. One not written any
  more is topped up only. One comes off the manager's list only once the manager, reading it from
  its node then, finds it expired or gone.
- A purchase names a node of the manager's own inventory: a rung's node or a single-node stage's
  for a rung's batch, of depth 17 to 40, and the catalogue node for a catalogue batch, immutable and
  of depth 18 to 40, and for an archive stamp, immutable and of depth 17 to 41. It buys the postage
  contract's floor of life or more. Its cost is within the node's wallet, which only a transfer from
  the brand wallet fills. One purchase runs on a node at a time.
- A purchase for a rung or for the catalogue replaces a batch that no longer pays: an expired one,
  one its node holds no more, or none. It names the batch it replaces, and a batch that changed
  since is refused.
- The manager restarts an uploader for the admin only as the follow-up of a purchase, only for the
  stages that follow the rung bought for, and only when the batch is the one setting the Apply
  carries. It releases a catalogue batch only as the one a purchase moved the catalogue from.
- A chequebook is brought to no target under 1 xBZZ, and a withdrawal goes to its node's own
  wallet, the one place Bee sends one.
- Every operator may fund. The password is asked again before every send a person starts from the
  brand wallet, and before the numbers of the Auto top-up tab are saved.
- The wallet job of [auto top-up](#auto-top-up) sends from the brand wallet with no password,
  within these limits:
  - only for a due top-up of a marked stamp;
  - only to a node whose address an operator confirmed, while it answers that address;
  - a day after the top-up's alert, or at once for a stamp with under 2 days left;
  - at most what the alert said, apart from a stamp with under 2 days left;
  - at most the daily ceiling in any 24 hours, half the monthly estimate while none is saved;
  - one gas transfer to a node in 24 hours;
  - one send at a time, behind the 30 minutes an `unknown` item holds the next send back.

  An added batch's top-up by contract keeps the same limits, counts toward the same daily ceiling,
  and goes one batch a run.

- The stamp job tops up only: a marked stamp to the level and no further, from a current view of
  the chain, and never while an earlier stamp operation is under way. Dilutions, purchases and
  chequebook moves stay a person's. It has no daily limit of its own: a node that kept reporting
  too little time left on a stamp would see it topped up at every tick, as long as the node holds
  the xBZZ.
- Every operation, every send and every contract call gets an audit entry with its transaction
  hash, and every addition and removal one with its user.

## Settling a send

The admin runs one send at a time, enforced on the server. A lost browser tab leaves no send stuck:
the next send and the Funding page refresh the open one, and the page resumes it.

- Items the chain's node refused at the relay, and items whose outcome is `unknown`, are watched.
- Nothing is sent again except an item the manager never received (`unknown_request`), which is
  relayed byte for byte under the same request id.
- An `unknown` item holds the next send back for 30 minutes from when the manager answered the
  relay. The manager also answers `unknown` when the answer of its broadcast was lost, and the
  transaction may then sit in the pool at its nonce. Only after those 30 minutes, when the chain no
  longer holds it, does the next send reuse its nonce, so a send cannot pay twice.
- Each item the admin answers says whether it still holds the next send back (`settled`) and
  whether it is still watched (`watched`).

## Settings

| Setting               | Where                        | What it is                                                                                                                                                                                         |
| --------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BRAND_WALLET_SECRET` | the admin's env file         | 64 hex characters. The secret the brand wallet's key is encrypted under, and the notification channels' secrets through a key derived from it. Unset, no wallet exists and no channel can be saved |
| `MANAGER_API_URL`     | the admin's env file         | the manager's address. Read as `MANAGER_FUNDING_URL` when unset. Empty, funding is not set up and the Funding page says so                                                                         |
| `MANAGER_API_TOKEN`   | the admin's env file         | the manager's `MANAGER_API_TOKEN`, the same value. Read as `MANAGER_FUNDING_TOKEN` when unset                                                                                                      |
| `MANAGER_API_TOKEN`   | the manager's `manager/.env` | 32 characters or more with no space. Read as `FUNDING_API_TOKEN` when unset. Unset, the API is off                                                                                                 |
| `FUNDING_RPC_URL`     | the manager's `manager/.env` | the chain endpoint the funding API reads and broadcasts through. Unset, it is `BEE_RPC_ENDPOINT`                                                                                                   |

The sample env files describe each setting in full, and the admin's deploy script refuses the
sample values of the secret and the token.
