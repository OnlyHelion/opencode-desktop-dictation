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
replaced by the **final pass** when the **dictation session** stops.
_Avoid_: preview, interim transcript, draft text

**Baseline**:
The composer text present when a **dictation session** starts. The **live
draft** is built after it, so the user's existing text is never lost.
_Avoid_: prefix, original text, anchor

**Final pass**:
The definitive transcript that closes a **dictation session**, as distinct
from the provisional **live draft**. It is the text the user keeps.
_Avoid_: cleanup pass, revision, commit
