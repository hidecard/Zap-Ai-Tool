# llama.cpp runtime

Zap starts one local `llama-server` process for the selected GGUF model. The adapter passes the model path as an argument (never through a shell), waits for `GET /health` to return HTTP 200, sends generation requests to `POST /v1/chat/completions` (llama-server applies the model's GGUF chat template; raw `POST /completion` is only a fallback for very old servers without the chat endpoint), and terminates the process during unload or model switching.

## One-click setup

Settings → One-click setup removes the manual first-run steps:

1. **Runtime.** Zap looks for `llama-server` in `LLAMA_SERVER_PATH`, then in the copy it installed under the per-user app-data `runtime/` folder, then on `PATH`, and shows which one it found. When none is found on Windows x64, Linux x64/arm64, or macOS arm64/x64, **Install llama-server** downloads the newest official CPU build from `ggml-org/llama.cpp` GitHub releases — scanning recent releases for the first `b<build>` that carries binaries, since the newest release can be a versioned announcement with none (`llama-b<build>-bin-win-cpu-x64.zip`, `...-ubuntu-x64.tar.gz`, `...-macos-arm64.tar.gz`; upstream no longer publishes macOS Intel), verifies the SHA-256 digest GitHub reports for the asset when present, and extracts it with path-traversal and symlink protection. The installer never executes the downloaded binary; it runs only when you select a model. CPU builds are chosen deliberately so the install works everywhere — CUDA/Vulkan/Metal-tuned builds remain a manual choice. On a platform with no known official prebuilt, Settings shows manual-install guidance instead of a broken button.
2. **Model.** The catalog lists Qwen2.5 Coder 1.5B/3B/7B, DeepSeek R1 Distill Qwen 1.5B, and Llama 3.2 3B (all Q4_K_M GGUF from their Hugging Face repositories), each marked fits/tight/too-large for the machine's RAM with the best fitting coder model flagged RECOMMENDED. Downloads show progress, can be cancelled and resumed from a `.part` file, check free disk space first, verify the source SHA-256 where one is published (the Qwen 7B entry has no verified checksum and is validated by GGUF header inspection), and never silently overwrite an existing model file.

Catalog entries for Qwen2.5 Coder 1.5B, DeepSeek R1 Distill Qwen 1.5B, and Llama 3.2 3B were verified with real files on 2026-12-17; see [model-compatibility.md](./model-compatibility.md). Qwen 3B/7B entries are not yet tested.

## Configuration

Install a compatible llama.cpp build (or use one-click setup above) and set `LLAMA_SERVER_PATH` when `llama-server` is not on `PATH`. `LLAMA_GPU_LAYERS` is optional; omit it for CPU inference. The default server is bound to `127.0.0.1:8090` and uses a 4096-token context. The adapter also supports custom settings through its TypeScript API.

Example:

```bash
export LLAMA_SERVER_PATH=/opt/llama.cpp/bin/llama-server
export LLAMA_GPU_LAYERS=0
npm run desktop
```

## Real GGUF smoke test

The opt-in integration test uses `LLAMA_SERVER_PATH` and `GGUF_MODEL_PATH` and is skipped when either variable is absent:

```bash
LLAMA_SERVER_PATH=/opt/llama.cpp/bin/llama-server \
GGUF_MODEL_PATH=/path/to/model.gguf \
npm test
```

The adapter was validated in this workspace with the public `tensorblock/tiny-llama3-test-GGUF` `tiny-llama3-test-Q2_K.gguf` fixture and a CPU `llama-server`: model loading succeeded, `/health` returned ready, and `/completion` returned a non-empty response. This is an adapter smoke test, not a quality benchmark.

## Checking a downloaded model before loading it

`npm run models:check -- <file.gguf> [...]` reads the GGUF header only (no weights are loaded) and reports the architecture, model family, quantization type, context length, layer count, and parameter count. It also exits non-zero for a file that is not GGUF or uses an unsupported GGUF version, so it works as a pre-flight check in a script.

```bash
npm run models:check -- ~/Downloads/qwen2.5-coder-7b-instruct-q4_k_m.gguf
# .../qwen2.5-coder-7b-instruct-q4_k_m.gguf: architecture=qwen2 family=Qwen \
#   name=Qwen2.5 Coder 7B Instruct quant=type 15 context=32768 layers=28 tensors=291 ggufVersion=3
```

`npm run models:check -- --settings <settings.json>` inspects every external model path Zap has remembered for that install.

## Model family compatibility matrix

The roadmap asks for Llama, DeepSeek, and Qwen models to be exercised before release. `src/gguf.ts` maps a file's architecture to the family Zap expects to support, so the matrix can be filled in for any models you have locally:

| Family   | GGUF architectures Zap recognizes                                          | Status in this repository                                                                                                                                               |
| -------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Llama    | `llama`, `gptneox`, `falcon`, `starcoder`, `starcoder2`, `baichuan`, `mpt` | Verified 2026-12-17: Llama 3.2 3B Instruct Q4_K_M loaded and answered correctly (Linux x64 CPU, b13404).                                                                |
| DeepSeek | `llama`, `deepseek2`                                                       | Verified 2026-12-17: DeepSeek R1 Distill Qwen 1.5B Q4_K_M (`qwen2` arch) loaded; reasoning output surfaced from `reasoning_content`. Native `deepseek2` files untested. |
| Qwen     | `llama`, `qwen2`, `qwen3`, `qwen2moe`                                      | Verified 2026-12-17: Qwen2.5 Coder 1.5B Instruct Q4_K_M Ask correct, Build proposal parsed/rejected safely, Agent plan parsed. Qwen 3B/7B untested.                     |

Verifying a row means: run `npm run models:check` on the file, load it through the model selector, and run the opt-in real-GGUF test with `LLAMA_SERVER_PATH` and `GGUF_MODEL_PATH`. A row can only be marked verified once a real file of that family has produced a completion on this machine.

## Hosted OpenAI-compatible providers

The local runtime is the default, but **Settings → Model provider → Hosted / OpenAI-compatible endpoint** swaps in `POST {baseUrl}/chat/completions` instead of `POST /completion`. The same completion options map onto `max_tokens`, `temperature`, `top_p`, and `stop`, and the prompt is sent as a single user message. Health is checked with `GET {baseUrl}/models`. Switching providers unloads the local `llama-server` process first.

Use it for a hosted provider or a local gateway (Ollama's OpenAI-compatible shim, LM Studio, vLLM). Because requests leave the machine, read the endpoint's retention policy before pointing it at private project code; see `docs/threat-model.md`.

## Choose a model from any folder

The desktop Settings panel has two model options:

- **Choose model folder** scans `.gguf` files in a directory such as `Models/`.
- **Add GGUF from Downloads / any folder** opens a file picker restricted to `.gguf` files. This is useful for models already downloaded elsewhere. Zap stores the selected absolute path in the local settings file, lists it alongside the model-folder entries, and sends the path directly to `llama-server` when selected.

If the original file is moved or deleted, it is ignored during the next scan and can be selected again from its new location.
