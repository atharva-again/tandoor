"""Sarvam Bulbul v4 Flash backend for the existing durable TTS service."""

import base64
import io
import json
import re
import wave
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from http.client import HTTPException
from pathlib import Path
from time import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from voice_jobs import InvalidJobInput, InvalidJobOutput

MODEL = "bulbul:v4-flash"
SPEAKER = "simran_enhi_companion"
SAMPLE_RATE = 24_000
KEY_FILE = Path("/run/secrets/tandoor-sarvam-api-key")
ENDPOINT = "https://api.sarvam.ai/text-to-speech"
MAX_CHARS = 2_500
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_PCM_BYTES = 96 * 1024 * 1024
SENTENCE_BOUNDARY = re.compile(r"""[.!?।॥]["'”’)\]]*\s+""")
SCRIPT_LANGUAGES = {
    0x0900: "hi-IN",  # Devanagari does not distinguish Hindi from Marathi.
    0x0980: "bn-IN",
    0x0A00: "pa-IN",
    0x0A80: "gu-IN",
    0x0B00: "od-IN",
    0x0B80: "ta-IN",
    0x0C00: "te-IN",
    0x0C80: "kn-IN",
    0x0D00: "ml-IN",
}


def language_code(text: str) -> str:
    counts = dict.fromkeys(SCRIPT_LANGUAGES, 0)
    for char in text:
        block = ord(char) & ~0x7F
        if block in counts:
            counts[block] += 1
    dominant = max(counts, key=counts.__getitem__)
    return SCRIPT_LANGUAGES[dominant] if counts[dominant] else "en-IN"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward the subscription key to a redirect target.
        return None


def chunks(text: str) -> Iterator[str]:
    remaining = text.strip()
    while len(remaining) > MAX_CHARS:
        window = remaining[:MAX_CHARS + 1]
        split = max((m.end() for m in SENTENCE_BOUNDARY.finditer(window)), default=0)
        if split <= MAX_CHARS // 2:
            split = max((m.start() for m in re.finditer(r"\s+", window)), default=0)
        if not 0 < split <= MAX_CHARS:
            split = MAX_CHARS
        yield remaining[:split].rstrip()
        remaining = remaining[split:].lstrip()
    if remaining:
        yield remaining


def load_sarvam() -> Callable[[str, Path, float], None]:
    key = KEY_FILE.read_text().strip()
    if not re.fullmatch(r"[\x21-\x7e]+", key):
        raise ValueError("The Sarvam TTS API key is missing or invalid.")
    opener = build_opener(NoRedirect())

    def request_audio(text: str, language: str, expires_at: float) -> list[bytes]:
        request = Request(ENDPOINT, method="POST", headers={
            "api-subscription-key": key,
            "Content-Type": "application/json",
        }, data=json.dumps({
            "text": text,
            "model": MODEL,
            "speaker": SPEAKER,
            "language_code": language,
            "speech_sample_rate": SAMPLE_RATE,
            "output_audio_codec": "wav",
            "enable_preprocessing": True,
        }).encode())
        remaining = expires_at - time()
        if remaining <= 0:
            raise InvalidJobOutput("The voice job expired before the next Sarvam request.")
        try:
            with opener.open(request, timeout=min(30, remaining)) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
        except HTTPError as error:
            # Do not return provider bodies, which can contain request data.
            with error:
                status = error.code
            if status == 400 or status == 422:
                raise InvalidJobInput(f"Sarvam TTS rejected the request (HTTP {status}).") from None
            raise InvalidJobOutput(f"Sarvam TTS did not complete the request (HTTP {status}).") from None
        except (HTTPException, OSError):
            raise InvalidJobOutput("Could not read the Sarvam TTS response.") from None
        if len(body) > MAX_RESPONSE_BYTES:
            raise InvalidJobOutput("Sarvam’s audio response is too large.")
        try:
            audios = json.loads(body)["audios"]
            if not isinstance(audios, list) or not audios:
                raise ValueError()
            return [base64.b64decode(audio, validate=True) for audio in audios]
        except (KeyError, TypeError, ValueError):
            raise InvalidJobOutput("Sarvam returned invalid audio.") from None

    def save(text: str, output: Path, expires_at: float) -> None:
        language = language_code(text)
        params = None
        size = 0
        with ExitStack() as files:
            target: wave.Wave_write | None = None
            for part in chunks(text):
                for audio in request_audio(part, language, expires_at):
                    try:
                        with wave.open(io.BytesIO(audio), "rb") as source:
                            fmt = (source.getnchannels(), source.getsampwidth(), source.getframerate())
                            if (params is not None and fmt != params) or not source.getnframes():
                                raise InvalidJobOutput("Sarvam returned empty or inconsistent audio.")
                            frames = source.readframes(source.getnframes())
                            if len(frames) != source.getnframes() * fmt[0] * fmt[1]:
                                raise InvalidJobOutput("Sarvam returned truncated audio.")
                            size += len(frames)
                            if size > MAX_PCM_BYTES:
                                raise InvalidJobOutput("The generated voice reply is too large.")
                            if target is None:
                                params = fmt
                                target = files.enter_context(wave.open(str(output), "wb"))
                                target.setnchannels(fmt[0])
                                target.setsampwidth(fmt[1])
                                target.setframerate(fmt[2])
                            target.writeframesraw(frames)
                    except (wave.Error, EOFError):
                        raise InvalidJobOutput("Sarvam returned invalid WAV audio.") from None
    return save
