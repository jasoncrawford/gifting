# Adding a photo for someone who has signed in

## Why

Some people have signed in but have no photo, often because they skipped the one-time prompt. The
event page is warmer with faces on it, and that's for the organizer and the rest of the group more
than for the person themself. Today others can set a photo only *before* someone signs in; after
that it's locked to them, so these people stay as drawn avatars.

## Goals

- Anyone taking part in an event can add a photo for any member who hasn't chosen one themself,
  signed in or not.
- The person finds out, and can keep, change or remove it.
- Once the person makes their own choice, it is theirs for good.

## Non-goals / anti-goals

- Not a "suggest and wait for approval" flow. The photo shows at once.
- Not per-event photos. One person still has one photo.
- Names stay as they are: locked once someone signs in.
- Pressing **Skip** on the first-visit prompt must not block others. Skip means "not now".
- Must not let anyone override a photo the person picked or a removal they made.

## Approaches considered

- **A. Anyone on the event (chosen).** This extends the existing pre-sign-in rule. The person gets
  an email, and their own choice locks the photo.
- **B. Event creator only.** Tighter, but it's narrower than the pre-sign-in rule, which would be
  inconsistent, and it makes the creator the only one who can add photos.
- Dropped: per-event photos (one person with different faces) and suggest-then-accept (relatives
  who never respond keep the drawn avatar).

## Design

**The rule.** Others can add, change or remove a person's photo until that person sets or removes
their own photo. "Signed in" no longer matters for photos.

**Data.** Add `people.photo_chosen_at timestamptz`, set whenever the person changes `photoPath`
through `/api/account` (including setting it to null). Skipping the prompt (`photoPromptedAt` with no
photo) does not set it.

**Server.**
- `PATCH /events/:id/members/:personId`: the photo check becomes "refuse if `photo_chosen_at` is
  set" (message: "They've chosen their own photo."). The name check keeps using `hasSignedIn`.
- The member view gets `canSetPhoto: person.photoChosenAt === null`, alongside the existing
  `canCorrectName`.

**UI.** In `PeoplePanel`, the Add/Change/Remove photo items use `canSetPhoto`, and Edit name keeps
using `canCorrectName`. The photo dialog's note changes to "Until {name} picks their own photo,
anyone taking part can set this one."

**Telling the person.** When someone else sets a photo for a person who has signed in, email that
person once: "{Uploader} added a photo of you on Under Wraps," showing the photo, with one link to
their account settings (signed in through the existing emailed-link flow) to keep, change or
remove it. If they do nothing, the photo stays.

## Calls I made (check these)

- **The email goes out once per person**, the first time someone else sets their photo, using the
  outbox dedupe key `photo_added:<personId>`, so no new column is needed. Later changes by others
  send nothing, so the email can't turn into a stream of messages.
- **A Google profile photo counts as chosen.** Signing up with Google sets `photo_chosen_at`.
- **Backfill:** signed-in people who already have a photo are marked as having chosen it. That keeps
  today's behaviour for them, and the change reaches only the people with no photo, who are the
  ones this is for.
- **Your own row:** the member route refuses to set your own photo (you use settings), and the
  people panel shows no photo items on your own row.
- **It respects the global "all email off" setting.** It's a notice, not a security message.
- **People who haven't signed in get no email.** That matches today's behaviour.
- **A photo others set before sign-in can still be changed by others after sign-in**, until the
  person chooses. That follows from the single rule.

## Left to the builder

The email template wording and layout (following the existing templates), the migration number,
and the tests: server tests for the new rule and the lock, an e2e test for the panel menu.
