# Real GGUF model compatibility

Results from running real catalog GGUF files through Zap's own code paths
(one-click catalog download with SHA-256 verification, `models:check`
header inspection, `LlamaServerRuntime` load/health, and Ask/Build/Agent
prompts) on 2026-12-17. Machine: Linux x64 container, 4 shared vCPU
(heavily throttled, ~0.3–0.8 generated tokens/s), 8 GB RAM, CPU-only
llama.cpp `b13404` (`llama-b13404-bin-ubuntu-x64.tar.gz`, installed by
Zap's guided installer), context 4096, 4 threads. Timings say more about
this container than about the models; a normal desktop CPU is far faster.

| Model                                | Size            | SHA-256 vs catalog                                                           | GGUF check                                      | Load + health | Ask                                                                                                                                     | Build patch                                                                                                          | Agent plan                                                                                |
| ------------------------------------ | --------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Qwen2.5 Coder 1.5B Instruct Q4_K_M   | 1,117,320,768 B | match `cc324af0…`                                                            | `qwen2`, 28 layers, ctx 32768                   | ok (~25 s)    | ok — correct one-sentence answer, 27 tokens                                                                                             | proposal parsed as unified diff with the correct `a + b` line but no `+`/`-` markers; resolver rejected it correctly | plan parsed (6 steps, approved); action step hit the 90 s agent timeout at this CPU speed |
| DeepSeek R1 Distill Qwen 1.5B Q4_K_M | 1,117,321,312 B | match `f3bdf9cf…` (download resumed from `.part` after a dropped connection) | `qwen2` (Qwen-distilled), 28 layers, ctx 131072 | ok (~27 s)    | reasoning model: 128-token budget spent in `reasoning_content`, `content` empty — Zap now surfaces reasoning instead of an empty answer | not run (CPU budget)                                                                                                 | not run (CPU budget)                                                                      |
| Llama 3.2 3B Instruct Q4_K_M         | 2,019,377,696 B | see below                                                                    | see below                                       | see below     | see below                                                                                                                               | not run                                                                                                              | not run                                                                                   |
| Qwen2.5 Coder 3B / 7B Q4_K_M         | —               | not downloaded                                                               | —                                               | —             | —                                                                                                                                       | —                                                                                                                    | —                                                                                         |

## Bugs found by this test (all fixed)

1. **Guided runtime install always failed.** It queried
   `releases/latest`, which upstream now answers with a versioned
   announcement release (`v1.2.0`) carrying no binaries. The installer
   now scans recent releases and takes the first `b<build>` release with
   this platform's asset. Upstream also no longer publishes a macOS
   Intel asset, so Intel Macs now get manual-install guidance instead of
   an install button that could never succeed.
2. **Runtime archive extraction refused official tarballs.** They
   symlink `libllama-common.so -> libllama-common.so.1.2.0` etc.; the
   extractor refused every link entry. Internal relative links whose
   target resolves inside the install folder are now created (copy
   fallback where symlinks are unavailable, e.g. Windows without
   Developer Mode); escaping links are still refused.
3. **Instruct models were prompted raw.** `LlamaServerRuntime` used
   `POST /completion` with no chat template, so Qwen2.5-Coder continued
   the prompt instead of answering and copied the example patch
   literally. It now uses `POST /v1/chat/completions` (llama-server
   applies the model's own GGUF chat template), falling back to
   `/completion` only on 404/501 from very old servers.
4. **Reasoning models returned empty answers.** DeepSeek R1 distills
   put thinking in `reasoning_content`; when `content` is empty Zap now
   surfaces the reasoning instead of showing nothing.

## Honest limits

- Build/Agent quality at 1.5B is weak: the Qwen 1.5B Build proposal was
  a no-op hunk (correctly rejected), and the Agent plan step timed out
  at this container's token rate. These are model-size/CPU limits, not
  wiring failures — parsing, validation, and rejection all behaved.
  Larger coder models (3B/7B) remain untested here for RAM/CPU reasons.
- Only Linux x64 CPU was exercised. Windows/macOS runtime installs and
  the packaged Electron app remain unverified.
