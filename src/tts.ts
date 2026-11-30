// Text-to-speech providers besides the OS voice: piper (local neural TTS) and OpenAI-compatible HTTP /v1/audio/speech.
// Selected by voice prefix ("piper", "piper:/m.onnx", "openai:nova", "system:Linh") or AGENTCUT_TTS_PROVIDER.
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, extname, join } from "node:path";
import { EditError, ORT_ENV } from "./model.ts";
import { run } from "./proc.ts";
import { createFile } from "./safe-write.ts";

export const PROVIDERS = ["system", "piper", "openai"] as const;
export type Provider = (typeof PROVIDERS)[number];
type Env = Record<string, string | undefined>;
const NORMAL_WPM = 175; // `rate` is words/min like macOS say; other engines get a speed factor relative to this
export const OPENAI_VOICES = ["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"];

/** Is `f` an executable file? A lookup only: it is never started. */
export function isExecutable(f: string): boolean {
  try { accessSync(f, constants.X_OK); return statSync(f).isFile(); } catch { return false; }
}

/** Is `bin` an executable file on PATH? A lookup only: the binary is never started. On Windows, the names a spawn without a shell resolves: bin as given when it has an extension, else bin.com and bin.exe. */
export function has(bin: string): boolean {
  const exts = process.platform === "win32" ? (extname(bin) ? ["", ".com", ".exe"] : [".com", ".exe"]) : [""];
  return (process.env.PATH || "").split(delimiter).some((dir) => dir && exts.some((e) => isExecutable(join(dir, bin + e))));
}

export function pickProvider(voice?: string, env: Env = process.env): { provider: Provider; voice?: string } {
  const m = /^(system|piper|openai)(?::(.*))?$/s.exec(voice ?? "");
  if (m) return { provider: m[1] as Provider, voice: m[2] || undefined };
  const d = env.AGENTCUT_TTS_PROVIDER || "system";
  if (!(PROVIDERS as readonly string[]).includes(d)) throw new EditError(`unknown TTS provider '${d}' in AGENTCUT_TTS_PROVIDER`, "bad_voice", `providers: ${PROVIDERS.join(", ")}`);
  return { provider: d as Provider, voice };
}

/** Speech endpoint: AGENTCUT_TTS_URL (base like http://host/v1 or the full .../audio/speech), or OpenAI when only a key is set. */
export function speechUrl(env: Env = process.env): string | null {
  const u = env.AGENTCUT_TTS_URL?.replace(/\/+$/, "");
  if (!u) return env.AGENTCUT_TTS_KEY ? "https://api.openai.com/v1/audio/speech" : null;
  return u.endsWith("/audio/speech") ? u : u.endsWith("/v1") ? `${u}/audio/speech` : `${u}/v1/audio/speech`;
}

export function speechBody(text: string, voice?: string, rate?: number, env: Env = process.env) {
  return {
    model: env.AGENTCUT_TTS_MODEL || "tts-1", input: text, voice: voice || env.AGENTCUT_TTS_VOICE || "alloy", response_format: "wav",
    ...(rate ? { speed: +Math.min(4, Math.max(0.25, rate / NORMAL_WPM)).toFixed(3) } : {}),
  };
}

/** POST via built-in fetch. The key travels only in the Authorization header, never argv or logs. Returns the audio path. */
export async function httpSpeech(text: string, dir: string, voice?: string, rate?: number, env: Env = process.env, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const url = speechUrl(env);
  if (!url) throw new EditError("HTTP TTS is not configured", "missing_dependency", "set AGENTCUT_TTS_URL (OpenAI-compatible base, e.g. http://localhost:8880/v1) and/or AGENTCUT_TTS_KEY; optional AGENTCUT_TTS_MODEL, AGENTCUT_TTS_VOICE");
  const key = env.AGENTCUT_TTS_KEY;
  if (key && /[\r\n\0]/.test(key)) throw new EditError("AGENTCUT_TTS_KEY must not contain newline or NUL characters", "tts_failed", "set AGENTCUT_TTS_KEY to a single-line API key");
  const out = join(dir, "tts-http.wav");
  const ctl = new AbortController(), stop = () => ctl.abort(signal?.reason);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, 300_000);
  timer.unref?.();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(speechBody(text, voice, rate, env)),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new EditError(`HTTP TTS failed (${res.status} from ${url}): ${detail}`, "tts_failed", "check AGENTCUT_TTS_URL / AGENTCUT_TTS_KEY / model / voice");
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    signal?.throwIfAborted();
    createFile(out, bytes);
    return out;
  } catch (e: any) {
    if (signal?.aborted) throw signal.reason;
    if (e instanceof EditError) throw e;
    const detail = timedOut ? "request timed out after 300 s" : String(e?.message ?? e).slice(0, 300);
    throw new EditError(`HTTP TTS failed (no response from ${url}): ${detail}`, "tts_failed", "check AGENTCUT_TTS_URL / AGENTCUT_TTS_KEY / model / voice");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** piper reads text on stdin and writes a WAV. voice = a model .onnx path, else AGENTCUT_PIPER_MODEL. */
export async function piperSpeech(text: string, dir: string, voice?: string, rate?: number, env: Env = process.env, signal?: AbortSignal): Promise<string> {
  const model = voice || env.AGENTCUT_PIPER_MODEL;
  if (!model || !existsSync(model)) throw new EditError(`piper model ${model ? `'${model}' not found` : "not set"}`, "missing_dependency", "set AGENTCUT_PIPER_MODEL=/path/voice.onnx (with its .onnx.json) or use voice 'piper:/path/voice.onnx'");
  if (!has("piper")) throw new EditError("piper not installed", "missing_dependency", "install piper (`pip install piper-tts` or a release binary) and put `piper` on PATH");
  const out = join(dir, "tts-piper.wav");
  const r = await run("piper", ["--model", model, "--output_file", out, ...(rate ? ["--length_scale", (NORMAL_WPM / rate).toFixed(3)] : [])], { input: Buffer.from(text), signal, env: { ...process.env, ...ORT_ENV } });
  if (r.status !== 0 || !existsSync(out)) throw new EditError(`piper failed: ${r.stderr.slice(0, 300)}`, "tts_failed");
  return out;
}

const piperLang = (model: string) => { try { return JSON.parse(readFileSync(`${model}.json`, "utf8")).language?.code ?? "unknown"; } catch { return "unknown"; } };

/** Providers usable right now (no secrets: only whether a key is set) and their voices. */
export function providerInfo(env: Env = process.env) {
  const model = env.AGENTCUT_PIPER_MODEL, url = speechUrl(env);
  const piperOk = !!model && existsSync(model) && has("piper"), httpOk = !!url;
  return {
    providers: [
      { name: "piper", available: piperOk, ...(piperOk ? { model } : { hint: "needs `piper` on PATH + AGENTCUT_PIPER_MODEL=/path/voice.onnx" }) },
      { name: "openai", available: httpOk, ...(httpOk ? { url, model: env.AGENTCUT_TTS_MODEL || "tts-1", key: env.AGENTCUT_TTS_KEY ? "set" : "unset" } : { hint: "set AGENTCUT_TTS_URL (OpenAI-compatible) and/or AGENTCUT_TTS_KEY" }) },
    ],
    voices: [
      ...(piperOk ? [{ name: "piper", provider: "piper", full_name: basename(model!), lang: piperLang(model!), sample: "piper local model" }] : []),
      ...(httpOk ? OPENAI_VOICES.map((v) => ({ name: `openai:${v}`, provider: "openai", lang: "multi", sample: "OpenAI-compatible /audio/speech (server may offer other voices)" })) : []),
    ],
  };
}
