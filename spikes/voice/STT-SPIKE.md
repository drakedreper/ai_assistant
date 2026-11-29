# Speech-to-text on the RTX 5070 Ti (spike, 29 Nov 2026)

Measured on the owner's PC with Docker Desktop 29.8.2 while three Unity editors kept the GPU at 100%. Full record: stt-spike-2026-11-29.json.

| | |
|---|---|
| Image | ghcr.io/speaches-ai/speaches:0.8.3-cuda-12.6.3 |
| Pinned digest | `ghcr.io/speaches-ai/speaches@sha256:c0da392c37e76a01ba479239b43124c67baf8913ae0f491071d6ac544641dad7` |
| Default model | Systran/faster-distil-whisper-small.en (large-v3 also downloaded) |
| API | POST http://127.0.0.1:8770/v1/audio/transcriptions (multipart: file, model, language=en, response_format=json) -> {text} |
| Warm latency | about 0.5 s (small.en), about 1.0 s (large-v3) for 1 to 1.7 s clips |
| First call | about 37 s once (GPU code compile), then 3.6 to 4.7 s after restarts thanks to the speaches-cuda-cache volume |
| GPU memory | +0.74 GB (small.en), +2.3 GB (large-v3) |
| ZONOS3 | not running at the time (container exited); combined memory not measured |

## Run

```
docker start stt-speaches
```

Created as: ``docker run -d --name stt-speaches --gpus all -p 127.0.0.1:8770:8000 -v speaches-hf-cache:/home/ubuntu/.cache/huggingface/hub -v speaches-cuda-cache:/home/ubuntu/.nv ghcr.io/speaches-ai/speaches@sha256:c0da392c37e76a01ba479239b43124c67baf8913ae0f491071d6ac544641dad7``

## Rules for the voice builder

- Never call DELETE /api/ps/{model}: it hangs the server until a restart. Let WHISPER__TTL unload it.
- Bind to 127.0.0.1 only (already so). The daemon reaches it through loopbackUrl().
- Score transcripts ignoring case, punctuation and filler sounds.
- Fallbacks: large-v3 on the same image; CPU mode; a whisper.cpp CUDA 12.8 build to avoid the one-time compile.
