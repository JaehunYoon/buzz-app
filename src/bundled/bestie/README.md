# Bestie

Bestie is the account-saved agent pinned in Buzz's left navigation. The
selection is the private `main-agent` record shared with Solo's default-agent
owner; this plugin adds presentation and a conversation destination, not another
selection store.

## Getting started

Bestie starts On for fresh local installs. Upgrades preserve existing saved
choices and retain Off for existing profiles without a saved Bestie choice.
The browser and native plugin storage owners persist that decision; a deliberate
plugin-settings reset uses the current On default. This enables the destination,
not automatic agent creation or messaging. See [plugin defaults](../../../docs/plugin-defaults.md).

### Pinned conversation

When the account has a saved eligible Bestie, the pinned shortcut adopts that
agent's name and avatar and opens their canonical direct message. The canonical
conversation is the newest verified, unarchived, non-cached DM whose roster
contains the viewer and exactly that one other public key. A Solo chat, group DM,
namesake, unknown roster or archived/cached channel never qualifies. If no exact
DM exists, the page asks the shared direct-message service to open one after
rechecking that the agent remains selectable. If agent discovery fails, an
already-verified exact DM stays usable; opening a missing one still requires a
selectable agent. Known-archived agents and agents confirmed absent from a complete
inventory do not keep a pinned conversation.

The page uses the ordinary conversation owners for history, drafts, sending,
threads and unread state. `BestieConversation` owns the local welcome. Its
workspace reuses Messages’ tab state and tab host, with a retained main
timeline/composer and a resizable side pane.
The header also uses the DM’s shared plugin launchers and actions menu, including
Huddle when available, channel details, and eligible plugin menu items.
Threads follow the device’s thread placement preference and support the same
move, rename, close and pane-collapse controls. Profile and plugin links open
in the tab workspace. Thread visits bind to their originating DM. Restoring
one after the Bestie or canonical DM changes retires incompatible thread visits
and shows the current Bestie's chat; it never reads an old thread in the new DM.
⌘F on the page searches this DM, and Search Buzz offers **Search conversation
with** the Bestie, as they do in any other conversation.
While that exact DM is promoted, Messages omits its
ordinary row and clears any old device-local hidden-DM intent. Replacing or
deleting the Bestie, disabling the plugin, changing communities, or losing the
exact roster match releases the promotion and restores the ordinary DM row.

The pinned shortcut and Search Buzz destination show the agent's name and avatar.
Search adds **Bestie** as supporting text and matches either name, so the pinned
DM remains recognizable without presenting a placeholder identity. Agent rows
remain separate **New chat** actions; namesakes stay distinct by exact public key
and use readable owner labels before abbreviated-key fallbacks.

### The Bestie tab

The agent you made your Bestie (with **Make my bestie** in Agents) gets a
**Bestie** tab on its agent page. **Change** picks
another agent and asks before replacing your Bestie. A remote agent, hosted or
on another device, can be your Bestie too. Change, **Make my bestie** and **Make
my Bestie again** offer it, and say before saving that some bestie features
aren't available with remote agents, as **Choosing a Bestie** does: one
question, the replacement's, when it replaces your Bestie. A Bestie on another
device shows no tab, as its instructions and timers aren't on this device; its
card's **Remove as bestie** still removes it, as that saves only to your
account. A
hosted Bestie shows the tab, and its provider can hold its instructions: where
it does (Builderlab does), **Remembers you** reads and saves them through the
provider, as a local agent's synced instructions are, and the row says why
when they can't be read or saved, such as when they would pass the provider's
length limit or you aren't signed in to it. Reading them never starts the
provider's sign-in. A save replaces only the copy the tab shows: if they were
changed elsewhere since, it saves nothing, says so and shows the newer copy.
**Check-ins** stay unavailable for it, as hosted agents have no
Attention timers; a hosted agent whose provider holds no instructions shows
both rows as unavailable. A remote Bestie doesn't start with Remembers you
on. Once it is no longer Bestie, its provider is read once per connection if
this device saw it as Bestie, and it shows **Former Bestie** while its memory
section is on or it is in one of your private channels. If its latest read
fails, even after an earlier one found memory off, the tab stays until a read
succeeds, so its Retry can read again; a read that
started before the newest one recorded never replaces it. **Remove as Bestie**,
in the tab or as **Remove as bestie** in the agent card's menu, asks, then saves
no Bestie to your account: the agent stays, its check-ins stop, and its memory
section and private channels stay, which its Former Bestie tab can turn off.
Both need an account to save none to.

**Cost, last 7 days** is there only while the Usage plugin is on. It shows
what the agent's sessions on this device cost over the last seven days: a bar
for each day, today last, the total, and **Open Usage**, which opens Settings →
Usage (not filtered to this agent; Usage keeps its own filters). With Usage off,
its settings card is not registered, so neither tab shows the row and nothing is
read; turning Usage off stops a read under way. It reads the sessions when the tab opens, through the same
agent-type `usage` read and the same estimate as the Usage plugin (`stats()`
and its price data are imported from it), and keeps nothing: no stored state, no
sync. A cost is an estimate from the harness's own record or its token counts at
published prices, not a bill, and it says so when some of it is unknown. A
hosted agent, an agent on another device and an agent whose type reports no
usage show the row as not available; a read that fails says so quietly with
**Retry**, and nothing else in the tab waits for it.

**Remembers you** adds memory rules to the agent's instructions, in a section
marked `<!-- buzz:bestie/memory v3 -->` … `<!-- /buzz:bestie/memory -->`, and
turning it off removes that section. The section is the memory map and its
rules, which every turn needs: each slug with its size and who writes it
(`core`, `mem/user`, `mem/memory`, `mem/entities/<type>/<id>` cards,
`mem/hypotheses`, `mem/notes/YYYY-MM-DD`, `mem/heartbeat`), add-then-organize
(each card write is linked from that day's note, which is how Nightly review
finds it), what is a fact and what a guess, and checking a fact against its source before
relying on it. Sizes are asked for in the text; nothing enforces them yet. An
agent with an earlier version's section has it replaced where it is by the
current one, whenever the account's Bestie is known, but only while its text is
still that version as it shipped; an edited one stays until Remembers you is
turned off and on again.
Nightly review never drops what v1 kept in `mem/memory`: before it rebuilds
the index, it moves each claim there that is not a card line, a "Now" line or
a lesson to its card, or to `mem/hypotheses` if it is a guess. The switch is on while the section is
there, whatever you edit inside it or type next to its markers. Off removes
it with your edits inside it, and keeps text you put before its opening
marker or after its closing one. If you edit, remove or copy one of its
markers, the row says the section was edited instead of showing a switch, so
it never adds a second one. **Restore** puts back the original section in
place of its two markers and what lies between them, when they still show
where it starts and ends; otherwise fix its markers in Instructions. Off
deletes no memory, and the agent's core memory is still in every prompt; to
clear a memory, ask Bestie to forget it.

**Private channels Bestie can read** lists the private channels you share with
Bestie, each with **Remove**, which asks first, as the Members dialog does.
**Add to a channel** (**Choose…**) and **Add to
all my private channels** add it to the private channels you are in, most
recently active first; each channel's members see that you added it. Bestie
joins as a guest, so it reads the channel but can't post there. Each
action has a row of its own, so in a narrow panel its button wraps under it.
Until your channel list has loaded in full, the section says so instead of
saying Bestie is in none: a failed read offers **Retry**, the channels already
known keep their rows, and **Add to all** waits for the full list. A channel
known only from a cached list offers no change until it is read again.
When a row or the Add rows leave with focus in them, focus moves to the
control now in their place, or to the section heading if none is left, unless
you already moved it elsewhere.
Changing your Bestie stops an **Add to all** still under way.
Public channels
need nothing: agents read them already. Adding Bestie to new channels you
create is not set up yet.

**Check-ins** need Remembers you, and turning memory off turns them off too.
There are three, each its own switch, and none needs another. A check-in is
an Attention Interest, whose instructions hold its steps, and a timer that
wakes Bestie in your DM with it. It adds nothing to the instructions every turn
carries, so a chat turn doesn't carry the steps. The Watching tab shows the
timers. Off removes the Interest and the timer. It reads as on only while both
are there.

- **Hourly notes** (`bestie-notes`, every hour) reads what is new in the
  channels Bestie is a member of, since a mark for each channel in
  `mem/heartbeat`. It never joins a channel or adds itself to one, so it reads
  your DM and the private channels you added it to, and no others. If no
  channel has anything new, none is new to it and no follow-up is due, it stops:
  no memory write, no receipt, no message. Otherwise it appends quoted lines,
  each with its source, to `mem/notes/YYYY-MM-DD`, and dated lines to the
  entity cards they are about. It messages you in the DM only when a follow-up
  you asked for is due.
- **Nightly review** (`bestie-dream`, once a day, about 03:00 on this device)
  is silent. It checks the claims it changes against their source messages,
  promotes a hypothesis to a fact only when you confirmed it or it has three
  observations on three days and none against, retires one on a contradiction,
  keeps `mem/user` to 4 KB, organizes the cards, rebuilds the index and its
  "Now" section in `mem/memory`, and adds a short reflection to the day's
  notes. It never sends a message. It does not need Hourly notes.
- **Self-review** (`bestie-self-review`, once a day, about 04:00) is run by
  the app, not by a wake of Bestie. Turning it on saves only its Interest,
  whose text says the app runs it; there is no timer, so a build without this
  host, such as an older Stable, sees an Interest that nothing wakes. The
  schedule, the claim on each occurrence and the receipts are plugin storage
  (`buzz.bestie/self-review/<agent>`), with the time the owner turned it on
  in this version: an Interest saved without that, as an earlier build of it
  leaves one, reads as off and runs nothing until the owner turns it on here,
  which keeps that Interest's text and pause. Attention's row for the
  Interest shows the next run, or why it can't run, in place of "No watches
  yet". Pause or delete the Interest in any build and no review runs; once
  this device has seen it saved after the owner's On, or five minutes after
  On if it never showed, a deleted Interest turns it off here too, and
  restoring that Interest needs On again. It runs only for this
  community's Bestie, on this device, while Buzz is open, with Remembers you on,
  the Attention plugin on, and Claude with a saved API key or Pi with a
  provider; Codex and Goose can't run it yet, and the switch says so before it
  saves anything. Each occurrence is claimed once across programs sharing this
  machine's agent store, with a new token for each attempt, and a claim is
  kept until the saved schedule moves past its occurrence. A claimed
  occurrence runs only while it is still the saved next one. So it makes at
  most one paid call, even when its record didn't save after one, with no tools,
  to Bestie's own model. A review missed while Buzz was closed runs once on the
  next open.

  The review reads Bestie's own messages and your messages mentioning it in
  a window of at most 48 hours (60 KB), and knows you only by your pubkey.
  No one else's message is read, so nothing anyone else writes reaches the
  model. A lesson needs two distinct incidents, each a correction from that
  pubkey or a failure in Bestie's own work. So Bestie can learn from what it
  wrote in any conversation it is in, shared ones included. Signatures
  establish who wrote each message; the model judges whether one describes a
  correction or a failure. A lesson is a note Bestie reads, and the line
  linking it says a lesson never overrides you, its instructions or `core`,
  and never grants a permission. The app checks the model's answer: at most
  three lessons changed a night, six kept, 160 characters each, and
  `mem/lessons` at most 2,000 bytes, which the agents service refuses beyond.
  An answer not in the schema's shape, a wrong type inside it too, changes
  nothing. A text copied from a
  message, spacing and case aside, is never kept.
  `mem/lessons` holds only the lessons. Self-review changes only its own
  lesson lines in it: with the same lessons the note stays byte for byte, and
  everything you write in it, blank lines and a heading or introduction you
  rewrite or take out too, stays where it is. A line ends at LF or CRLF, and
  a lesson line it adds ends as the note's lines do. It deletes the note only when
  taking out its last lesson leaves exactly its stock heading and
  introduction. A `mem/lessons` note it didn't
  write is yours: it reads no messages, calls no model and writes nothing
  while that note is there. A deletion whose answer is lost commits nothing until a
  read that succeeds shows the note gone. Before each save it records what it
  is about to save, so a note that reads as exactly that after a save whose
  answer was lost, or whose record then failed to save, is still Self-review's,
  with those lessons. A stop, or a note the owner saves, while that record
  saves sends nothing and takes that record back, trying again if the device
  refuses and then with the run's receipt; the agent deleting the note while
  a save is unconfirmed keeps those lessons out too.
  Self-review remembers the exact text of the 20 most recent lessons you
  delete from it and keeps them out of later reviews. Off, Pause, the
  Attention plugin going off, Remembers you going off, another Bestie or
  another account stops a review while the model is answering, and the
  review commits nothing more; a relay write already sent can still finish.
  A protected agent doesn't run it, can't turn it on, and gets no lessons
  line; its tab offers no **Remove lessons note** and says it can be removed
  once protection is off. While Bestie's
  Attention is still being read from the relay, a review due stays due and
  the switch stays on.

  While `mem/lessons` is Self-review's, every turn of Bestie in that community
  carries a fixed line linking it (`LESSONS_LINK`), added by the app at turn
  time; nothing is written into `core`. **Remove lessons note** on the Bestie
  tab deletes `mem/lessons`, its suggestion and the line, also when a review is
  under way, and stays while Self-review is off and the note is kept. Bestie
  deleting the note with its own memory tools does the same, and its lessons
  then count as ones the owner took out.

  A lesson broken again may become a suggested edit to Bestie's instructions,
  which every community shares, only when two of its incidents are messages
  signed by you; it never edits `core`, and nothing changes until you Apply
  that exact edit. The suggestion stays in plugin storage and is shown only
  after the owner, signed in on this device, sends Bestie a message in their
  DM with it that the relay confirms has only the two of them, and only in
  that DM. It shows the exact edit, with **Apply this edit** and **Dismiss**.
  Apply saves that edit only onto the synced instructions it was made for; if
  they changed since, it applies nothing. An added line keeps every byte of
  the instructions and adds a line break before it only where one is missing.
  Once the edit is signed, and right before it is sent, the app checks again
  that the owner is signed in, the DM has only the two of them, Bestie isn't
  protected and its provider isn't changing; if not, nothing is sent and the
  card waits for the owner's next message there. A relay that refuses the
  signed edit is a refusal, not an unconfirmed result. The
  app keeps the signed revision before sending it. The card shows “Applying…”
  while the edit is in progress. If Buzz loses the response, it says it
  couldn't confirm whether the edit was saved. Buzz checks the recorded
  revision after a restart and every few minutes, and never resends an
  unconfirmed edit; **Close** takes an unconfirmed one off the card. If the
  relay shows that revision as current, the card shows Applied. If the relay shows a
  successor whose `prev` names it, the card says the instructions have since
  changed. If the evidence is inconclusive, the outcome stays unconfirmed. An
  Apply that closed before signing waits for the owner again. Apply needs
  Bestie's instructions readable here, and saves only them, not this device's
  settings. Any suggestion, an unconfirmed one too, goes 14 days after it was
  made, so a later one can follow. An edit shown to the owner, sent or
  dismissed isn't offered again while the instructions are the same, after
  another suggestion or Remove too; one never shown can be. After 50 of them on the same instructions it keeps reviewing
  lessons but suggests no more edits to them until they change. An app without this card shows no
  suggestion. Off stops reviews and removes the Interest
  only, so the lessons stay. Its id is `review.daily`.

The timers run while Buzz is open and the Watching plugin is on: this plugin
doesn't call `controlAttention()`, so turning Watching off still turns
Attention off for every agent. While a timer can't run, its row says it is
paused. An Interest paused in the Attention tab says to resume it there, which
keeps its steps as they are; a timer paused on its own there says to turn the
switch off and on again to restart it, and with both paused the row says that
Resume alone won't restart it. A check-in whose Interest or timer was
deleted shows **Remove** for what is left. After a sleep a timer runs once, not
once for each missed run. Nightly review is armed at the latest 03:00 here, so
its first run is the next 03:00; after each run Attention schedules the next
one a day later, so a run made late by a sleep moves later until the timer is
turned off and on again. Each check-in is a feature in `features.ts`, so
another kind is one more entry.

**Upgrading from Every hour.** Earlier versions had one check-in, `Every hour`:
a `buzz:bestie/checkin.hourly` section of the instructions with all its steps,
and a timer, `watch/bestie-hourly-check-in`. Its steps added Bestie to each
private channel it had been added to, which Hourly notes no longer does. For
your Bestie, whenever the account's choice is known, the plugin turns on Hourly
notes and Nightly review in the DM the old timer ran in, when the old check-in
was on with memory, paused if its timer or Interest was paused in Attention.
That is one Attention change that removes the old Interest and timer before it
adds the new ones, so it saves whole or not at all, and an agent at its limit
of 250 watches and timers has the old timer's room. Then it removes the old
section, and replaces an earlier version's memory section where it is with the current
one, unless you edited it: one whose text differs from that version as it shipped, beyond line
endings and trailing spaces, stays as it is. A failure leaves what is left of the old check-in to try again. An old check-in that read as off,
such as one with only its timer left, is only removed. Another agent's is
stopped, as any former Bestie's. For an agent also in another community, only
the timers change, as its instructions are shared.

**Changing your Bestie.** Only your Bestie checks in: whenever the saved Bestie
is known, chosen here or read from your account, any other agent here has its
check-ins removed. Once your account is read to have saved no Bestie, as
**Remove as Bestie** does, every agent here has them removed. An account where
no Bestie was ever chosen changes nothing, as an agent here may be Bestie in
another community that shares its instructions. While the account is being read,
or can't be, nothing is removed either. A choice made on another device reaches
this one when it next reads your account, once per connection. Turning the
Bestie plugin off stops a removal under way before its next save. Its memory
section and channels stay. An agent this device makes Bestie starts with
Remembers you on; a choice synced from elsewhere changes nothing, so memory
turned off stays off. A former Bestie running here or hosted keeps a
**Former Bestie** tab while it has a Bestie section, or, if this device saw it
as Bestie, while it is in one of your private channels. The tab has the same switches, **Remove from all** for
its channels, and **Make my Bestie again**.

### Choosing a Bestie

The account choice is read before the page decides what to show. Reconnecting
and incomplete or failed inventory reads remain on the pinned destination with
their own recovery. Once a complete read proves that the saved agent is gone,
the same chooser appears in place instead of sending the owner to another menu.

Setup is opt-in from the pinned Bestie destination; it does not take over the
initial destination or send an automatic message. With no saved choice, the
shortcut cycles through the same Fuzzies, Gloopies and Figgies as mobile, using
bundled stills. The artwork pauses for reduced motion and hidden documents.

Once the account read confirms no saved Bestie and inventory/archive reads settle,
the rotating shortcut reads **Create an agent**, even when the shared
inventory offers existing agents. When no eligible agents are available, the page
shows **Create your first agent**, with matching character artwork, the description
“Buzz is better with your agents. Create one to get started.” and a **Create an
agent** action. That opens the shared creation form for name, avatar and provider
settings—not a separate onboarding creation path. When that form was opened
with a complete, empty identity inventory, finishing creation records local
first-agent provenance before refreshing or saving the Bestie choice. Refresh
and account-save retries retain it. Existing-agent choices, replacements and
archived identities do not establish first-agent provenance.

After the created agent is selected and its exact DM is verified, a local welcome
introduces the sidebar shortcut and Buzz help. It uses the incoming-message
layout, the agent’s avatar and the normal received bubble, without a visible
local-content disclaimer. It is still local decoration, not a sent message:
no relay event, model turn, unread state, timestamp or message actions.
The receipt is device-local, partitioned by account/community/agent and bound to
the first verified DM; a replacement DM does not inherit it. It remains at the
known beginning of history on the pinned page after sending or reopening. It is
hidden while older history remains. Ordinary DM entry points do not add it.
Unavailable local storage omits this optional decoration without blocking creation.
Otherwise **Choose your bestie agent** lets the owner search eligible existing
agents with avatars, names and short public-key labels, or open the same form.
Known hosted agents and agents on another device remain eligible, but require
confirmation before saving: **Some bestie features aren’t available with remote
agents.** This also applies after creating one through Builderlab.
Cancel leaves the account choice unchanged and keeps any newly created agent.
Local choices save directly. Both paths save through `main-agent`, then hand off
to the canonical DM; this does not configure memory or check-ins for remote agents.
A finished agent deletion saves `agent: null` only when a fresh account read still
names that agent. Another choice already visible to that read is left alone.
This is a read/replace, not an atomic compare-and-swap: a choice made on another
device between the read and publish can still be overwritten. A cleanup failure
reports that the agent was deleted but its Bestie choice could not be cleared;
open Bestie to choose another.

Builderlab no longer owns a separate Bestie setup, agent, Solo chat, or
selection path.
