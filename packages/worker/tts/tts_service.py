#!/usr/bin/env python3
"""Durable Sarvam voice replies, encoded for Telegram."""

import os
import subprocess
import tempfile
from pathlib import Path
from typing import Callable

from sarvam import MODEL, load_sarvam
from voice_http import HttpConfig, serve
from voice_jobs import InvalidJobInput, InvalidJobOutput, JobConfig, Submission

MAX_TEXT_CHARS = 12_000
MAX_OUTPUT_BYTES = 48 * 1024 * 1024


def validate_input(body: bytes) -> None:
    text = body.decode("utf-8")
    if not text.strip() or len(text) > MAX_TEXT_CHARS:
        raise InvalidJobInput("The voice reply text is empty or too long.")


def load_inference() -> Callable[[Submission], bytes]:
    save = load_sarvam()

    def synthesize(job: Submission) -> bytes:
        if not job.expires_at:
            raise InvalidJobInput("A deadline is required for hosted voice synthesis.")
        text = job.payload.decode("utf-8")
        try:
            with tempfile.TemporaryDirectory(prefix="tandoor-tts-") as directory:
                wav = Path(directory) / "reply.wav"
                ogg = Path(directory) / "reply.ogg"
                save(text, wav, job.expires_at)
                subprocess.run(
                    ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", wav,
                     "-ac", "1", "-ar", "24000", "-c:a", "libopus", "-b:a", "32k",
                     "-application", "voip", ogg],
                    check=True, timeout=120, capture_output=True,
                )
                if ogg.stat().st_size > MAX_OUTPUT_BYTES:
                    raise InvalidJobOutput("The generated voice reply is too large.")
                return ogg.read_bytes()
        except (subprocess.SubprocessError, OSError):
            raise InvalidJobOutput("The generated voice reply could not be encoded.") from None

    return synthesize


if __name__ == "__main__":
    serve(
        JobConfig(
            name="TTS",
            model=MODEL,
            # Never admit queued jobs from the legacy offline store.
            database=Path("/tandoor/tts-data/jobs-sarvam.sqlite3"),
            max_pending=32,
            execution_timeout=300,
            retention_days=7,
            replay_inference=False,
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
