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
user's existing text is never lost, and cancel restores exactly it.
_Avoid_: prefix, original text, anchor

**Final pass**:
The definitive transcript that closes a **dictation session**, as distinct
from the provisional **live draft**. In a **linear session** it is the text
the user keeps (the draft is replaced in place); in a **cursor session** it
replaces the placed block in place when that block is contiguous and occurs
exactly once in the text, otherwise the placed words stay and an honest
notice replaces the repair.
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
an honest notice. A click redirects inserts; only a change to the composer's
text yields.
_Avoid_: spatial mode, spatial session

**Yield**:
The point in a **dictation session** where the user takes over the composer's
text - they type, delete, clear, send or switch sessions. A click does not
yield: it redirects dictation **inserts** to the user's cursor. Dictation
stops writing for the rest of the session (edits win: the user's text is kept
and the **final pass** repair is skipped), while recording, the buffer and
the final pass itself continue. At session end the words spoken beyond the
**rendered draft** are **auto-appended** at the end of the user's text (the
seam is computed from the transcripts, so a word or two near the seam may
duplicate).
_Avoid_: pause, stop, abort

**Auto-append**:
The delivery of words spoken after a **yield**, at **dictation session** end:
they are appended to the end of the user's text, which the append never
touches. The seam between the **rendered draft** and the **final pass** is
computed from the transcripts, so a word or two near the seam may duplicate.
_Avoid_: clipboard delivery, paste step
