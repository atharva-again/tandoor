#!/usr/bin/env python3
"""Mithi model adapter for the local voice-job runtime."""

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

from voice_http import HttpConfig, serve
from voice_jobs import InvalidJobInput, JobConfig

MODEL_DIR = Path(os.environ.get("TANDOOR_TTS_MODEL_DIR", "/opt/mithi"))
MODEL_REVISION = "1fc0dd68496a2483508ec764d310146c41ff90be"
MAX_TEXT_CHARS = 12_000
MAX_OUTPUT_BYTES = 48 * 1024 * 1024
VOICE = "ahana"

LANGUAGE_RANGES = (
    ("hi", 0x0900, 0x097F),  # Devanagari
    ("bn", 0x0980, 0x09FF),
    ("pa", 0x0A00, 0x0A7F),
    ("gu", 0x0A80, 0x0AFF),
    ("or", 0x0B00, 0x0B7F),
    ("ta", 0x0B80, 0x0BFF),
    ("te", 0x0C00, 0x0C7F),
    ("kn", 0x0C80, 0x0CFF),
    ("ml", 0x0D00, 0x0D7F),
)


def detect_language(text: str) -> str:
    counts = dict.fromkeys((code for code, _, _ in LANGUAGE_RANGES), 0)
    for char in text:
        point = ord(char)
        for code, start, end in LANGUAGE_RANGES:
            if start <= point <= end:
                counts[code] += 1
                break
    best = max(counts, key=counts.__getitem__)
    return best if counts[best] else "en"


def validate_input(body: bytes) -> None:
    text = body.decode("utf-8")
    if not text.strip() or len(text) > MAX_TEXT_CHARS:
        raise InvalidJobInput("The voice reply text is empty or too long.")


def load_inference() -> Callable[[bytes], bytes]:
    if not (MODEL_DIR / "run.py").is_file() or not (MODEL_DIR / "voices.safetensors").is_file():
        raise RuntimeError(f"The pinned Mithi model revision {MODEL_REVISION} is incomplete.")
    import torch

    torch.set_num_threads(2)
    sys.path.insert(0, str(MODEL_DIR))
    from run import Mithi

    model = Mithi(device="cpu")

    def synthesize(payload: bytes) -> bytes:
        text = payload.decode("utf-8")
        try:
            with tempfile.TemporaryDirectory(prefix="tandoor-tts-") as directory:
                wav = Path(directory) / "reply.wav"
                ogg = Path(directory) / "reply.ogg"
                audio = model.synthesize(text, lang=detect_language(text), voice=VOICE)
                model.save(audio, str(wav))
                subprocess.run(
                    ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", wav,
                     "-ac", "1", "-ar", "24000", "-c:a", "libopus", "-b:a", "32k",
                     "-application", "voip", ogg],
                    check=True, timeout=120, capture_output=True,
                )
                if ogg.stat().st_size > MAX_OUTPUT_BYTES:
                    raise ValueError("The generated voice reply is too large.")
                return ogg.read_bytes()
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError) as error:
            raise InvalidJobInput(str(error) or "The generated voice reply could not be encoded.") from error

    return synthesize


if __name__ == "__main__":
    serve(
        JobConfig(
            name="TTS",
            model="Mithi",
            database=Path(os.environ.get("TANDOOR_TTS_DATABASE", "/tandoor/tts-data/jobs.sqlite3")),
            max_pending=32,
            execution_timeout=300,
            retention_days=7,
        ),
        load_inference,
        HttpConfig(
            identities=Path(os.environ.get("TANDOOR_TTS_IDENTITY_DIR", "/tandoor/identities")),
            port=int(os.environ.get("TANDOOR_TTS_PORT", "8000")),
            max_handlers=48,
            max_input_bytes=MAX_TEXT_CHARS * 4,
            result_content_type="audio/ogg",
            validate_input=validate_input,
        ),
    )
