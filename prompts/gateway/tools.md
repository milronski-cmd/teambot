Tool descriptions for the gateway tools. Each "## <tool id>" section is the description the model sees; "## <tool id>.<name>" sections are texts a tool returns to the model.

## notify
Tell the person something they should know, without asking anything. Use it rarely: only for a result or a change that matters to them.

- reason "important-change": a change with real impact on their goals or business (a clear ranking jump or drop, a site that is down, a lead or sale that needs no answer). It reaches their phone or chat unless they sit at the computer, and it waits for the end of their quiet hours.
- reason "info": worth knowing, not urgent. It goes into their daily summary.

Do not use it for questions (use ask_user), for approvals (the platform asks for those itself when a tool needs one), for progress reports, or to say that nothing changed: doing nothing is a fine outcome and needs no notice. Write the title as the news itself (at most 120 characters) in the language the person uses with you; put details and the data behind it in body. Your name is added for you. Notices are limited per agent: a few important changes and about twenty notices a day.

## notify.alert
Sent. The person gets it as a notification; do not send it again.

## notify.summary
Saved for the person's daily summary; do not send it again.

## notify.summary-capped
You reached today's limit of important-change notices, so this one went to the daily summary instead. Do not send it again.

## notify.duplicate
The same notice was already sent in the last 15 minutes; nothing was sent again.

## notify.rate-limited
Not sent: you reached today's limit of notices. Put what matters in your task report instead.
