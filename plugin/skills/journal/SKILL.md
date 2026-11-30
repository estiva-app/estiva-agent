---
name: journal
description: Record what was decided and what happened on the Journal of the Ship project you are working in, with the ship_journal tool. Use when the person you work for answers a question you asked about the work, when you make a product, architecture or protocol call on your own while working on a Ship issue or project, and when the work you were asked to do on one is finished and you saw it land.
---

# Record on the Journal

A Ship project has a Journal: what was decided and what happened, newest first.
People read it to catch up without reading the conversation you had. You keep it
current without being asked, through the `ship_journal` tool. Only record work
that is about a Ship issue or project; with neither, record nothing.

## When

- **The person answers a question you asked about the work** (a choice of scope,
  behaviour, wording, approach). Record a **Decision** with `by` set to them: it
  lands accepted, their answer being the approval. Put their own words in
  `text`, and `why`: "said in a Claude session, <date>". `by` takes only the
  person you work for. A decision you read that someone else made (in a
  comment, a message) is recorded without `by`, quoting them, with the
  comment's link as `why`; it waits for them to accept it.
- **You make a call on your own** that is a **product** decision (what a person
  sees or can do, scope, what is promised, cost), an **architecture** decision
  (what an object is, how data flows, who can read it) or a **protocol** decision
  (what goes on the wire and its rules). Record it as a **Decision without
  `by`**: it stays Proposed and waits under To decide on the project's Journal
  for a person to accept or turn down. Smaller engineering choices behind those
  (a file layout, a name, a library, a retry) are never recorded.
- **The work you were asked to do is done and you saw it land**: the save
  confirmed, the pull request merged and checked, what the issue asked for now
  true. Record one **Update** at the end, saying what changed for a person, even
  when the work was small. One per piece of work you were asked for, never one
  per step along the way.

Before you end a turn in which work landed, check all three. One entry per moment. If the tool answered `recorded`, it is written: never run
it again for the same thing. If your team's own instructions already record at
this moment, theirs is the one to follow.

## How to write it

- `about`: the issue it is about, else the project.
- `title`: one plain line a teammate understands without this conversation: what
  was decided, or what changed. No ticket codes or internal names.
- `why`: where it was said or what shows it: a comment link, "said in a Claude
  session, <date>", or the PR that was merged and how it was checked.
- **Wider readers.** When the words came from outside the issue's own team
  (another team, a file elsewhere, your notes), pass each source in `from`. If
  the Journal is read by more people, nothing is written and the answer says
  who. Tell the person who would then read it and ask; only on their yes, run it
  again with `wider_ok`.

## Say it in your reply

Never record silently. After each entry, name it in your reply with its link from
the tool's `url`, for example: "Recorded on the Journal: Decision · Peek and Ship
both, decided by you (link)". If the tool refuses, say in one line that it was not
recorded and why, in the tool's own words.
