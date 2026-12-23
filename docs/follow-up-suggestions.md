# Follow-up suggestions

When Devo finishes a request, the empty composer can offer one editable next
step. For example, if a fix has no test run, the suggestion is “Run the
relevant tests and report any failures”.

| Action | Terminal | Desktop |
| --- | --- | --- |
| Insert a suggestion | Press Right Arrow while the hint is visible | Select the suggestion |
| Dismiss it | Press Escape or start typing | Select the close button or start typing |
| Send it | Edit the text as needed, then press Enter | Edit the text as needed, then submit as usual |

Insertion never sends a message. Typing your own draft takes priority.
The terminal keeps its usual cursor behavior when no suggestion is visible.

## When suggestions appear

Both clients use the same small set of local rules. They look at the final
reply and successful edits in a live user turn. The rules cover failing or
omitted checks, reviewing changes, reproducing a bug, comparing options and
breaking a plan into steps. A reply ending in a question leaves the composer
open for your answer.

Suggestions are fixed English drafts. Detection relies on English phrases and
can miss context or choose an imperfect next step. Devo makes no extra model
request and copies no commands, paths or links from a reply into the draft.
There is no background execution.

An interrupted or failed turn, a restored conversation or a partial streamed
answer cannot trigger a suggestion. A new turn supersedes the previous offer.
Pending work, recovery and existing input take priority over the suggestion.
