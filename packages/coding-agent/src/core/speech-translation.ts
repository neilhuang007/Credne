// Spliced into the speech worker after its shared events and before backend startup.
export const SPEECH_TRANSLATION_SCRIPT = `
WHISPER_DIRECTORY, WHISPER_IMPORT, WHISPER_MODEL, WHISPER_TRANSLATION = range(16, 20)
WHISPER_RATE = 16000


def load_whisper(model_dir):
    model_dir = os.path.abspath(model_dir)

    def present(name):
        path = os.path.join(model_dir, name)
        return os.path.isfile(path) and os.path.getsize(path) > 0

    try:
        if not all(present(name) for name in ("model.bin", "config.json", "tokenizer.json")):
            return WHISPER_DIRECTORY, None
        if not (present("vocabulary.json") or present("vocabulary.txt")):
            return WHISPER_DIRECTORY, None
    except OSError:
        return WHISPER_DIRECTORY, None

    # local_files_only covers the model lookup, not 1.2.1's tokenizer fallback.
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        import av
        import numpy as np
        from faster_whisper import WhisperModel
        from faster_whisper.vad import get_vad_model
    except Exception:
        return WHISPER_IMPORT, None

    try:
        model = WhisperModel(model_dir, device="cpu", compute_type="int8", local_files_only=True)
        if not model.model.is_multilingual or model.feature_extractor.sampling_rate != WHISPER_RATE:
            return WHISPER_MODEL, None
        if model.feature_extractor.mel_filters.shape[0] != model.model.n_mels:
            return WHISPER_MODEL, None
        silero = get_vad_model()
    except FileNotFoundError:
        return WHISPER_DIRECTORY, None
    except RuntimeError as error:
        # faster-whisper wraps a missing ONNX Runtime import when loading Silero.
        return (WHISPER_IMPORT if isinstance(error.__cause__, ImportError) else WHISPER_MODEL), None
    except Exception:
        return WHISPER_MODEL, None
    return 0, (av, np, model, silero)


def record_whisper(runtime, hotwords, task, sd):
    from queue import Empty, Full, Queue

    if stop.is_set():
        return 0
    av, np, model, silero = runtime
    partial = ""
    next_preview = 0

    # PortAudio keeps recording during a decode. Bound its pending audio to about
    # 30 seconds, and fail rather than silently dropping words if it fills up.
    pending = Queue(maxsize=600)
    overrun = threading.Event()
    tail_captured = threading.Event()

    def record(data, frames, timing, status):
        if status:
            overrun.set()
            raise sd.CallbackAbort
        cutoff = stop_at
        keep = frames if cutoff is None else _frames_before_stop(frames, rate, timing, time.monotonic() - cutoff)
        try:
            if keep:
                pending.put_nowait(bytes(data[:keep * 4]))
        except Full:
            overrun.set()
            raise sd.CallbackAbort
        if keep < frames:
            tail_captured.set()
            raise sd.CallbackStop

    def process(data):
        pcm = np.frombuffer(data, dtype=np.float32)
        emit("level", level=min(1.0, float(np.sqrt(np.mean(pcm * pcm)))))
        frame = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format="flt", layout="mono")
        frame.sample_rate = rate
        feed(frame)

    def feed(frame):
        for output in resampler.resample(frame):
            # Older PyAV versions return [None] when flushing a passthrough stream.
            if output is not None:
                for region in regions.add(output.to_ndarray()[0]):
                    finish_region(region)

    def finish_region(region):
        nonlocal partial
        if cancelled.is_set():
            return
        # Finals replace the editor's partial. An empty decode must retract it too.
        if not _emit_whisper_text(model, region, hotwords, task) and partial:
            emit("partial", text="")
        partial = ""

    def preview():
        nonlocal next_preview, partial
        # Never queue decodes. Skip stale snapshots while draining buffered audio,
        # and give the stream a full interval after even a slow CPU decode.
        if (regions.voiced < 24 or regions.quiet or not pending.empty()
                or time.monotonic() < next_preview or stop.is_set()):
            return
        try:
            # With 1.2.1, multilingual=True detects the actual language on the
            # encoded window; supplying a seed language skips a second encoder pass.
            segments, _ = model.transcribe(
                np.concatenate(regions.region), language="en", multilingual=True, task=task,
                beam_size=1, best_of=1, temperature=0, without_timestamps=True,
                condition_on_previous_text=False, max_new_tokens=96, hotwords=hotwords or None,
            )
            text = " ".join(part for segment in segments if (part := segment.text.strip()))
        except Exception:
            # Previews are optional. Keep capturing and use the normal final decode.
            next_preview = float("inf")
            return
        next_preview = time.monotonic() + 0.8
        if text != partial and not stop.is_set():
            emit("partial", text=text)
            partial = text

    stage = WHISPER_TRANSLATION
    try:
        regions = _WhisperRegions(np, silero)
        stage = MICROPHONE
        rate = round(sd.query_devices(kind="input")["default_samplerate"])
        resampler = av.AudioResampler(format="flt", layout="mono", rate=WHISPER_RATE)
        if stop.is_set():
            return 0
        with sd.RawInputStream(
            samplerate=rate, dtype="float32", channels=1, blocksize=max(1, rate // 20), callback=record
        ) as audio:
            emit("ready")
            while not stop.is_set() and not overrun.is_set():
                try:
                    data = pending.get(timeout=0.05)
                except Empty:
                    if not audio.active and not stop.is_set() and not overrun.is_set():
                        return MICROPHONE
                    continue
                stage = WHISPER_TRANSLATION
                process(data)
                preview()
                stage = MICROPHONE
            if cancelled.is_set():
                return 0
            if stop.is_set() and not overrun.is_set():
                timeout = min(1.0, max(0.15, audio.latency + 0.15))
                if not tail_captured.wait(timeout) and not overrun.is_set():
                    return MICROPHONE
        if overrun.is_set():
            return OVERRUN

        # Closing the stream first makes the queue finite, including the audio
        # captured while Whisper was working on the previous region.
        stage = WHISPER_TRANSLATION
        while not pending.empty():
            if cancelled.is_set():
                return 0
            process(pending.get_nowait())
        if cancelled.is_set():
            return 0
        feed(None)
        for region in regions.finish():
            finish_region(region)
        return 0
    except Exception:
        return OVERRUN if overrun.is_set() else stage


def _frames_before_stop(frames, rate, timing, elapsed):
    duration = frames / rate
    age = timing.currentTime - timing.inputBufferAdcTime if timing.inputBufferAdcTime else duration
    if not math.isfinite(age) or age < duration:
        age = duration
    return min(frames, max(0, int((age - elapsed) * rate)))


class _WhisperRegions:
    # Silero v6 in faster-whisper 1.2.1 scores 512 samples with 64 samples of
    # left context. Carry its recurrent state between windows instead of
    # rescoring the same growing recording after each microphone callback.
    FRAME = 512
    CONTEXT = 64
    GAP = 18  # 576 ms
    PAD = 12  # Up to 384 ms at each edge
    LIMIT = WHISPER_RATE * 12 // FRAME

    def __init__(self, np, silero):
        from collections import deque

        self.np = np
        self.session = silero.session
        self.window = np.zeros((1, self.CONTEXT + self.FRAME), dtype=np.float32)
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros_like(self.h)
        self.preroll = deque(maxlen=self.PAD)
        self.pending = np.empty(0, dtype=np.float32)
        self.region = []
        self.active = False
        self.quiet = 0
        self.voiced = 0
        self.minimum_voiced = 3

    def add(self, samples):
        audio = self.np.concatenate((self.pending, samples))
        end = len(audio) - len(audio) % self.FRAME
        self.pending = audio[end:]
        for offset in range(0, end, self.FRAME):
            region = self._push(audio[offset:offset + self.FRAME])
            if region is not None:
                yield region

    def finish(self):
        if self.pending.size:
            region = self._push(self.pending)
            if region is not None:
                yield region
        region = self._take(len(self.region) - max(0, self.quiet - self.PAD))
        if region is not None:
            yield region

    def _push(self, samples):
        self.window[:, self.CONTEXT:] = 0
        self.window[:, self.CONTEXT:self.CONTEXT + len(samples)] = samples
        probability, self.h, self.c = self.session.run(None, {"input": self.window, "h": self.h, "c": self.c})
        self.window[:, :self.CONTEXT] = self.window[:, -self.CONTEXT:]
        probability = probability.item()
        if not self.active:
            if probability < 0.5:
                self.preroll.append(samples)
                return None
            self.active = True
            self.region.extend(self.preroll)
            self.preroll.clear()

        self.region.append(samples)
        if probability < 0.35:
            self.quiet += 1
        else:
            self.quiet = 0
            self.voiced += 1
        if self.quiet >= self.GAP:
            # Split a short pause at its midpoint so padding never overlaps.
            cut = len(self.region) - self.quiet + min(self.PAD, self.quiet // 2)
            self.preroll.extend(self.region[cut:])
            self.active = False
            return self._take(cut)
        if len(self.region) >= self.LIMIT:
            region = self._take(len(self.region))
            # This is a continuation, not a new speech onset. Keep even a short
            # voiced tail after the boundary so a final word is not discarded.
            self.minimum_voiced = 1
            return region
        return None

    def _take(self, end):
        region = self.np.concatenate(self.region[:end]) if self.voiced >= self.minimum_voiced else None
        self.region = []
        self.quiet = self.voiced = 0
        self.minimum_voiced = 3
        return region


def _emit_whisper_text(model, samples, hotwords, task):
    # A region starting in English may still switch languages mid-sentence.
    segments, info = model.transcribe(
        samples, language=None, task=task, multilingual=True,
        condition_on_previous_text=False, hotwords=hotwords or None,
    )
    parts = [(segment, text) for segment in segments if (text := segment.text.strip())]
    if not parts or cancelled.is_set():
        return False

    language = info.language if info.language_probability >= 0.5 else None
    # Whisper windows can contain a language switch with no detectable pause.
    # Use the translated segment boundaries to label the source speech, but cap
    # the extra CPU encoder passes and avoid inferring from tiny fragments.
    if len(parts) == 1 or len(parts) > 4:
        _emit_whisper_final(" ".join(text for _, text in parts), language)
        return True
    for segment, text in parts:
        if cancelled.is_set():
            return False
        begin = max(0, round(segment.start * WHISPER_RATE))
        end = min(len(samples), round(segment.end * WHISPER_RATE))
        segment_language = language
        if end - begin >= WHISPER_RATE * 4 // 5:
            detected, probability, _ = model.detect_language(audio=samples[begin:end])
            if probability >= 0.5:
                segment_language = detected
        _emit_whisper_final(text, segment_language)
    return True


def _emit_whisper_final(text, language):
    fields = {"language": language} if language else {}
    emit("final", text=text, **fields)
`;
