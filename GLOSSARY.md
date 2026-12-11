# Opencode Dictation

Windows-only OpenCode Desktop plugin: microphone speech to transcript text in
the composer, via the Parakeet engine (sherpa-onnx).

## Language

**Dictation session**:
One start-to-stop recording span. A **live draft** accumulates against the
**baseline** during the session; a **final pass** closes it.
_Avoid_: recording, capture, take

**Live draft**:
The provisional transcript that grows while the user is still speaking. It is
**growth-only**: the **rendered draft** is never rewritten mid-session (a
revision waits for the **final pass**, except for the recoveries the
**rendered draft** describes). In a **linear session** the **final pass**
replaces the whole thing when the **dictation session** stops; in a **cursor
session** the words stay where they were placed.
_Avoid_: preview, interim transcript, draft text

**Rendered draft**:
The growth-only record of everything a **live draft** has spoken so far, in
speech order. It is a temporal record, not a claim about the composer layout:
words land at the host's cursor (the end for the default flow, mid-text when
the user clicked), and text already recorded is stable, so the user can read
it or position their cursor against it. A fresh decode is adopted when it
still holds the recorded words in order, ignoring punctuation, whitespace and
case differences in the head; if it revises earlier words but the recorded
words still occur in order above a coverage threshold (a segmentation change
like gonna -> going to, or a number reformat), the recorded words stay as
recorded and the decode's new words are appended after the last recorded word
(a word or two near the seam may duplicate). Any other revision waits for the
**final pass**.
_Avoid_: draft, provisional text

**Baseline**:
The composer text present when a **dictation session** starts. Dictation never
rewrites the baseline itself - the **live draft** is placed after it in a
**linear session** and at the user's cursor in a **cursor session** - so the
user's existing text is never lost. Cancel restores exactly it only while the
session was left alone; once the user edits (**keep filling**) or dictation
stops (**stop-on-empty**), their text wins and cancel leaves it as-is.
_Avoid_: prefix, original text, anchor

**Final pass**:
The definitive transcript that closes a **dictation session**, as distinct
from the provisional **live draft**. In an untouched **linear session** it is
the text the user keeps (the draft is replaced in place). Otherwise - an
edited session or a **cursor session** - it replaces the placed block in place
when that block is contiguous and occurs exactly once in the text (an
edited-linear session keeps its block locatable, so the splice survives);
otherwise the placed words stay and an honest notice replaces the repair. A
session that stopped writing delivers nothing.
_Avoid_: cleanup pass, revision, commit

**Linear session**:
A **dictation session** in which every dictation **insert** landed at the end
of the composer text: the **live draft** sits after the **baseline**, and the
**final pass** replaces it in place.
_Avoid_: normal mode, default mode

**Cursor session**:
A **dictation session** in which at least one **live draft** **insert** was
redirected to the user's cursor mid-text (issue #20): dictation keeps writing
at the cursor. At session end the **final pass** repairs the placed words in
place when they form one contiguous block occurring exactly once in the text
(the between-sessions gap fill); scattered placements stay as placed, with
an honest notice. A click redirects inserts; a change to the composer's text
no longer stops dictation (issue #25) - it **keeps filling** at the cursor.
Only clearing the box or switching sessions stops writing.
_Avoid_: spatial mode, spatial session

**Keep filling**:
When the user edits the composer's text mid-**dictation session** - types or
deletes - dictation does NOT stop: words keep appearing live at the user's
cursor as they speak, and the edit is never undone or overwritten (dictation
only ever adds). A click is not an edit: it redirects dictation **inserts** to
the user's cursor. At session end the **final pass** repairs the **rendered
draft** in place when it can - a typed tail keeps the placed block locatable,
so the splice survives and the user's text is kept. Only clearing the box or
switching sessions stops writing (see **stop-on-empty**).
_Avoid_: yield, takeover, hand-off

**Stop-on-empty**:
Clearing the composer mid-**dictation session** ENDS THE WHOLE SESSION: an
empty box is deliberate silence, and refilling it from the cursor would fight
the user. A one-time notice fires, then the **dictation session** tears down -
recording is cancelled, the meter stops and there is no **final pass** (it
would deliver nothing). The cleared box stays as the user left it. Words resume
in the next **dictation session**. The check rides the recording meter (~100
ms), so the stop is immediate: clearing and then retyping does NOT revive the
session. Switching sessions and a detected race stop
writing instead - dictation must never write into a different session's
composer - with a one-time notice; recording and the **final pass** still run
for those.
_Avoid_: pause, abort, halt
