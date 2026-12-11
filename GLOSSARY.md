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
revision waits for the **final pass**, except for the single-word recovery the
**rendered draft** describes), and the whole thing is replaced by the **final
pass** when the **dictation session** stops.
_Avoid_: preview, interim transcript, draft text

**Rendered draft**:
The growth-only text a **live draft** has appended to the composer so far: new
words land at the end and text already rendered is stable, so the user can read
it or position their cursor against it. A fresh decode is adopted when it still
holds the rendered words in order, ignoring punctuation, whitespace and case
differences in the head; if it revises exactly one earlier word, that word
stays as rendered and the decode's new words still land at the end. Any other
revision waits for the **final pass**.
_Avoid_: draft, provisional text

**Baseline**:
The composer text present when a **dictation session** starts. The **live
draft** is built after it, so the user's existing text is never lost.
_Avoid_: prefix, original text, anchor

**Final pass**:
The definitive transcript that closes a **dictation session**, as distinct
from the provisional **live draft**. It is the text the user keeps.
_Avoid_: cleanup pass, revision, commit

**Yield**:
The point in a **dictation session** where the user takes over the composer -
they type, select, clear, or move the cursor so a dictation **insert** would
land mid-text. Dictation stops writing for the rest of the session (edits win:
the user's text is kept and the **final pass** repair is skipped), while
recording, the buffer and the final pass itself continue. At session end the
words spoken beyond the rendered draft are **auto-appended** at the end of the
user's text (the seam is computed from the transcripts, so a word or two near
the seam may duplicate).
_Avoid_: pause, stop, abort

**Auto-append**:
The delivery of words spoken after a **yield**, at **dictation session** end:
they are appended to the end of the user's text, which the append never
touches. The seam between the **rendered draft** and the **final pass** is
computed from the transcripts, so a word or two near the seam may duplicate.
_Avoid_: clipboard delivery, paste step
