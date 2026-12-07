# whisper.cpp live-dictation performance research

Date: 2026-12-07. Scope: web + source research only (no benchmarks run, no code changed).
Constraint: whisper.cpp only. Target: this plugin's live-dictation path.

**Plugin setup (given, ground truth):** default model `small.en`; Windows runtime = pinned
whisper.cpp release `b5907` binaries; live pass = resident `whisper-server` with
`-m <model> -t <threads> -l <lang> -nt -sns --host 127.0.0.1 --port <p>`; final pass =
fresh `whisper-cli -m -f -l -np -nt -t`; `threads = min(cpus, 16)`; chunks
`HOP_MS=2000 / WINDOW_MS=3000 / LIVE_MS=500`; RMS gate 0.01; no VAD.

Method: master sources read directly (cli.cpp, server.cpp, whisper.cpp, stream.cpp,
models/download-ggml-model.sh, README.md, release.yml at
`https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/...`), GitHub issues/PRs
via API, OpenAI paper HTML (arXiv 2212.04356), releases API. Line numbers = master at
2026-12-07. Measured numbers are labelled with machine/date/commit; opinions and gaps
are flagged explicitly.

---

## TL;DR — ranked recommendations for this plugin

1. **Fix the final-pass decoding mismatch (biggest easy win).** `whisper-cli` defaults
   to **5-beam beam search** ([cli.cpp:46](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp), `beam_size = 5`; beam strategy selected at cli.cpp:1236), while the resident server defaults to **greedy, best_of=2** ([server.cpp:81-82](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp), greedy path server.cpp:932). The plugin passes neither `-bs` nor `-bo`, so live chunks are cheap greedy but the final pass pays ~5-beam decode cost on every dictation. Pass `-bs 1` on the final pass (or `-bo 2 -bs -1` to exactly mirror the server). Verify no quality regression on dictation samples first — beam search mainly buys repetition/long-form robustness ([paper §3.8](https://arxiv.org/abs/2212.04356)), which short clean dictation chunks barely exercise.

2. **Re-tune thread count for short chunks; `min(cpus,16)` is probably too high.** Every primary measurement says oversubscription hurts and hyperthreads barely help:
   - Ryzen 5 4500U (6C/6T laptop): medium.en encode 6t = 19,673 ms vs **8t = 39,619 ms (~2x worse)** — "[the] Encode time is much higher when threads > CPU cores" ([issue #89 comment](https://github.com/ggml-org/whisper.cpp/issues/89#issuecomment-1291980346), Oct 2022).
   - 8C/16T Windows, medium.en long audio: 15t = 767 s best, **16t = 772 s (worse)**; author's heuristic "50% of available" ([issue #3194](https://github.com/ggml-org/whisper.cpp/issues/3194), Jun 2025).
   - Ryzen 5950X (16C/32T): 32 threads 25-40x worse than 16 ([issue #200](https://github.com/ggml-org/whisper.cpp/issues/200)).
   - 4C/8T Intel: 8 threads only 10-20% faster than 4 ([issue #3194](https://github.com/ggml-org/whisper.cpp/issues/3194)) — hyperthreading nearly worthless.
   - Library default is `min(4, hw_threads)` ([whisper.cpp:6101](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp)); ggerganov expects app-level tuning ([#3194](https://github.com/ggml-org/whisper.cpp/issues/3194)) and calls ~7 threads the sweet spot (memory-bound, [#200](https://github.com/ggml-org/whisper.cpp/issues/200)).
     Recommendation: cap at **physical cores** (not logical), A/B 4/6/8 on target hardware. Fewer threads also reduces idle CPU burn from the ggml threadpool spin-wait (see Q6.9). Gap: no primary source sweeps threads on 1-3 s clips specifically; short chunks make per-graph sync overhead a larger fraction, so the optimum should be ≤ the long-audio optimum (inference, not measurement).

3. **Scale `audio_ctx` to the chunk length — up to ~3x faster encoding of short clips.** Whisper pads every clip to a 30 s window; encoder cost tracks the padded length, not real speech. PR [#2184](https://github.com/ggml-org/whisper.cpp/pull/2184) reported ~3x for short audio; issue [#1855](https://github.com/ggml-org/whisper.cpp/issues/1855) measured ~3.4x with scaled `audio_ctx` and **WER unchanged (20.06 → 19.2)**; ggerganov uses partial `audio_ctx` on Raspberry Pi ([#1855 comment](https://github.com/ggml-org/whisper.cpp/issues/1855)). Critical caveat from the same thread: a **fixed small** `audio_ctx` badly worsens WER (43% vs 20%) — scale it with clip length, never clamp it small. Units verified against master 2026-12-07: 1 unit = 20 ms, so a 30 s window = 1500 = the models' `n_audio_ctx` (`WHISPER_ASSERT(n_frames <= n_audio_ctx * 2)`, whisper.cpp:9223); `whisper_full` **errors out** (exit -5) when `audio_ctx` exceeds the model's `n_audio_ctx` (whisper.cpp:7143), so values ≥ 1500 must be omitted (0 already means "all"). Both paths support it: server `-ac/--audio-ctx` ([server.cpp:83/149/219](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp)) **and** a per-request `audio_ctx` form field (server.cpp:515-517); cli `-ac` ([cli.cpp:169](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp)). No code change needed. Gap: not measured on 3 s dictation chunks upstream — validate WER on real dictation audio before defaulting it.
   **Post-script (2026-12-07, local A/B on the maintainer's Windows box, small.en b5907, plugin's exact final-pass flags):** implementing scaled `-ac` **regressed short clips**: a 2.0 s clip duplicated its transcript ("Looks to be fine for me." → twice) and a 0.9 s clip produced "fine" ×11, while the identical clips without `-ac` were clean; 2.7-3.4 s clips were unaffected. So the WER-neutrality measured upstream (longer, real-audio clips) does not extend to sub-3 s dictation clips — the repetition collapse likely loses the context that keeps greedy/beam decoding from looping. **Decision: reverted; rec #3 not adopted for clips this short.** If revisited, gate on clip length (e.g. only ≥ 5 s) and re-run this A/B.

4. **Keep `small.en`; consider quantized `small.en-q5_1`/`q8_0` after a WER check.** Accuracy knee (paper Table 8, greedy, [arXiv 2212.04356](https://arxiv.org/abs/2212.04356)): Common Voice 5.1 WER tiny.en 26.3 / base.en 19.0 / **small.en 13.1** / medium.en 10.6 / large-v2 9.0; Fleurs.en_us 11.6 / 7.6 / **6.0** / 5.0 / 4.4. medium.en buys ~2.5 WER points for 3.1x params (244M → 769M, Table 1) — not worth it on CPU. `.en` variants beat same-size multilingual models on English. Prebuilt quantized files exist on HF ([download-ggml-model.sh](https://github.com/ggml-org/whisper.cpp/blob/master/models/download-ggml-model.sh) lists `small.en-q5_1`, `small.en-q8_0`, etc.; quantization support since [PR #540](https://github.com/ggml-org/whisper.cpp/pull/540)). On GPU, q5 ≈ f16 or slightly slower ([PR #2152 tables](https://github.com/ggml-org/whisper.cpp/pull/2152)); on CPU, quantization mainly cuts memory traffic (README: "depending on the hardware can be processed more efficiently"). **Gap: no primary end-to-end CPU WER-vs-quantization table exists in the repo — measure on dictation samples before shipping.**

5. **Skip silence: use the built-in Silero VAD (or keep the RMS gate, but don't encode silent chunks).** Every chunk costs a full encoder pass even when silent. The server now has VAD built in (`--vad`, Silero; tuning flags `-vt/-vspd/-vsd/-vmsd/-vp/-vo`, `-vm` model path; [server.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp) flag list; README "Voice Activity Detection" section), with v1.9.6 fixes [#4158](https://github.com/ggml-org/whisper.cpp/pull/4158) (server VAD language) and [#4122](https://github.com/ggml-org/whisper.cpp/pull/4122) (clear VAD state). `-sns` (already used) suppresses non-speech tokens and is non-default ([whisper.cpp:6138](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp)).

6. **A/B the BLAS release variant on Windows — don't assume it helps.** b5907 ships both `whisper-bin-win-x64.zip` (plain, 8.7 MB) and `whisper-blas-bin-x64.zip` (OpenBLAS, 20.9 MB) (releases API). Measured counter-example: i7-11800H tiny 4t BLAS encode 1,407 ms vs non-BLAS 733 ms — **BLAS ~2x slower on small models** ([#89 comment](https://github.com/ggml-org/whisper.cpp/issues/89#issuecomment-1292220776)); OpenBLAS does lift large-matrix throughput on a 5950X ([#89 body](https://github.com/ggml-org/whisper.cpp/issues/89)). The plain x64 build already uses runtime ISA dispatch (`-DGGML_CPU_ALL_VARIANTS=ON`, [release.yml:123](https://github.com/ggml-org/whisper.cpp/blob/master/.github/workflows/release.yml)). For `small.en` on a laptop, plain is the safer default until measured.

7. **Test `-nfa` (flash attention off) on the CPU path.** FA is default-on everywhere since [PR #3441](https://github.com/ggml-org/whisper.cpp/pull/3441) (merged 2025-09-30; the PR body discusses only "no need to pass `-fa`" — no CPU analysis). When FA was opt-in, ggerganov wrote: "Performance gains should be expected for Metal and CUDA. **On the CPU, enabling FA will likely degrade the performance**" ([PR #2152](https://github.com/ggml-org/whisper.cpp/pull/2152), May 2024). That comment predates CPU kernel work and the correctness fix [#4127](https://github.com/ggml-org/whisper.cpp/pull/4127) (FA attending to padded K/V, merged Oct 2026, **included in b5907**), so treat it as "measure it", not "disable it": `-nfa` exists on both cli ([cli.cpp:210](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp)) and server ([server.cpp:245](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp)).

8. **Dictation continuity: `carry_initial_prompt` (server) / `--carry-initial-prompt` (cli), opt-in.** Cross-request context was deliberately removed from the server ([PR #3482](https://github.com/ggml-org/whisper.cpp/pull/3482), ggerganov, Oct 2025: context carryover "judged a bug" — drift/hallucination in stateless serving; `no_context=true` is now the library and server default, [whisper.cpp:6107](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp), server.cpp:109). The plugin's stateless per-chunk design therefore matches upstream intent. If mid-utterance continuity matters (proper nouns across chunks), pass the previous text as `carry_initial_prompt` per request rather than re-enabling stateful context. `whisper-stream` does the same with `-kc` ([stream.cpp:69](https://github.com/ggml-org/whisper.cpp/blob/master/examples/stream/stream.cpp)).

9. **Watch idle CPU burn from the resident server.** The ggml threadpool workers spin before sleeping (shared with llama.cpp; see [llama.cpp #9588](https://github.com/ggml-org/llama.cpp/issues/9588) "false sharing in threadpool makes ggml_barrier() needlessly slow"). A resident server with 16 threads therefore idles hot between 500 ms live ticks. Fewer threads (rec #2) reduces this directly. Gap: no whisper.cpp-specific measurement of idle spin.

---

## Q1. Thread scaling: short clips vs long clips

**Defaults and upstream stance**

- Library default: `n_threads = min(4, n_hw_threads)` ([whisper.cpp:6101](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp)).
- ggerganov: thread count is application-level tuning, not library policy ([#3194](https://github.com/ggml-org/whisper.cpp/issues/3194), [#3139](https://github.com/ggml-org/whisper.cpp/issues/3139)); ~7 threads "sweet spot", workload memory-bound ([#200](https://github.com/ggml-org/whisper.cpp/issues/200)).

**Measured (long audio unless noted)**

| Source                                                                              | Machine                           | Result                                                                                         |
| ----------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------- |
| [#89](https://github.com/ggml-org/whisper.cpp/issues/89) (Oct 2022, commit fcf515d) | Ryzen 5 4500U 6C/6T               | medium.en encode: 4t 25,863 ms / 6t 19,673 ms / **8t 39,619 ms** (oversubscribed ~2x worse)    |
| [#89](https://github.com/ggml-org/whisper.cpp/issues/89)                            | i7-11800H 8C/16T, WSL2            | tiny encode 2t/4t/8t: 1,088 / 733 / 620 ms; small 4t 6,021 ms; large 4t 38,520 ms              |
| [#89](https://github.com/ggml-org/whisper.cpp/issues/89)                            | M1 Pro                            | small encode 1t 2,605 / 4t 884 / 8t 685 ms (3.8x from 1t→8t, sub-linear)                       |
| [#3194](https://github.com/ggml-org/whisper.cpp/issues/3194) (Jun 2025)             | 8C/16T Windows, medium.en ~90 min | 1t 5351 s … 15t **767 s** best, 16t 772 s worse; "50% of available" heuristic; 100% CPU at 12t |
| [#3194](https://github.com/ggml-org/whisper.cpp/issues/3194)                        | 4C/8T Intel                       | 8t only 10-20% faster than 4t (hyperthreading ≈ useless)                                       |
| [#200](https://github.com/ggml-org/whisper.cpp/issues/200)                          | 5950X 16C/32T                     | 32t 25-40x worse than 16t; aarch64 servers best 13t/48c, 20t/80c                               |
| [#200](https://github.com/ggml-org/whisper.cpp/issues/200)                          | 3700X, M1 Pro                     | ~7t sweet spot (memory-bound)                                                                  |

**Short-clip reasoning (flagged as inference).** For 1-3 s chunks the fixed per-compute sync overhead is a larger fraction of wall time, and the working set is smaller, so the optimum should be at or below the long-audio optimum. **No primary source sweeps threads on 1-3 s clips** — this is the main measurement gap; the plugin should A/B on target hardware (cheap: server `-t` at startup).

**Plugin verdict:** `min(cpus,16)` uses hyperthreads and can oversubscribe 6-8 core laptops. Cap at physical cores; test 4/6/8.

## Q2. Flags, decoding settings, build options

**Decoding defaults (source-verified, master 2026-12-07)**

- `whisper-cli`: `beam_size = 5` default → **beam search** ([cli.cpp:46](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp); strategy chosen at cli.cpp:1236; visible in the wild as "5 beams + best of 5", [PR #3822](https://github.com/ggml-org/whisper.cpp/pull/3822) log).
- `whisper-server`: `best_of = 2`, greedy ([server.cpp:81-82](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp), server.cpp:932).
- Plugin passes no `-bs`/`-bo` → live = greedy best_of=2, final = 5-beam. **Mismatch = recommendation #1.**
- `no_context = true` default (library [whisper.cpp:6107](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp) + server.cpp:109); history: [PR #3482](https://github.com/ggml-org/whisper.cpp/pull/3482) removed server-side cross-request context (bug).
- `suppress_nst = false` default ([whisper.cpp:6138](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp)) → plugin's `-sns` is a real (non-default) behavior change, good for hallucination control.
- `-np` = `--no-prints`: output hygiene only, **no perf effect** ([cli.cpp:192](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp)).
- `-nf`/`--no-fallback`: disables temperature-fallback decoding (worst-case speed, accuracy trade) ([cli.cpp:181](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp)).
- `-ac`/`--audio-ctx`: see rec #3 and [#1855](https://github.com/ggml-org/whisper.cpp/issues/1855)/[PR #2184](https://github.com/ggml-org/whisper.cpp/pull/2184).
- `single_segment`: exists in the library (used internally by [stream.cpp:324](https://github.com/ggml-org/whisper.cpp/blob/master/examples/stream/stream.cpp)) but is **not exposed** as a cli/server flag — limitation.

**Flash attention**

- Default ON since [PR #3441](https://github.com/ggml-org/whisper.cpp/pull/3441) (2025-09-30): `whisper.cpp:3724`, cli.cpp:80, server.cpp:106.
- CPU caveat from [PR #2152](https://github.com/ggml-org/whisper.cpp/pull/2152) (see rec #7). Correctness fix [#4127](https://github.com/ggml-org/whisper.cpp/pull/4127) (padded K/V) merged Oct 2026 → **in b5907**. Open [PR #3941](https://github.com/ggml-org/whisper.cpp/pull/3941) describes the resident-server variant of the padded-K/V hazard (output depending on request history) — worth watching given the plugin's long-lived server.

**Build options (README + release.yml)**

- OpenBLAS: `cmake -DGGML_BLAS=1` (README L155-156); shipped as `whisper-blas-bin-*` assets.
- Windows x64 release build: `-DGGML_CPU_ALL_VARIANTS=ON` → runtime ISA dispatch ([release.yml:123](https://github.com/ggml-org/whisper.cpp/blob/master/.github/workflows/release.yml)).
- MKL: build-fix [PR #2272](https://github.com/ggml-org/whisper.cpp/pull/2272) still open/unmerged → **no MKL in releases**.
- Accelerator backends (out of scope here, see "Rejected"): CoreML (`-DWHISPER_COREML=1`, macOS, ">x3 faster" encoder per README), ANEForge ([PR #3905](https://github.com/ggml-org/whisper.cpp/pull/3905), merged 2026-09-18, ~2x CoreML encoder, ~5x lower energy, macOS ANE), OpenVINO (x86 CPU/Intel GPU encoder offload, `-oved`), CUDA, OpenCL-Adreno.

## Q3. Runtime builds / distributions

- **Only nightly `b####` tags ship binaries.** Stable tags v1.9.4/v1.9.5/v1.9.6 have empty asset lists (releases API, queried 2026-12-07). Pinning `b5907` is therefore the correct (only) way to consume prebuilt binaries — and it is current: published 2026-11-20, three days before v1.9.6 (2026-11-23), and it is the nightly linked from the v1.9.6 page. Cadence: v1.9.4 (2026-09-11) → b5454/v1.9.5 (2026-10-06) → b5907/v1.9.6 (2026-11-20/23).
- **b5907 assets (12):** xcframework 64.1 MB; ubuntu arm64/x64 4.4/9.9 MB; win-cpu-arm64 4.2 MB; win-cuda-11.8.0-x64 730.7 MB, win-cuda-12.4.0-x64 701.5 MB, win-cuda-13.5-arm64 417.5 MB; win-opencl-adreno-arm64 4.9 MB; Win32 5.5 MB; **win-x64 plain 8.7 MB**; blas Win32 12.2 MB; **blas win-x64 20.9 MB**.
- Windows-on-ARM artifacts added by [PR #4048](https://github.com/ggml-org/whisper.cpp/pull/4048) (merged 2026-09-10 → in b5907).
- **Homebrew:** formula renamed `whisper-cpp` → `whisper.cpp` ([formulae.brew.sh/formula/whisper.cpp](https://formulae.brew.sh/formula/whisper.cpp); [homebrew-core Formula/w/whisper.cpp.rb](https://github.com/Homebrew/homebrew-core/blob/HEAD/Formula/w/whisper.cpp.rb)); macOS-only; ~172k installs/30d. (Explains the old `whisper-cpp` API 404s.)
- Plugin implication: the plain-vs-blas choice is recommendation #6.

## Q4. Model choice: accuracy, speed, quantization

**Accuracy** (OpenAI paper [arXiv 2212.04356](https://arxiv.org/abs/2212.04356), Table 8, greedy, WER %; params from Table 1):

| Model        | Params   | LS test-clean | Common Voice 5.1 | TED-LIUM3 | Fleurs.en_us | AMI-SDM1 |
| ------------ | -------- | ------------- | ---------------- | --------- | ------------ | -------- |
| tiny.en      | 39M      | 5.6           | 26.3             | 6.0       | 11.6         | 50.3     |
| base.en      | 74M      | 4.2           | 19.0             | 4.9       | 7.6          | 46.7     |
| **small.en** | **244M** | **3.1**       | **13.1**         | **4.0**   | **6.0**      | **38.0** |
| medium.en    | 769M     | 3.1           | 10.6             | 4.1       | 5.0          | 37.2     |
| large-v2     | 1550M    | 2.7           | 9.0              | 4.0       | 4.4          | 36.4     |

`.en` models beat same-size multilingual on English (e.g. small.en 3.1 vs small 3.4 on LS test-clean). medium.en's gains over small.en are small for 3.1x the compute — `small.en` is the knee for English dictation. Beam search (paper Table 9, §3.8) mainly helps long-form/repetition, not short clean chunks.

**Speed** ([#89](https://github.com/ggml-org/whisper.cpp/issues/89), Oct 2022, encoder ms — columns Load|Encode; pre-FA, pre-optimization, so absolute values are stale, relative ordering indicative):

- M1 Pro 8t NEON BLAS: tiny 71|102, base 96|220, small 233|685, medium 603|1928, large 1158|3350 → small ≈ 3x base ≈ 9x tiny; medium ≈ 2.8x small.
- 4500U 6t: tiny.en 143|672, base.en 188|1496, small.en 359|6371, medium.en 1113|19673 → medium.en on a laptop CPU is ~20 s for one 30 s window: unusable for live.
- i7-11800H 4t AVX2 (WSL2): tiny 129|733, base 167|1831, small 394|6021, large 2720|38520.

**Quantization**

- Supported since [PR #540](https://github.com/ggml-org/whisper.cpp/pull/540) (Q4_0/Q4_1/Q4_2/Q5_0/Q5_1/Q8_0 + `quantize` tool). Prebuilt `small.en-q5_1`, `small.en-q8_0` etc. on HF ([download-ggml-model.sh](https://github.com/ggml-org/whisper.cpp/blob/master/models/download-ggml-model.sh); [models/README.md](https://github.com/ggml-org/whisper.cpp/blob/master/models/README.md)).
- GPU: q5 encoders ≈ f16 or slightly slower ([PR #2152](https://github.com/ggml-org/whisper.cpp/pull/2152) tables, M2 Ultra/RTX 2060). Synthetic CPU matmul: Q8_0 fastest at large matrices ([PR #2877](https://github.com/ggml-org/whisper.cpp/pull/2877) CI output).
- **Gap: no primary end-to-end CPU WER-vs-quantization benchmark in the repo.** README only says quantized models "can be processed more efficiently" depending on hardware. Measure on dictation samples before changing the default model.

**Larger/faster alternatives:** `large-v3-turbo` exists ([README](https://github.com/ggml-org/whisper.cpp/blob/master/README.md) L133) — large-v3 encoder, reduced decoder; a quality option, not a CPU-live option.

## Q5. Resident-server + chunk architecture

**Upstream's real-time reference** ([stream.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/examples/stream/stream.cpp), from [issue #10](https://github.com/ggml-org/whisper.cpp/issues/10), 2022): sliding window `--step 3000 --length 10000 --keep 200` (README example uses `--step 500 --length 5000`); the `keep_ms` overlap is carried into the next iteration "to mitigate word boundary issues" (stream.cpp:411-412); optional `-kc` keeps prior tokens as prompt (stream.cpp:69/338-339); VAD mode when step ≤ 0.

**Server architecture (source-verified):** model loaded once at startup (server.cpp:731/1004/1211); every request runs `whisper_full_parallel` with fresh `wparams` — **stateless, no cross-request carryover**. [PR #3482](https://github.com/ggml-org/whisper.cpp/pull/3482) made this explicit (context carryover reverted as a bug). Per-request form fields can override `audio_ctx`, `best_of`, `beam_size`, `prompt`, `carry_initial_prompt`, `suppress_non_speech`, `vad`, `temperature` (server.cpp:515+) — the plugin can tune per chunk without restarting the server.

**Verdict for the plugin:** the resident-server + fixed-hop-chunk design **is** the upstream-recommended pattern; no re-architecture needed. Improvements are parameter-level: recs #1 (decoding), #3 (`audio_ctx`), #5 (VAD/silence skipping), #8 (continuity via `carry_initial_prompt`). Note the plugin's `keep`-equivalent: WINDOW_MS 3000 vs HOP_MS 2000 already gives 1 s overlap between chunks (same idea as stream.cpp's `--keep`).

## Q6. Extra optimizations

1. **Idle CPU burn:** ggml threadpool spin-wait ([llama.cpp #9588](https://github.com/ggml-org/llama.cpp/issues/9588), shared code) — a resident server idles hot; fewer threads reduces it. No whisper-specific number (gap).
2. **`-nf` (no temperature fallback):** bounded worst-case decode time; slight accuracy trade in fallback scenarios ([cli.cpp:181](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp)).
3. **`-nth` no-speech-threshold** (server) as a cheap silence filter alongside/instead of VAD.
4. **Per-request `best_of`/`beam_size`:** e.g. `best_of=1` for live preview ticks (LIVE_MS=500) and `best_of=2` for settled chunks — halves decoder work on previews. No upstream measurement for this split (gap; decoder is a small fraction of chunk cost vs encoder for small models — see #89 encode-vs-decode columns).
5. **Watch [PR #3941](https://github.com/ggml-org/whisper.cpp/pull/3941)** (open): padded-K/V masking for FA — relevant to long-lived resident servers.
6. **v1.9.6/b5907 changelog items already in the pin:** #4127 (FA padded K/V fix), #4158 (server VAD language), #4122 (clear VAD state), #4099 (cli option sync), #4155 (backend support check).

---

## Considered and rejected / out of scope

- **GPU/NPU backends (CUDA, OpenCL-Adreno, OpenVINO, CoreML, ANEForge):** plugin ships CPU `whisper-cli`/`whisper-server`. CoreML/ANE are macOS-only; OpenVINO needs a separate build + encoder offload; CUDA assets are 417-730 MB. (For scale: RTX Spark transcribed jfk.wav in 990 ms total vs 4,569 ms CPU, [PR #4048](https://github.com/ggml-org/whisper.cpp/pull/4048) logs — a big lever, but a different product.)
- **MKL:** not in official releases ([PR #2272](https://github.com/ggml-org/whisper.cpp/pull/2272) unmerged). Unsupported.
- **[PR #659](https://github.com/ggml-org/whisper.cpp/pull/659)** (condvar threading: ~50% less power, ~25% slower at full utilization): open/unmerged, in no release. Not usable from a pinned binary.
- **Building whisper.cpp from source:** adds a toolchain to every user and diverges from the pinned-binary distribution model; the b#### zips are checksum-verifiable and small. (Also conflicts with the plugin's no-build-scripts packaging invariant.)
- **medium/large/turbo models for live:** medium.en needs ~20 s per 30 s window on a 4500U-class laptop ([#89](https://github.com/ggml-org/whisper.cpp/issues/89)) — real-time impossible on CPU. Only viable as an offline final-pass option on strong machines.
- **Stateful/context-carrying server:** explicitly rejected upstream ([PR #3482](https://github.com/ggml-org/whisper.cpp/pull/3482)). Use `carry_initial_prompt` instead.
- **`single_segment` mode:** not exposed via cli/server flags; would need a whisper.cpp code change (out of scope: whisper.cpp-only constraint means parameter-level changes).

## Gaps / untraceable claims (flagged)

- No primary source sweeps thread counts on 1-3 s audio clips (all measurements are long-audio or whole-file encoder benches).
- No upstream measurement of `best_of=2` vs `1`, or scaled `audio_ctx`, specifically on 1-3 s dictation chunks (#1855 is the closest: short clips, WER-neutral).
- No primary end-to-end CPU WER-vs-quantization table (repo, README, or #89).
- No whisper.cpp-specific measurement of threadpool idle spin (#9588 is llama.cpp).
- The exact PR that set the server's `best_of=2` default was not pinned (commit search inconclusive); the default itself is source-verified.
- #89 numbers are Oct 2022 (pre-FA, pre-optimization): use for relative comparisons only.
- HF API (`huggingface.co/api/...`) returned 401 from this environment; quantized-model availability is evidenced by `models/download-ggml-model.sh` instead.

## Source index

- Sources (master, 2026-12-07): [whisper.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/src/whisper.cpp), [cli.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/examples/cli/cli.cpp), [server.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/server.cpp), [stream.cpp](https://github.com/ggml-org/whisper.cpp/blob/master/examples/stream/stream.cpp), [README.md](https://github.com/ggml-org/whisper.cpp/blob/master/README.md), [models/README.md](https://github.com/ggml-org/whisper.cpp/blob/master/models/README.md), [download-ggml-model.sh](https://github.com/ggml-org/whisper.cpp/blob/master/models/download-ggml-model.sh), [release.yml](https://github.com/ggml-org/whisper.cpp/blob/master/.github/workflows/release.yml)
- Issues: [#89](https://github.com/ggml-org/whisper.cpp/issues/89) (benchmarks), [#200](https://github.com/ggml-org/whisper.cpp/issues/200) (threads), [#3194](https://github.com/ggml-org/whisper.cpp/issues/3194)/[#3139](https://github.com/ggml-org/whisper.cpp/issues/3139) (thread tuning), [#1855](https://github.com/ggml-org/whisper.cpp/issues/1855) (audio_ctx), [#10](https://github.com/ggml-org/whisper.cpp/issues/10) (realtime)
- PRs: [#540](https://github.com/ggml-org/whisper.cpp/pull/540) (quantization), [#2152](https://github.com/ggml-org/whisper.cpp/pull/2152) (FA + CPU caveat), [#2184](https://github.com/ggml-org/whisper.cpp/pull/2184) (audio_ctx), [#3441](https://github.com/ggml-org/whisper.cpp/pull/3441) (FA default), [#3482](https://github.com/ggml-org/whisper.cpp/pull/3482) (server no_context), [#3905](https://github.com/ggml-org/whisper.cpp/pull/3905) (ANEForge), [#3941](https://github.com/ggml-org/whisper.cpp/pull/3941) (padded K/V, open), [#4048](https://github.com/ggml-org/whisper.cpp/pull/4048) (WoA), [#4127](https://github.com/ggml-org/whisper.cpp/pull/4127) (FA fix), [#2272](https://github.com/ggml-org/whisper.cpp/pull/2272) (MKL, open), [#659](https://github.com/ggml-org/whisper.cpp/pull/659) (condvar, open), [#2877](https://github.com/ggml-org/whisper.cpp/pull/2877) (CI bench)
- Releases API: `https://api.github.com/repos/ggml-org/whisper.cpp/releases` (b5907 / v1.9.6 / v1.9.5 / b5454 / v1.9.4, queried 2026-12-07)
- Paper: [arXiv 2212.04356](https://arxiv.org/abs/2212.04356) (Tables 1, 8, 9; §3.8, §4.5)
- Homebrew: [formulae.brew.sh/formula/whisper.cpp](https://formulae.brew.sh/formula/whisper.cpp)
- llama.cpp: [#9588](https://github.com/ggml-org/llama.cpp/issues/9588) (threadpool spin/false sharing)
