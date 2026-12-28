# Voice

A standalone Pi Roam plugin providing composer dictation, continuous Realtime Voice Mode, per-session voice & language sync, and per-answer Read Aloud across every Pi Roam transcript (Coding, Bots, and custom apps).

## Features

- **Composer-Native Voice (`composerPart`):**
  - Compact `[Dictate]` + `[Realtime Orb]` beside Send (`↑`) with a calm single-line live status/caption strip below the composer.
  - B1-hybrid live barge-in (instant worn-headset cut + speaker echo correlation & duck-confirm), live tool progress narration, early first-clause TTS streaming, and Screen Wake Lock on iOS Safari / macOS.
  - Stateful fractional `Pcm16kResampler` (48 kHz / 44.1 kHz → 16 kHz PCM16 with zero frame-boundary clicks).
- **Per-Session Voice & Language Sync (`SessionVoice`):**
  - SQLite-backed `session-voice` table storing per-session `voiceId` and `lang` (`auto`, `vi-VN`, `en-US`) with RBAC (editors sync cross-device; viewers can override locally).
  - Exports the `SessionVoiceSettings` component token (`work.voice.session-settings`) through `Components` so host apps (like `work.bots`) can embed per-session voice settings with zero cross-plugin imports.
- **Per-Answer Read Aloud (`AnswerFoot`):**
  - Adds a Read Aloud (`🔊` / Stop) button beside Copy on every finished answer using the shared playback AudioContext singleton, honoring the enclosing session's voice & language.
- **Cross-Plugin Live Phase Bridge:**
  - Exposes a frozen `globalThis.__piWorkVoiceState = { version: 1, getPhase(session) }` and dispatches `work.voice:phase` custom events so companion plugins (e.g. `work.bots` mascots) react to live voice state cleanly.
- **Worker Voice Prompt (`VoiceMode`):**
  - Non-lingering Chord hold (`linger: false`) activates concise spoken-style instructions (`VOICE_PROMPT`) strictly while Realtime Voice is running.

## Local Voice Setup (Optional)

Without local daemons, Voice automatically falls back to browser Web Speech & `speechSynthesis`. For low-latency local neural Vietnamese/English voice, run loopback OpenAI-compatible TTS/STT servers and configure `~/.pi/work-voice.json` (fallback order: `WORK_VOICE_CONFIG` → `WORK_BOTS_VOICE_CONFIG` → `~/.pi/work-voice.json` → `~/.pi/work-bots-voice.json`):

```json
{
  "tts": {
    "provider": "vieneu",
    "url": "http://127.0.0.1:18420",
    "model": "vieneu-v3-turbo",
    "defaultVoice": "Hải Đăng",
    "sampleRate": 24000
  },
  "stt": {
    "url": "http://127.0.0.1:18421",
    "model": "nativ-community/cohere-transcribe-2.0-8bit"
  }
}
```

Only loopback HTTP origins (`127.0.0.1`, `localhost`, `::1`) are allowed.

## Develop & Test

```sh
pi-roam plugin check .
bash scripts/test.sh
```
