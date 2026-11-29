import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, parse } from "node:path";
import { getSpeechConfiguration } from "./speech-configuration.ts";
import { SPEECH_TRANSLATION_SCRIPT } from "./speech-translation.ts";

type InputEvent = { type: "ready" } | { type: "level"; level: number } | { type: "partial"; text: string };
type EndEvent = { type: "end"; error?: string };
type WorkerEvent =
	| InputEvent
	| { type: "armed" }
	| { type: "done"; code: number }
	| { type: "final"; text: string; language?: string };

export type SpeechInputEvent =
	| InputEvent
	| EndEvent
	| { type: "final"; text: string }
	| { type: "translation" | "transcription"; text: string; language?: string };

type Task = "transcribe" | "translate";
type Recording = {
	onEvent: (event: SpeechInputEvent) => void;
	hotwords: string;
	task: Task;
	state: "waiting" | "opening" | "listening" | "stopping" | "canceled";
};
type Configuration = { python: string; backend: "whisper" | "vosk"; model: string };

const MAX_LINE_LENGTH = 64 * 1024;
const UNEXPECTED_EXIT = "Speech input ended unexpectedly. Check the selected Python interpreter, model and microphone.";
const WORKER_ERRORS: Readonly<Partial<Record<number, string>>> = {
	10: "CREDNE_VOSK_MODEL must point to an existing extracted Vosk model directory.",
	11: "Could not import vosk in the selected Python environment. Check your virtual environment or CREDNE_SPEECH_PYTHON.",
	12: "Could not load sounddevice or PortAudio in the selected Python environment. Check your virtual environment or CREDNE_SPEECH_PYTHON.",
	13: "Could not load the Vosk model. Set CREDNE_VOSK_MODEL to the extracted model directory, not the archive or its parent.",
	14: "Could not use the default microphone. Check your input device and allow microphone access for desktop apps.",
	15: "Vosk could not process audio. Check that your Vosk model supports the default microphone's sample rate.",
	16: "CREDNE_WHISPER_MODEL must point to a complete local faster-whisper model directory, including tokenizer.json.",
	17: "Could not load faster-whisper. Install faster-whisper==1.2.1 in the CREDNE_SPEECH_PYTHON environment.",
	18: "Could not load a multilingual Whisper model. Use a multilingual faster-whisper model, not an English-only model.",
	19: "Could not translate the recording. Check the multilingual model and Python environment.",
	20: "The microphone or speech decoder fell behind. Try a smaller model or a shorter recording.",
};

let worker: ReturnType<typeof spawnWorker> | undefined;

/** Preload the configured local CPU model, without requesting access to an input device. */
export function warmSpeechInput(): void {
	try {
		const configuration = configuredModel();
		if (configuration && !worker?.busy()) getWorker(configuration);
	} catch {
		// Preload is optional. Report configuration/load failures only when recording is requested.
	}
}

/** Release the shared model and close any microphone stream. */
export function disposeSpeechInput(): void {
	worker?.close();
}

/** Dictate through a local multilingual Whisper model or an explicitly configured single-language Vosk model. */
export function startSpeechInput(
	onEvent: (event: SpeechInputEvent) => void,
	hotwords: string,
	task: Task,
): { stop(): void; dispose(): void } {
	const configuration = configuredModel();
	if (!configuration) {
		throw new Error(
			"Use /dictate to set up local speech, or configure CREDNE_WHISPER_MODEL or CREDNE_VOSK_MODEL manually.",
		);
	}
	if (configuration.backend === "vosk" && task === "translate") {
		throw new Error(
			"Translating dictation requires CREDNE_WHISPER_MODEL. Use /translate cancel for Vosk transcription.",
		);
	}
	return getWorker(configuration).start({ onEvent, hotwords, task, state: "waiting" });
}

function configuredModel(): Configuration | undefined {
	const { whisper, vosk, python } = getSpeechConfiguration();
	const model = whisper || vosk;
	if (!model) return undefined;
	if (!isAbsolute(model) || (process.platform === "win32" && parse(model).root.length === 1)) {
		throw new Error(
			`Set ${whisper ? "CREDNE_WHISPER_MODEL" : "CREDNE_VOSK_MODEL"} to an absolute model directory path.`,
		);
	}
	return { python, backend: whisper ? "whisper" : "vosk", model };
}

function getWorker(configuration: Configuration) {
	const { python, backend, model } = configuration;
	const key = JSON.stringify([python, backend, model]);
	if (key !== worker?.key) {
		if (worker?.busy()) throw new Error("Speech input is already in use.");
		worker?.close();
		worker = spawnWorker(configuration, key);
	}
	return worker;
}

function spawnWorker({ python, backend, model }: Configuration, key: string) {
	const child = spawn(python, ["-I", "-B", "-X", "utf8", "-c", WORKER_SCRIPT, backend, model], {
		cwd: homedir(),
		env: { ...process.env, HF_HUB_OFFLINE: "1" },
		windowsHide: true,
		stdio: ["pipe", "pipe", "ignore"],
	});
	// Node creates net.Socket instances for piped child stdio. An idle model must not keep the CLI alive.
	(child.stdin as Socket).unref();
	(child.stdout as Socket).unref();
	child.unref();
	let armed = false;
	let closed = false;
	let active: Recording | undefined;
	let waiting: Recording | undefined;
	let output = "";
	let timer: NodeJS.Timeout;
	const readyTimeout = backend === "whisper" ? 120_000 : 60_000;
	const readyError = "Speech input did not become ready in time. Check your model and microphone.";
	deadline(readyTimeout, readyError);

	function deadline(ms: number, error: string): void {
		clearTimeout(timer);
		timer = setTimeout(() => close(error), ms).unref();
	}

	function close(error?: string): void {
		if (closed) return;
		closed = true;
		worker = undefined;
		clearTimeout(timer);
		process.off("exit", onExit);
		child.stdin.destroy();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		child.stdout.destroy();
		if (error) {
			if (active && active.state !== "canceled") active.onEvent({ type: "end", error });
			waiting?.onEvent({ type: "end", error });
		}
		active = waiting = undefined;
	}

	function onExit(): void {
		close();
	}

	function grant(): void {
		if (closed || !armed || active || !waiting) return;
		active = waiting;
		waiting = undefined;
		active.state = "opening";
		deadline(readyTimeout, readyError);
		child.stdin.write(
			`${JSON.stringify({ record: true, hotwords: backend === "whisper" ? active.hotwords : "", task: active.task })}\n`,
		);
	}

	function waitForFlush(): void {
		deadline(backend === "whisper" ? 120_000 : 5000, "Speech input did not finish processing in time.");
	}

	function start(recording: Recording) {
		if (waiting || (active && active.state !== "stopping" && active.state !== "canceled")) {
			throw new Error("Speech input is already in use.");
		}
		waiting = recording;
		child.ref();
		grant();
		function releaseWaiting(): void {
			waiting = undefined;
			if (!active || active.state === "canceled") child.unref();
		}
		return {
			stop(): void {
				if (closed) return;
				if (waiting === recording) {
					releaseWaiting();
					recording.onEvent({ type: "end" });
				} else if (active === recording && recording.state !== "stopping" && recording.state !== "canceled") {
					recording.state = "stopping";
					waitForFlush();
					child.stdin.write('"stop"\n');
				}
			},
			dispose(): void {
				if (closed) return;
				if (waiting === recording) releaseWaiting();
				else if (active === recording && recording.state !== "canceled") {
					recording.state = "canceled";
					deadline(5000, "Speech input did not cancel in time. Try recording again.");
					child.stdin.write('"cancel"\n');
					if (!waiting) child.unref();
				}
			},
		};
	}

	function receive(event: WorkerEvent): void {
		if (event.type === "armed") {
			armed = true;
			clearTimeout(timer);
			grant();
			return;
		}
		const recording = active;
		if (!recording) {
			close("Speech input returned an unexpected response.");
			return;
		}
		if (event.type === "done") {
			// The worker has closed the stream. Only now may a queued recording acquire it.
			active = undefined;
			clearTimeout(timer);
			if (!waiting) child.unref();
			if (recording.state !== "canceled") {
				const error =
					event.code === 0 && recording.state === "stopping"
						? undefined
						: (WORKER_ERRORS[event.code] ?? UNEXPECTED_EXIT);
				recording.onEvent(error ? { type: "end", error } : { type: "end" });
			}
			grant();
		} else if (event.type === "ready") {
			if (recording.state === "opening") {
				recording.state = "listening";
				clearTimeout(timer);
				recording.onEvent(event);
			}
		} else if (recording.state === "listening" || (recording.state === "stopping" && event.type === "final")) {
			if (recording.state === "stopping") waitForFlush();
			recording.onEvent(
				backend === "whisper" && event.type === "final"
					? { ...event, type: recording.task === "transcribe" ? "transcription" : "translation" }
					: event,
			);
		}
	}

	process.once("exit", onExit);
	child.stdin.on("error", () => close("Could not send commands to speech input."));
	child.stdout.on("error", () => close("Could not read the speech input response."));
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
		let newline = output.indexOf("\n");
		while (!closed && newline !== -1) {
			const event = newline <= MAX_LINE_LENGTH ? parseWorkerEvent(output.slice(0, newline)) : undefined;
			if (!event) return close("Speech input returned an invalid response.");
			output = output.slice(newline + 1);
			receive(event);
			newline = output.indexOf("\n");
		}
		if (output.length > MAX_LINE_LENGTH) close("Speech input returned an oversized response.");
	});
	child.on("error", () => close("Could not run Python for speech input. Check PATH or CREDNE_SPEECH_PYTHON."));
	child.on("close", (code) =>
		close(output ? "Speech input returned an incomplete response." : (WORKER_ERRORS[code ?? -1] ?? UNEXPECTED_EXIT)),
	);
	return { key, start, close, busy: () => Boolean(active || waiting) };
}

function parseWorkerEvent(line: string): WorkerEvent | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
	switch (value.type) {
		case "armed":
		case "ready":
			return { type: value.type };
		case "done":
			return "code" in value && typeof value.code === "number" ? { type: "done", code: value.code } : undefined;
		case "level":
			if ("level" in value && typeof value.level === "number" && value.level >= 0 && value.level <= 1) {
				return { type: "level", level: value.level };
			}
			return undefined;
		case "partial":
		case "final":
			if ("text" in value && typeof value.text === "string") {
				const text = value.text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ");
				if (value.type === "final" && "language" in value) {
					if (typeof value.language !== "string" || !/^[a-z]{2,3}$/.test(value.language)) return undefined;
					return { type: "final", text, language: value.language };
				}
				return { type: value.type, text };
			}
			return undefined;
		default:
			return undefined;
	}
}

// Only fixed Python source is passed to -c. The local model path is a separate argument.
const WORKER_SCRIPT = `
import json
import math
import os
import sys
import threading
import time
from queue import Queue

MODEL_DIRECTORY, VOSK, SOUNDDEVICE, MODEL, MICROPHONE, RECOGNITION = range(10, 16)
OVERRUN = 20
requests = Queue(maxsize=1)
idle = threading.Event()
stop = threading.Event()
cancelled = threading.Event()
stop_at = None

def command_lines():
    if os.name != "nt":
        yield from sys.stdin.buffer
        return

    # A blocking read on the Windows stdin pipe can deadlock native DLL imports
    # (notably NumPy). Block only while the model is idle, never while loading
    # or recording. Peek also detects a disconnected parent during those phases.
    import msvcrt
    from _winapi import PeekNamedPipe
    handle = msvcrt.get_osfhandle(0)
    pending = b""
    while True:
        if not idle.is_set() and not PeekNamedPipe(handle)[0]:
            idle.wait(0.01)
            continue
        data = os.read(0, 8192)
        if not data:
            return
        *lines, pending = (pending + data).split(b"\\n")
        yield from lines

def watch_parent():
    global stop_at
    try:
        for line in command_lines():
            command = json.loads(line)
            if isinstance(command, dict) and command["record"]:
                # Node sends the next grant only after receiving the previous done.
                idle.clear()
                stop.clear()
                cancelled.clear()
                stop_at = None
                requests.put_nowait(command)
            elif command in ("stop", "cancel"):
                if command == "cancel":
                    cancelled.set()
                if not stop.is_set():
                    stop_at = time.monotonic()
                    stop.set()
            else:
                return
    finally:
        # EOF means Node is gone, even if a native decoder or PortAudio is blocked.
        os._exit(0)

def emit(event, **fields):
    print(json.dumps({"type": event, **fields}), flush=True)

def load_vosk(model_dir):
    if not os.path.isdir(model_dir):
        return MODEL_DIRECTORY, None
    try:
        from vosk import KaldiRecognizer, Model
    except Exception:
        return VOSK, None
    try:
        return 0, (KaldiRecognizer, Model(model_path=model_dir))
    except Exception:
        return MODEL, None

def record_vosk(runtime, hotwords, task, sd):
    KaldiRecognizer, model = runtime
    stage = MICROPHONE
    try:
        rate = int(sd.query_devices(kind="input")["default_samplerate"])
        stage = RECOGNITION
        recognizer = KaldiRecognizer(model, rate)
        if stop.is_set():
            return 0
        stage = MICROPHONE
        frames = max(1, rate // 10)
        previous = ""
        with sd.RawInputStream(samplerate=rate, dtype="int16", channels=1) as audio:
            emit("ready")
            while not stop.is_set():
                stage = MICROPHONE
                data, overflow = audio.read(frames)
                if overflow:
                    return OVERRUN
                stage = RECOGNITION
                pcm = bytes(data)
                samples = memoryview(pcm).cast("h")
                rms = math.sqrt(sum(sample * sample for sample in samples) / len(samples))
                emit("level", level=rms / 32768)
                if recognizer.AcceptWaveform(pcm):
                    text = json.loads(recognizer.Result())["text"]
                    if text:
                        emit("final", text=text)
                    elif previous:
                        emit("partial", text="")
                    previous = ""
                else:
                    text = json.loads(recognizer.PartialResult())["partial"]
                    if text != previous:
                        emit("partial", text=text)
                        previous = text
            stage = MICROPHONE
        if not cancelled.is_set():
            stage = RECOGNITION
            text = json.loads(recognizer.FinalResult())["text"]
            if text:
                emit("final", text=text)
        return 0
    except Exception:
        return stage

${SPEECH_TRANSLATION_SCRIPT}

sd = None

def record_grant(record, runtime, request):
    global sd
    if stop.is_set():
        return 0
    try:
        # sounddevice initializes PortAudio on first import. Reinitialize on later
        # grants so a plugged-in or changed default microphone is discovered.
        if sd is None:
            import sounddevice as sd
        else:
            sd._initialize()
    except Exception:
        return SOUNDDEVICE
    try:
        return 0 if stop.is_set() else record(runtime, request["hotwords"], request["task"], sd)
    finally:
        try:
            sd._terminate()
        except Exception:
            # The device table may still be live. Retry with a fresh worker.
            os._exit(SOUNDDEVICE)

def serve():
    threading.Thread(target=watch_parent, daemon=True).start()
    load, record = (load_whisper, record_whisper) if sys.argv[1] == "whisper" else (load_vosk, record_vosk)
    code, runtime = load(sys.argv[2])
    if code:
        return code
    idle.set()
    emit("armed")
    while True:
        request = requests.get()
        code = record_grant(record, runtime, request)
        del request
        idle.set()
        emit("done", code=code)

# The daemon may be blocked in stdin's buffered reader at interpreter shutdown.
os._exit(serve())
`;
