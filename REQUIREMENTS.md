# Requirements for a group gifting app

## Purpose
The goal of this app is to let a group of friends or family members coordinate on buying gifts for an event, such as Christmas or a birthday.

## Key mechanic
The key thing this app should enable is for a group of people to discuss what to buy for one recipient, without the recipient being part of the discussion or knowing what gift they will get. Without an app, this requires an email thread or messaging group with everyone but the gift recipient. At group giving times like Christmas, it requires N threads with N–1 people each.

## Core concepts
* Event: a gifting event, like Christmas, a birthday, or a baby shower. Events can be one-time or recurring (typically annual on a date, or on e.g. the second Sunday of May).
* Recipient: someone who will receive a gift. This may or may not be a user. Each event has one or more recipients.
* Participant: a user who will discuss gift ideas and might buy something for a recipient. The creator of an event is automatically a participant. The recipient(s) may or may not be participants as well. And there may be others who are invited to be participants.
* Idea: an idea for a gift for a recipient.

## Basic requirements
* Anyone can sign up for the app, create events, list recipients for those events, and invite participants to them by email.
* Any participant in an event can suggest ideas for any recipient, including themselves.
* An idea has a name/title, who it was suggested by, and a comment thread. Comments should support text with clickable links, attached images, and tagging other users with `@name`.
* Each idea can also have a decision, yes/no. (Default/starting state is no decision, “considering.”) If the decision is yes, a participant can be denoted as the person the gift will be from.
* **Key: a participant can only see gift ideas for themselves that they themselves added, and can only see their own comments on those ideas. They also cannot see the decision on any ideas for themselves.**

## Examples
Birthday:
* My teenage nephew’s birthday is coming up. Instead of asking my brother and sister-in-law what to get him, I create an event for his birthday and invite him, them, my wife, and my parents. We’re all participants, but the nephew is the only recipient.
* He can add his own ideas for what he’d like, and comment on them to add detail or links. The rest of us can also add our own ideas, which he can’t see. He also can’t see our comments on his ideas or what we’ve decided.

Christmas:
* Christmas is coming up. I create an event for it and invite my wife, my brother and sister-in-law, my parents, and my wife’s parents. All of them are participants and also recipients. I also add my 4-year-old daughter, who is a recipient but not a participant, since she won’t log in with her own account or join in the discussions.
* For each family member, then, there is a list of ideas. Each of us can suggest things we’d like that others could get for us, and anyone can suggest an idea for anyone else. Each of us can see what everyone else is getting for everyone else, to coordinate. But no one can see what others are suggesting for them, or their comments/discussion on those ideas.

Mother’s Day:
* I create an event for this and list my mother, my wife, my mother-in-law, and my sister-in-law as recipients. I invite them as participants too. I also include my father, brother, and father-in-law as participants.
* We all discuss gift ideas for all the moms. Each mom can see and discuss all the gift ideas for all the other moms, but not for themselves. Everyone else can see and discuss all the ideas for everyone.

## User engagement
In general, we should assume that each event has at least one reasonably dedicated user who will put a bit of effort into setting up the event, specifying recipients, inviting participants, and recording decisions.

Many of the participants, however, might not be as dedicated or engaged. They might be elderly family members who aren’t good with computers. They might be busy. They might just not be the organized type. These users might just add some ideas and/or comments.

The app should be designed to work for both types of users, and for the process to work even if each event only has one of the more dedicated type of users.

## Email
To make the app as easy as possible to use, then, a lot should be done through email notifications:

* When an event is created, all participants should be notified by email. All participants should also get a reminder when an event is say a month out (configurable?)
* When an idea is added, or a comment on an idea, all participants *other than the recipient* should be notified by email, with the full content of the idea/comment. The subject line should always be the same per idea, so that each idea threads together.
* Any participant should be able to reply to any idea/comment notification, and their reply should become another comment on the idea.

In this way, some family members could participate in the discussion without ever logging in or signing up, and only a few dedicated users would need to set up events/recipients, invite participants, and track decisions.

Problem: this might be too many emails. So let’s say:

* You don’t get notifications until you’re subscribed to them, and you’re not automatically subscribed to everything. You’re only automatically subscribed to ideas you added or commented on, or if someone tags you in a comment.
* There should also be a daily digest of activity: new ideas added, new comments on pre-existing ideas, and any decisions made or changed.

And there’s a way to subscribe/unsubscribe from:
* comment notifications on each idea
* the daily digest, on each event
* all email notifications, globally (if you opt out of all notifications, the sub/unsub controls on other things are disabled / greyed out)

## User signup/accounts
There is a tension between (a) collecting names and profile pics from all users to make the design friendlier and more attractive, and (b) requiring the minimum to make signup and engagement as easy as possible for everyone.

Maybe:
* A user who signs up directly should be required to add name and photo, or to use a login like Facebook that gives those things automatically
* When a user creates an event, they specify name and email for each participant
* Invited participants are not prompted for any signup info at first. They just click the link in the invite email, and they are automatically logged in, and they already have an account with a name and email. (If they want to log in later we can do the email-a-magic-login-link thing.)
* After a participant adds their first idea or comment, they are prompted to add a photo, or to connect an account that will have a photo. But they can skip this, and they aren’t prompted again.
* Maybe they are prompted for a photo any time they create an event (since event creation indicates a higher level of engagement/commitment).

## Design
The design should be friendly, attractive, approachable. It should incorporate color and illustrations / other visual elements. It should be fun: it’s a gifting app, after all. But it should stay elegant/classy, in a stylized modern way.

A few key screens that should exist:
* A home page listing all upcoming events in date order, also some way to view past events and add a new one.
* An event detail listing all recipients and the ideas for them inline, with decisions and who the gift will be from. The ideas for each recipient should be reorderable, to reflect priority.
* An idea detail with the full comment thread.

The core concept of secrecy from the gift recipient might not be obvious, so the design should make this clear. E.g.:
* When viewing an event where you are a recipient, you should be listed first, and everyone else separately. The decisions on your gifts are hidden from you. Maybe there is a note explaining “You can suggest ideas for yourself, but you can’t see other people’s ideas or their comments on your ideas.”
* When viewing the comment thread on an idea, if the recipient is also a participant, their own comments should be in a separate section from the rest, at the top. The rest of the comment thread should have a note like “[Recipient] can’t see these comments.” If the idea was not suggested by the recipient themselves, then there should be a note on the idea detail like “[Recipient] can’t see this idea.”
* If you try to tag the recipient in a comment, it should not let you do it, or the `@name` should be greyed out, or something, with a tooltip bubble to explain that the recipient can’t see these comments.

## Nice touches to make setup easy
* When creating an event, the UI could suggest known/common events like Christmas, Mother’s Day, Father’s Day, Valentine’s Day, etc. It could also suggest “Birthday” or “Anniversary” as a type? And then an other/freeform option, or maybe “other annual events” and “one-time event”. For known holidays it could automatically pick the correct date and recurrence, and provide a default image. For birthdays/anniversaries, the user would have to input the date, but they could default to recurring annually. If you pick a user it could use their profile pic as an image for the event. Etc.
* The home page could also suggest events to add, like anything coming up in the next 3 months, or if nothing then whatever the next event is.
* When adding recipients/participants, there could be autocomplete against your contact book, that being the people/users you’ve already added to things in the past. (Or maybe there is some integration to your Google contacts, or your Facebook friends, etc., but that seems like too much for v1.)
* When adding ideas for a recipient, you should be able to just type ideas inline on the event detail, just like making a list, without having to fill out a whole form for each idea in an edit screen or popup. You can fill in detail later/optionally. (This is part of why an idea just has a name/title at first, and all description/images are simply in comments.)

## Mobile
Since people might use the app from their phones, especially if clicking on a notification email, it should have a good mobile web UI.

## Possible complexities to add later
Not clear that any of these are worth the cognitive load they add. Only build them later if they seem to be necessary:
* Variations: a gift idea could have a set of sub-ideas that are variations on the idea. E.g., someone suggests a particular board game, but other people have ideas for different games to consider. Or, someone adds a high-level idea like “nice sweater”, and then people can suggest specific items to buy at specific stores. This could just happen in comments, but it might be worth the extra complexity to have this be an official part of the data model.
* Voting: people could say whether an idea is good/bad, upvote/downvote it. If there are variations, maybe you want voting on each variation. If not, maybe you want votes on individual comments?
* Ideas being for more than one recipient. Sometimes you want to buy a joint gift, e.g., one thing for a couple. Sometimes you have an idea that you might want to give to more than one person, e.g., you want to buy a favorite new book for several of your friends for Christmas. Could get very complex, probably not worth it.
* Recipients that are not for every participant. E.g., at Christmas, maybe everyone in the family buys gifts for each other, but also I want to track gift ideas for my best friend, and the rest of my family isn’t interested in giving to them… but maybe also they have friends they want to track ideas for, etc. Probably not really needed; you can always create a separate “Friends Christmas” event where you list the friends outside the family you want to buy for.
* Optional extra visibility for a recipient. Maybe the recipient should actually be able to see other people’s ideas for them and/or comments on ideas, in some cases, if surprise is not that important.
* Search, suggestions, AI assistance, etc. Ways to help you come up with ideas and pick something.

