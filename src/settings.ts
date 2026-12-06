import { Schema } from "effect";

export const DEFAULT_MODEL = "small.en";
export const DEFAULT_LANGUAGE = "en";
export const MODELS_URL = "https://huggingface.co/ggerganov/whisper.cpp/tree/main";

export const Settings = Schema.Struct({
  autoSend: Schema.Boolean,
  liveDictation: Schema.Boolean,
  pushToTalk: Schema.Boolean,
  model: Schema.String,
  language: Schema.String,
});
export type Settings = typeof Settings.Type;

export const DEFAULT_SETTINGS: Settings = {
  autoSend: false,
  liveDictation: false,
  pushToTalk: false,
  model: DEFAULT_MODEL,
  language: DEFAULT_LANGUAGE,
};

// Any model from Hugging Face's whisper.cpp repo, named without its `ggml-` prefix and `.bin` suffix.
export const isModel = (value: string) => /^[\w.-]+$/.test(value) && !value.startsWith(".");

// An absolute path to a local .bin model file, as a pick in the Browse folder panel saves it. Pure string
// logic: this runs in the window sandbox, where there is no `process` to ask which OS form
// to expect, so both the Windows drive form and the POSIX form are accepted.
export const isModelPath = (value: string) =>
  value.endsWith(".bin") && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/"));

// What the Model setting accepts: a repo name or a local file path.
export const isModelSetting = (value: string) => isModel(value) || isModelPath(value);

export const isLanguage = (value: string) => /^(auto|[a-z]{2,3})$/.test(value);

export function resolveModel(value: unknown): string {
  if (value === undefined || value === "") return DEFAULT_MODEL;
  if (typeof value === "string" && isModelSetting(value)) return value;
  throw new Error(`Invalid model name "${value}"`);
}

export function resolveLanguage(value: unknown): string {
  if (value === undefined || value === "") return DEFAULT_LANGUAGE;
  if (typeof value === "string" && isLanguage(value)) return value;
  throw new Error(`Invalid language "${value}"`);
}
