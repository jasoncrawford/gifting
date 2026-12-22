# Under Wraps: product spec

Under Wraps lets friends and family discuss gift ideas for each other in one place. Each person can see everything about everyone else's gifts, and almost nothing about their own. It replaces the N separate email threads a family needs at Christmas, and it works for people who only ever use their inbox.

- **Source requirements:** [REQUIREMENTS.md](../../../REQUIREMENTS.md). Where this spec differs, this spec wins, and the differences are listed in [Changes to the requirements](#changes-to-the-requirements).
- **Mockups:** [Group gifting mockups](https://claude.ai/artifact/3EfwQq2f55GFhFE7BoqXsT). The "More color" row is the chosen visual direction.
- **Name:** "Under Wraps" is a working name. The domain is not chosen, so the app must read it from configuration.

## Goals

1. **The secret holds.** No screen, email, count, error or timing difference tells a recipient what's hidden from them.
2. **Email is enough.** Someone can follow along and comment without ever setting a password or visiting the home page.
3. **One organizer is enough.** An event works if a single person sets it up and records decisions.
4. **It's pleasant.** Friendly, colorful and fun, while staying elegant. It works well on a phone, where most email links will open.

We're building for the author's own circle first. Signup is open, but v1 has no monetization or growth features.

### Not in v1

- Idea variations, voting, joint gifts for several recipients, or recipients limited to some participants
- Optional visibility that lets a recipient see more
- Search, suggestions or AI assistance
- A "purchased" status
- Creating ideas by email
- Google Contacts or Facebook integration, and Facebook login
- Carrying ideas from one year of a recurring event to the next
- Holidays that don't fit an annual date or nth-weekday rule, such as Easter or Hanukkah (a one-time event covers these)
- Time-zone-specific send times, and calendars for countries other than the US

## Core concepts

| Concept | Definition |
|---|---|
| **Person** | Someone known to the app. Has a name and usually an email. One email address means one person. |
| **Event** | A gifting occasion, one-time or recurring, with a list of people. |
| **Occurrence** | One dated instance of an event, such as Christmas 2026. A one-time event has exactly one. |
| **Member** | A person on an event's list, with two independent toggles: **gets gifts** (recipient) and **participates** (participant). At least one must be on. |
| **Idea** | A gift idea for one recipient in one occurrence. It has a title, a suggester, a decision and a comment thread. |
| **Own idea** | An idea the recipient suggested for themselves. |
| **Notes** | The recipient's comments on their own idea. Everyone can read them. |
| **Decision** | The group's call: considering (the default), yes or no. A "yes" can name one or more givers. A recipient can have several "yes" ideas. |
| **Change of mind** | A recipient's signal that they no longer want one of their own ideas. It's separate from the group's decision. |

The people list is deliberately a single list. Keeping one record for each person stops someone being entered once as a recipient and again as a participant, which would bypass the secrecy rule.

## The secrecy rule

This is the product's central promise. Everything else gives way to it.

For a person **V** looking at an idea for recipient **R**:

| | V is not R | V is R, and it's R's own idea | V is R, and someone else suggested it |
|---|---|---|---|
| The idea exists | Visible | Visible | **Hidden** |
| Title | Visible | Visible | **Hidden** |
| R's notes | Visible | Visible | n/a |
| Other people's comments | Visible | **Hidden** | **Hidden** |
| Decision and givers | Visible | **Hidden** | **Hidden** |
| Group order | Visible | **Hidden** | **Hidden** |

Whether something is hidden depends only on the idea's recipient and the viewer. It doesn't depend on V's current toggles.

These consequences apply everywhere:

- **No side channels.** Recipients see no counts, badges, unread marks, "last updated" times or activity hints derived from hidden content. Hidden content never decides whether an email is sent to them.
- **No existence check.** A hidden idea's URL returns the same "not found" page as an ID that doesn't exist.
- **Decisions don't show.** A recipient's view of their own list is the same whatever anyone decides. Others can mark an own idea "no" without the recipient knowing. A recipient's change of mind doesn't alter the decision, and they can't tell what the decision is.
- **It's permanent.** Secrecy never lifts on past events, because an unchosen idea could still be a gift next year.
- **It's retroactive.** If a person is added as a participant after ideas exist for them, those ideas are hidden from them from the start. If "gets gifts" is turned off, ideas already suggested for them stay hidden from them, and they drop out of everyone's event view. Turning it back on restores them.
- **Email can't escape it.** Every notification goes to one person only, with one address in `To`, so "reply all" can't reach the recipient through us. Visibility is rechecked at send time, not just at subscribe time.
- **Live updates can't escape it.** A person is only signaled about changes they're allowed to see, so a recipient's page never reacts to hidden activity.
- **No two-way channel.** Nobody can ask the recipient a question in the app, because the answer would have to be visible to them. Asking outside the app is the expected route.

### Accepted risks

We can't prevent these, and v1 accepts them:

- Someone forwards an email to the recipient, or copies them on a reply from their own mail app. The forwarded email's sign-in link would also log the recipient in as the forwarder.
- Someone writes about a recipient's gift in a comment on a different person's idea.
- Two people share an email address, despite the warning.
- One human is added twice under different emails. The app warns when a new member has the same name as an existing one, but doesn't block it.

## Roles and permissions

There's no admin role. Any participant can do most things, which suits families and avoids depending on one person.

| Action | Who can do it |
|---|---|
| Edit event details, add people, change "gets gifts," turn "participates" on | Any participant |
| Turn their own "participates" off (leave the event) | That person |
| Remove a person, turn someone else's "participates" off, delete the event, stop recurrence | Event creator only |
| Suggest an idea | Any participant, for any recipient including themselves |
| Reorder the group's list for R | Any participant except R |
| Reorder R's own list | R only, and the order is private to R |
| Rename an own idea, change their mind about it, or delete it | R only |
| Rename another idea | Any participant except R |
| Delete another idea | Its suggester or the event creator |
| Comment on an own idea | R adds notes. Others comment in the separate thread. |
| Comment on another idea | Any participant except R |
| Edit or delete a comment | Its author |
| Record a decision or givers (including "no") | Any participant except R |

A recipient who isn't a participant, such as a four-year-old, has no access at all and gets no email. They can't be a giver or be tagged.

**Removing an idea.** There are two different intentions, and the UI keeps them apart:

| Intention | Action | Who | Result |
|---|---|---|---|
| "We decided against this" | Mark it **No** | Any participant except R | Stays visible, sinks to the bottom. Hidden from R as usual. |
| "I don't want this anymore" | **I changed my mind** | R, on their own idea | Stays visible to everyone, and sinks to the bottom. Others see "Priya changed their mind" and subscribers and givers are emailed, because the group needs to know. R sees it struck through, with "Put it back." The decision and thread are untouched. |
| "This is a mistake or junk" | **Delete** | R for own ideas. Otherwise the suggester or event creator. | Removed completely, for everyone, with its comments and photos. It can't be undone. |

Delete sits behind a menu, and its confirmation points to the other option:

- **Recipient:** "Delete this for everyone? Use this for mistakes. If you just don't want it anymore, choose 'I changed my mind' so the group knows."
- **Everyone else:** "Delete this idea and its comments for everyone? Use this for mistakes or junk. If you've decided against it, mark it No instead."

The recipient's confirmation can't mention comments or decisions on the idea, since those are hidden from them. A recipient could therefore delete an idea someone is already buying, so any givers get an email saying it was deleted. Emails already sent can't be recalled.

**Removing a person.** Their comments stay, under their name. If they were a recipient, their ideas are hidden with them. If the creator leaves or their account is deleted, the earliest-added remaining participant becomes creator. Add back restores the toggles the person had.

## Screens

The mockups show layout and tone. This section records the behavior they can't show.

### Home

- Upcoming events in date order, each as a wrapped present with its name, date and days to go.
- "Worth planning for" suggests known occasions in the next 3 months, or the next one if there are none. Occasions the person already has are excluded. "Add a birthday" is always offered.
- A link to past events, and an "Add an event" button.
- A new user with no events sees an invitation to create the first one rather than an empty page.

### Create event

1. Pick an occasion: Christmas, Valentine's Day, Mother's Day, Father's Day, Birthday, Anniversary, other annual event or one-time event.
2. Known holidays fill in the date, recurrence and a default image. Birthdays and anniversaries ask for a date and default to yearly. If a recipient is chosen for a birthday, their photo becomes the event image.
3. Add people in one list: name, email (optional if they only get gifts), and the two toggles. Autocomplete draws on people the user has already shared an event with.
4. Create. Invitations go out to every participant except the creator.

**Warnings at step 3:**

- Near the email field: "Use an address only this person reads. Anyone sharing it could see their gift discussions."
- If a new name matches an existing member: "There's already a Priya here. Is this the same person?"
- A person who only gets gifts is told that they won't receive anything.

### Event detail

- The header shows the name, date, days to go and "Invite someone."
- If the viewer is a recipient, **Your wish list** comes first, followed by the wrapped panel: "Everything else about your gifts is under wraps."
- **Everyone else** has one explanatory line at the top, then one card per recipient. Each card has a wrapping paper band with the person's avatar and name.
- Each idea row shows the title, the suggester (or a yellow "Priya's idea" tag), a comment count, a decision pill and "from Ruth" after a "yes."
- Tapping a pill cycles the decision. Givers are chosen on the idea page.
- An inline input at the end of each list adds an idea when you press Enter.
- Ideas can be reordered by dragging, with a keyboard alternative. New ideas go to the bottom.
- "No" ideas and ideas the recipient changed their mind about sink to the bottom of the list and stay visible, with their titles struck through. They return to their earlier place if that's reversed. Change-of-mind ideas carry a "Priya changed their mind" tag.
- A non-recipient viewer has no wish list, only the recipient cards.

### Idea detail

- Shows the title and who it's for and from.
- One soft pink explainer per page, never several:
  - Own idea: "Priya can see this idea and Priya's notes, but not the comments or the decision."
  - Another idea: "Priya can't see this idea or anything on this page."
- **Priya's notes** appears above **Comments** on own ideas.
- The decision panel sits alongside on desktop and below on a phone. Choosing "Yes" reveals "Who's giving it?" as multi-select chips. Moving away from "Yes" clears the givers.
- The composer supports text, photos and `@` tagging, with an "Email me new comments" toggle.
- Typing `@` lists participants who can see the thread. The recipient appears struck through with the explanation "Priya can't see these comments, so you can't tag Priya here."

**The recipient's view of their own idea** shows the title, their notes and an add-a-note box, with rename, "I changed my mind" and delete. The note box is the same composer, including photos and tagging. It shows no comments, no decision, no explainer and no subscription toggle, because the explainer would name comments and a decision, and the toggle would imply there was something to subscribe to.

"This idea was deleted" also shows to someone who has just lost access, such as a person who became the recipient mid-session. It's slightly untrue but reveals nothing they hadn't seen. The comment count on group views includes notes.

### Settings

- Name, photo, email, password (set or change) and Google connection
- Global email off switch. When it's on, the per-event and per-idea controls are visible but disabled, with a note saying why.
- Digest on/off for each event
- Delete account

### After the first contribution

The first time someone signs in, the welcome page asks for their name and an optional photo. A new sign-up starts with an empty name; an invitee sees the name their inviter typed, to check or change. Ask again for a photo when they create an event, with Skip. People without photos get a friendly illustrated avatar in a color derived from their ID, which works in every email and screen.

### Empty and error states

- **Empty recipient list:** "No ideas for Ruth yet. Add the first one." with the input focused.
- **Empty wish list:** "Add things you'd love. Only the group sees them, and you won't see what they do with them."
- **Not found:** one page for nonexistent, hidden or not-a-member. It offers sign-in if the viewer isn't signed in.
- **Expired link:** "This link has expired. We can email you a new one." A single button sends it to the link's owner, with no need to type an address, and the new link opens the same page.
- **Failed post:** the text stays in the composer, with a plain error and a retry button.

## Recurring events

- An annual event uses a rule: a fixed date (Feb 29 becomes Feb 28 in other years) or the nth weekday of a month.
- The people list belongs to the event, so it carries across years. Each occurrence has its own ideas.
- **Rollover** happens the day after the date. The next occurrence is created and the finished one moves to past events, where it's read-only.
- **Each occurrence starts empty.** Nothing carries forward in v1. Last year's ideas can still be read in past events, within the usual secrecy rule. We'll design carry-forward once real use shows what's needed, and it must not reveal to a recipient which of their own ideas were decided.

## Email

Email is a main interface, not a side feature. All mail comes from a subdomain, so its reputation and MX records stay separate from the main domain. Every message has HTML and plain text versions, and works with images turned off.

### What gets sent

| Email | Sent to | When |
|---|---|---|
| **Invitation** | A newly added participant | As soon as they're added |
| **Reminder** | All participants | 30 days before the date, unless the occurrence was created less than 30 days out |
| **Comment notification** | Idea subscribers, excluding the author and the recipient | Immediately, with the full comment and photos |
| **Change of mind** | Idea subscribers and givers | Immediately when a recipient changes their mind or reverses it, in the idea's email thread. At most 5 per person per idea per hour; past that the digest reports it. |
| **Deleted gift** | Givers on a "yes" idea, excluding the person who deleted it | Immediately when the idea is deleted |
| **Daily digest** | Participants with the digest on | Once a day at 14:00 UTC (9am Eastern, 10am in summer), only if there's something to report |
| **Sign-in link** | Whoever asks | On request |
| **Bounce-back note** | Sender of a reply we couldn't post | Immediately |

Invitations, sign-in links and bounce-back notes are transactional, so they ignore subscription settings. Everything else respects them.

Each invitation is written according to the person's toggles. A recipient's explains the wish list and the secret. Nothing in any email a recipient receives depends on hidden content.

### Subscriptions

- People aren't subscribed to ideas by default. They're subscribed automatically when they suggest an idea, comment on one or are tagged, and can opt out per idea.
- **New ideas don't trigger immediate email.** They appear in the digest, which keeps mail volume down.
- Decisions and idea renames appear in the digest only.
- A tagged person who opted out of an idea still gets mail for the comment that tags them, and stays opted out.
- A deleted-gift mail's unsubscribe link turns off all email, since the idea no longer exists.
- A recipient is never subscribed to any idea for themselves.
- The digest is on by default for each event.
- Every notification and digest includes `List-Unsubscribe` and one-click POST headers, plus a visible unsubscribe link. Unsubscribe links open a confirmation page, so a mail scanner fetching the link can't unsubscribe anyone.

### Comment notifications and threading

- **Subject:** fixed when the idea is created and never changed, so it threads even after a rename: `Gift idea for Priya: Hiking boots`.
- **From:** "Ruth via Under Wraps", from the notification address.
- **Reply-To:** a personal address, `reply+<token>@<mail-domain>`, tied to one person and one idea.
- **Threading:** `References` holds a stable per-idea ID, so mail apps group the thread alongside the matching subject. Confirm in Gmail, Outlook and Apple Mail during implementation.
- **Body:** a one-line secrecy notice ("Priya can't see this"), the full comment with photos, an "Open in Under Wraps" link and the subscription link. A recipient's note reads "Priya added a note" with "Priya can see this note, but not the comments or the decision."

### Reply by email

Resend's `email.received` webhook only includes metadata, so we fetch the body and attachments through its API.

1. Find the token in the `to` or `cc` addresses, preferring the one whose owner matches `From` when there are several. Drop the message silently if it's unknown.
2. Ignore duplicates using `message_id`, per person, because a sender chooses their own `message_id`.
3. Ignore auto-replies, based on the `Auto-Submitted` and `Precedence` headers and an empty `Return-Path`.
4. Confirm that `From` is one address, matches the person the token belongs to, and is vouched for by the receiving server. That means Resend's `authentication` result, never a header. A DMARC failure always refuses. Otherwise DMARC or DKIM must pass, or SPF must pass with a `Return-Path` aligned to `From`. A missing result is refused. The token alone must not post a comment, because a forwarded email could then let a recipient post as someone else and learn it's a live thread. If this fails, send the token's owner a bounce-back note saying we couldn't confirm the reply came from them, unless the token is revoked or its idea is deleted, or the owner's email is bouncing or turned off. Those stay silent.
5. If the token is revoked or its idea was deleted, send a bounce-back note saying so. This comes after step 4, so a stranger can't use a dead token to make us write to its owner. Someone no longer taking part gets the generic note instead of hearing an idea was deleted, and so does anyone with a revoked token who can't see the idea, such as a person merged into being its recipient.
6. Check again that the person is still a participant and can see the idea.
7. Strip quoted text and signatures, then remove anything that signs someone in (see below). If nothing is left and there's no photo, send a bounce-back note. Over the size limit counts as too long.
8. Save photo attachments (JPEG, PNG, WebP, GIF, up to 10 MB each), judged by their bytes, within about 10 seconds for the whole message. Skip inline images under about 10 KB as likely signature logos, and inline images that don't appear in the reply outside the quote. Mention any skipped non-image files, and photos past the time limit, in a bounce-back note.
9. Apply the limit of 30 emailed comments per person per hour. Over it, the reply is dropped, with one bounce-back note. Otherwise post the comment. This subscribes the sender and notifies the other subscribers as usual.

Comment text from any source, web or email, never holds a token. A link on our host that signs someone in or unsubscribes them, or a reply address, is replaced with "[link removed]", including inside SafeLinks or urldefense wrappers. The text is also checked against the real tokens, by hash for login tokens, by value for reply tokens and by signature for unsubscribe tokens, with line breaks ignored, so a link a mail app broke across lines is still caught. On the web a real token is replaced wherever it stands. In an emailed reply, everything from the first line of our own footer down is cut, and a reply that still holds a real token is refused whole, photos included, with the bounce-back note for an empty reply.

`@name` in an emailed reply stays as plain text and notifies no one, so a typed `@Priya` can't cause a leak or a false impression of tagging. Bounce-back notes always include a link to the app. A note for a sender who doesn't match the token is generic: no sign-in link, idea title or idea ID, only the app's address, so a forwarded email grants nothing.

### Daily digest

One email per event per person. It covers activity since that person's last digest for that event, filtered by what they can see:

- New ideas, grouped by recipient
- New comments on existing ideas, leaving out any the person already got by email or wrote themselves
- Decisions made or changed, with givers
- Renames
- Changes of mind, leaving out any the person already got by email

Each idea gets its own "Reply" link, which signs the person in and opens the composer, and there's an "Add an idea" link per recipient. Because a plain reply to a digest can't be matched to one idea, its `Reply-To` address answers with a bounce-back note explaining how to use those links.

If the person's own activity is the only thing to report, or nothing visible happened, no digest goes out.

### Delivery problems

Resend bounce and complaint webhooks mark an address as undeliverable. We stop sending to it, and other participants see "Emails to Ben are bouncing" on the event. Anyone on the event can correct the address of someone who has never signed in, and the correction sends one fresh invitation for that event, including when the address belongs to an existing account and they weren't already taking part. A signed-in person changes their own in settings. Complaints aren't shown to others; mail to that person simply stops.

A sign-in link, sensitive link or email-change link records the address it belongs to, and works only while its person still has that address. A correction or merge also ends the links and reply addresses the person holds. So someone who keeps a link, makes the address bounce and corrects it to someone else's gets nothing, however the requests are timed: a session is only ever issued for the address the link was mailed to.

A correction also turns mail back on, since an opt-out came from whoever held the old address, unless the same address is given back. Known limit: unsubscribe links aren't tied to an address, so an old holder's link can still turn the new address's mail off. It gives no access.

## Accounts and sign-in

| Path | How it works |
|---|---|
| **Invited** | The account exists from the moment the person is added, using the name and email the inviter entered. Clicking any email link signs them in. No signup form. The first time, they land on the welcome page with that name filled in, to check it and add a photo, then go on to where the link was taking them. |
| **Direct signup** | Email only, then a confirmation link ("Confirm your email", never sign-in wording) that opens a welcome page asking for a name (required), a photo (optional) and a password (optional) before anything else. The password is offered there, not on the signup form, so nobody can choose the password for someone else's address: the first sign-in from a sign-up mail, by its link or its code, returns a single-use sensitive token for it, carried in navigation state, never the URL. Invitees aren't offered one, since an invitation can be forwarded. An address that already has an account gets a sign-in link that says so; the form answers the same either way. Google supplies the name and photo itself. |
| **Returning** | Emailed sign-in link by default. Password if they've set one. Google if they've connected it. |

- **Email links.** All links in notifications carry a token that signs the person in and lasts 30 days. It's reusable, so a mail scanner opening the link doesn't burn it. Expired links offer a new one in one click. A browser that's already signed in as that person doesn't need the token (this holds for links mailed to their current address; a link to an old address offers a new one), and sessions stay signed in on a device for a long time. Reply addresses and unsubscribe links don't expire, so replying to an old email still works. If the browser is signed in as someone else, the link's person takes over, with a small notice.
- **Sign-in codes.** Every sign-in and sign-up email also carries a 6-digit code, which the "Check your email" screen takes instead of the link. A link in mail always opens in the browser, so this is how someone signs in to Under Wraps added to an iPhone's home screen (or on another device). A code works once, for 15 minutes, and only the newest one the person was sent. It is stored only as a hash and, like a link, only while they still have the address it went to. Tries are limited per address (5 an hour, 10 a day) and per IP, and a wrong code and an unknown address get the same answer.
- **Home screen.** A web app manifest lets Under Wraps be added to a phone's home screen, where it opens in its own window.
- **Sign-in link requests** always answer "If that address has an account, we've sent a link," so they can't be used to discover who has an account.
- **Sensitive changes.** Changing an email or password, or deleting an account, needs a single-use link valid for 15 minutes. Settings says whether a password is set and that the link is how to set one. A forwarded notification can't take over an account. A new email address must also be confirmed from that address, by the signed-in owner.
- **Names and photos.** Any participant can correct the name of a person who hasn't signed in yet, and add, change or remove their photo, from the People panel. This is how a child or anyone else who never signs in gets a photo, and it stays open for good for them. The photo is stored as the person's own, so once someone has signed in, only they can change their name or photo, in their account settings. If someone adds an email that already has an account, the existing name is shown.
- **Adding an email to a gifts-only person.** If that address already has an account, the two records merge, and the secrecy rule applies to the merged person. Where both were on one event, the toggles combine when both rows are active or both removed; otherwise a removed row contributes nothing to the active one.
- **Abuse limits.** New signups must confirm their email before inviting anyone. Invitations are limited to 50 per account per day, and any submitted address spends that limit, because adding one looks someone up. Sign-in link requests are limited per address and IP.

## Visual design

The chosen direction is the dialed-back "More color" set.

**Principle:** one big moment of color on the home page, and small touches elsewhere (paper bands, avatars, comment bubbles). The event page must stay easy to scan.

**Wrapping paper is the app's visual signature.** Five patterns (stars, confetti, flowers, arcs, clouds), each with a ribbon. They appear as presents on home, a banner on event pages, and a band on each recipient card.

| Token | Value | Use |
|---|---|---|
| Ink | `#17302B` | Text |
| Pine | `#0F5C4D` | Primary buttons, selected states |
| Deep pine | `#0B4A3E` | Home background |
| Ribbon | `#E8436E` | Ribbons and decoration only, not behind text |
| Ribbon text | `#B81F4D` | Dates, warnings |
| Butter | `#FFD35C` | Own-idea tag, accents |
| Pink, lilac, mint, sky | `#FF8FAE`, `#D8CBF8`, `#A9E8D2`, `#B9E0FA` | Avatars and comment bubbles |
| Calm ground | `#F3F7F5` | Event and idea page background |
| Soft pink | `#FFF1F5` | Secrecy explainers |

**Type:** Bricolage Grotesque for headings, Figtree for everything else.

**Secrecy messaging:** one message per section or page. Use plain sentences that name the person. Never use big red warnings.

**Accessibility and mobile:**

- Text contrast meets WCAG AA.
- Touch targets are at least 44px.
- Every action works by keyboard, including reordering.
- Decorative art is hidden from screen readers.
- All pages work at 360px wide, without horizontal scrolling.

## Technical design

### Architecture

- **Frontend:** Vite and React as a static build on Vercel.
- **API:** One Vercel serverless function in TypeScript. `api/index.ts` exports the Hono app, and `vercel.json` rewrites `/api/(.*)` to it.
- **Data, auth, files:** Supabase (Postgres, Auth, private Storage for comment photos, and a public `avatars` bucket with random object names, since avatars aren't secret and must work in email).
- **Email:** Resend for sending and receiving, with inbound via webhook.
- **Live updates:** Supabase Realtime Broadcast on private channels.
- **Scheduling:** Vercel cron calling protected job endpoints. Each job answers GET, which is what cron sends, and POST, both needing `Authorization: Bearer CRON_SECRET`.

**The browser never reads tables directly.** All data goes through our API, which alone holds the service key. Row Level Security denies all access to the browser's key as a second line of defense. This is what makes the secrecy rule enforceable in one place.

### The visibility module

As built, the rules are one pure module, `server/policy/visibility.ts`, and the model classes apply them to their queries, so there is one point of decision without one module doing both. The names below describe the shape of it. Every screen, email and job goes through those rules.

```
visibleIdeas(viewer, occurrence)    -> ideas filtered and shaped for this viewer
visibleIdea(viewer, ideaId)         -> one idea, or null
visibleComments(viewer, ideaId)     -> comments, or an empty list
digestFor(viewer, event, since)     -> activity, built from the functions above
canComment / canDecide / canReorder / canTag (viewer, idea)
```

Own ideas come back to their recipient in a separate type that has no decision, givers, group position or comment count, so a mistake in a route can't serialize them.

### Data model

Primary keys are random UUIDs. Mutable records have timestamps and use soft deletion where shown.

| Table | Key columns |
|---|---|
| `people` | `auth_user_id?`, `name`, `email?` (unique, case-insensitive), `photo_path?`, `email_status`, `all_email_off`, `photo_prompted_at?`, `event_photo_prompted_at?`, `password_hash?`, `deleted_at?` |
| `events` | `creator_id`, `title`, `kind`, `image?`, `recurrence` (none, fixed date, nth weekday), `client_token?` (unique per creator, so a retried create can't double), `deleted_at?` |
| `event_members` | `event_id`, `person_id`, `gets_gifts`, `participates`, `digest_on`, `last_digest_at?`, `removed_at?` |
| `occurrences` | `event_id`, `date` (calendar date, no time zone), `reminded_at?` |
| `ideas` | `occurrence_id`, `recipient_id`, `suggested_by`, `title`, `email_subject`, `group_position`, `recipient_position?`, `decision`, `decided_by?`, `decided_at?`, `decision_page?`, `decision_seq?`, `client_token?` (unique per suggester, so a retried add can't double), `withdrawn_at?` |
| `idea_givers` | `idea_id`, `person_id` |
| `comments` | `idea_id`, `author_id`, `body`, `source` (web, email), `email_message_id?` (unique per author), `client_token?` (unique per author, so a retried post can't double), `edited_at?`, `deleted_at?` |
| `comment_images` | `comment_id`, `storage_path`, `content_type` |
| `comment_tags` | `comment_id`, `person_id` |
| `idea_subscriptions` | `idea_id`, `person_id`, `state` (on, off) |
| `login_tokens` | `person_id`, `token_hash`, `purpose` (email link, sensitive, email change), `next`, `new_email?`, `sent_to`, `requested_from?` (email change only), `expires_at`, `used_at?` |
| `reply_tokens` | `person_id`, `kind` (idea, digest), `idea_id?` (cleared if the idea is deleted), `event_id?`, `token`, `revoked_at?` |
| `email_outbox` | `person_id`, `kind`, `dedupe_key` (unique), `payload`, `sent_at?`, `dropped_at?`, `claimed_at?`, `next_attempt_at?`, `attempts` |
| `activity_log` | `event_id`, `idea_id?`, `actor_id`, `kind`, `details`, `created_at` |
| `rate_limits` | `key`, `window_start`, `count` |

Notes:

- `comments` on an own idea are notes when `author_id` is the recipient, so no separate table is needed.
- `group_position` and `recipient_position` use fractional ordering, so concurrent reorders don't conflict.
- Comment text is stored as plain text and rendered escaped. URLs are linked at render time with `rel="noopener nofollow"`.

### Email links through Supabase Auth

Supabase's own email links don't suit long-lived use: expiry above 24 hours is strongly discouraged and can only be set through its Management API, and the setting applies to all its email links. We therefore issue our own tokens:

1. The email link opens a page in the app, which posts the token to our API. A mail scanner fetching the link therefore does nothing, and no token passes through a server redirect.
2. The API looks up the token's hash in `login_tokens`, calls `auth.admin.generateLink` to get a one-time hash, then `verifyOtp` to create a session.
3. The page stores that session and carries on to where the link leads.

Passwords belong to our server, not Supabase Auth: scrypt hashes in `people.password_hash`, checked by our own route. A Supabase session can always set its own Supabase password, so a forwarded link would otherwise become a permanent takeover. Sessions whose `amr` method is `password` are refused. Email signups are disabled at Supabase, and direct signup goes only through our route. Google uses Supabase Auth directly, with accounts linked by verified email. We send all auth email through Resend ourselves.

### Live updates

Pages update without a refresh when someone else adds an idea, comments, decides or reorders. Supabase Realtime offers two ways to do this, and we use Broadcast rather than Postgres Changes. Postgres Changes would require the browser to subscribe to table rows, which means writing the secrecy rule again as database policies. Broadcast keeps it in the visibility module.

1. **Each signed-in person has one private channel,** `user:<auth user id>`. A policy on `realtime.messages` lets them receive only on their own channel, and no client can send. Public Realtime access is turned off.
2. **After a change commits,** the server works out who can see it, using the visibility module, and sends each of them a signal over the Broadcast REST API.
3. **Signals carry no content,** only which event or idea changed.
4. **The browser refetches** that data through the normal API, so what it shows has passed the visibility check.

Changes arriving by email reply or scheduled job use the same path.

Signals are best effort, because a disconnected browser misses them. The app therefore also refetches when a tab regains focus or the connection returns.

**On screen:**

- New comments and ideas appear in place, without moving what the person is reading.
- Text in a composer or inline input is never disturbed.
- An update that arrives during a drag waits until the drag ends.
- If the open idea is deleted, the page says "This idea was deleted" and links back to the event, keeping any draft text on screen so it can be copied.
- Simultaneous changes to the same decision or title resolve as last write wins.
- A decision still waiting to be sent when the page is left or hidden is sent anyway, with a request that outlives the page (iOS Safari never asks before leaving). Each page numbers its decisions (`decision_page`, `decision_seq`), and the server ignores one from the page that last decided if its number is no higher, so an older request arriving late can't undo a later choice.
- What a person has typed or chosen in any form (photos included) is kept on the device, in IndexedDB, until its save is answered, and comes back with "Restored what you were writing." when the page loads again: after a reload or close that nothing warned about, a save cut off on its way, or a session that ran out and the same person signed in again. Drafts belong to one person and last 7 days; signing out on purpose drops your own, and someone else signing in drops everyone else's. Passwords are never kept, only that one was typed, and the empty box says it wasn't kept. A save can be made and only its answer lost, so a draft of a new comment, event or idea that comes back and is sent again gives back what the first send made: never a second copy, and never a second invitation.

### Sending and jobs

- Requests write to `email_outbox` in the same transaction as the change that caused the email, then try to send right away, after the response, so its timing shows nothing. A job runs every 5 minutes and sends what's due.
- A failed send waits longer each time, so six attempts span more than 24 hours: an outage or a run of 429s delays mail rather than losing it. Inviting someone again replaces an invitation that ran out of attempts. A 409 `invalid_idempotent_request` from Resend is treated as already sent.
- Mail to an idea's audience (comments, changes of mind, deleted gifts) is queued in one statement. Jobs, which nobody waits on, queue row by row. A recipient's actions on their own ideas take at least 200ms, and sign-in request paths at least 400ms, so response times don't show who gets mail or who has an account. Vercel and Supabase must be in the same region for these floors to hold.
- `dedupe_key` (such as `digest:<person>:<event>:<date>`) means a retried job can't send twice.
- Vercel cron calls the job endpoints: send outbox (5 minutes), and digests, reminders and rollover (hourly from 14:00 to 18:00 UTC, the later runs only catching up). They authenticate with a shared secret.
- A digest's window ends at 14:00 UTC, so it arrives at 9am Eastern in winter and 10am in summer. "Today" everywhere means the date in New York.
- Jobs work in small batches so they fit serverless time limits.

### Files

Photos live in a private Storage bucket. The app gets short-lived signed URLs after a visibility check. Emails use long-lived, unguessable image links, which is an accepted risk for forwarded mail.

### Production plans

| Service | Plan |
|---|---|
| **Supabase** | Production uses a paid plan, because free projects pause after a week of low activity and a paused database would lose replies arriving at quiet times of year. |
| **Resend** | Production uses the $20/month plan. Free allows only 100 emails a day, including inbound, which a family Christmas could reach. |
| **Vercel** | Production uses Pro, which also allows the 5-minute cron schedule. Hobby only allows daily runs at loose times. |

Development can use free plans, with local Supabase through its CLI.

### Testing

- **Secrecy matrix (most important):** test every cell of the secrecy table against every read function, using the three worked examples from the requirements as fixtures. Include toggles changed later, merged people, removed people and past occurrences.
- **Email leak tests:** generate every email type for a recipient and assert that hidden titles, comment text, decisions and counts don't appear anywhere, including headers and links.
- **Live update tests:** for each kind of change, assert that the signal reaches exactly the people who can see it, and never a recipient for hidden activity. A client can't join another person's channel or send on any channel.
- **Deletion tests:** deleting an idea removes its comments, photos, activity and pending emails, and a later reply gets a note.
- **Route tests:** each API route rejects non-members and returns identical "not found" responses for hidden and nonexistent items.
- **Reply handling:** fixtures of real replies from Gmail, Outlook and Apple Mail, plus wrong senders, auto-replies, duplicates and signature images.
- **Scheduling:** rollover, leap years, nth-weekday dates, reminders and digest windows, using a fixed clock.
- **End to end:** one browser run of invite to comment to decision, viewed as a participant and as the recipient, at desktop and phone sizes.
- **Before launch:** send to real Gmail, Outlook and Apple Mail accounts to confirm threading and delivery, including from the chosen domain.

## Suggested build order

1. Project setup, data model, visibility module and secrecy tests
2. Accounts and email-link sign-in
3. Events, people, ideas, decisions and reordering, across the three key screens
4. Comments, tagging and photos
5. Live updates
6. Outbound email: invitations, comment notifications and subscriptions
7. Inbound email replies
8. Digests, reminders, recurrence and rollover
9. Setup niceties: occasion picker, suggestions, autocomplete and photo prompts
10. Visual polish, accessibility review, and delivery testing on the real domain

Steps 1 to 8 make up the first version worth trying with family, because the digest is how most people hear about new ideas.

## Changes to the requirements

These were agreed during design, except where marked as new:

| Requirement | This spec |
|---|---|
| Line 19: one giver | One or more givers |
| Line 46: all participants emailed about every idea and comment | Line 53's narrower subscriptions win. New ideas reach most people through the digest. |
| Line 45: reminder window "configurable?" | Fixed at 30 days for v1 (new) |
| Line 65: name and photo required, Facebook login | Name required, photo requested with an illustrated fallback, Google rather than Facebook, plus optional passwords |
| Not addressed: recurrence details | Each year is a separate occurrence with the same people. Nothing carries forward in v1. |
| Not addressed: removing ideas | "No" or a change of mind keeps the idea and sinks it. Delete removes it for everyone. |
| Not addressed: reply from a different address | Not posted, and the sender gets a note (new) |

## Open items

- **Domain:** to be chosen by the author. Test delivery from it early, especially if it's an unusual ending like `.gifts`. Name and trademark availability haven't been checked.
- **Sources for platform limits:** [Supabase passwordless email](https://supabase.com/docs/guides/auth/auth-email-passwordless), [Supabase `generateLink`](https://supabase.com/docs/reference/javascript/auth-admin-generatelink), [Supabase project pausing](https://supabase.com/docs/guides/platform/free-project-pausing), [Resend received-email webhook](https://resend.com/docs/webhooks/emails/received), [Resend threaded replies](https://resend.com/docs/dashboard/receiving/reply-to-emails), [Resend pricing](https://resend.com/pricing), [Vercel cron pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing), [Supabase Realtime authorization](https://supabase.com/docs/guides/realtime/authorization), [Supabase Broadcast](https://supabase.com/docs/guides/realtime/broadcast). Recheck these before relying on them, since they change.
