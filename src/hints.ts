import fs from "node:fs";
import path from "node:path";

// Coding terms the engine is nudged towards. Without them Parakeet spells what
// it hears: "Oxlant", "cubectal", "Vittist". Leave out everyday words (React,
// Rust, commit): the model already gets those right, and a hint can only pull
// other words towards them. "PostgreSQL" is out because it turned "Postgres
// query" into "PostgreSQL".
export const HINT_WORDS = [
  "Vite",
  "Vitest",
  "oxlint",
  "ESLint",
  "regex",
  "npm",
  "pnpm",
  "webpack",
  "Next.js",
  "Node.js",
  "JSON",
  "YAML",
  "TypeScript",
  "JavaScript",
  "GraphQL",
  "Zod",
  "tRPC",
  "Prisma",
  "enum",
  "async",
  "Postgres",
  "SQLite",
  "Redis",
  "Dockerfile",
  "Kubernetes",
  "kubectl",
  "Terraform",
  "Nginx",
  "WebSocket",
  "webhook",
  "middleware",
  "OAuth",
  "JWT",
  "localhost",
  "CLI",
  "API",
  "README",
  "GitHub",
  "GitLab",
  "OpenCode",
  "refactor",
  "rebase",
  "PyTorch",
  "NumPy",
  "FastAPI",
];

// Bonus per matched token, measured on the real engine: coding terms improve up
// to 2.5 and plain speech is unchanged. At 3 a word next to a hint went missing
// and at 5 a transcript was cut off halfway, so do not raise it untested.
const HINT_SCORE = 2.5;

// The engine splits hints into model tokens with a sentencepiece vocabulary,
// which the bundle does not ship. tokens.txt ("<token> <id>" per line) holds the
// same pieces, and ranking them by id is what sentencepiece BPE scores are.
export function bpeVocab(tokens: string): string {
  return tokens
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line, id) => `${line.slice(0, line.lastIndexOf(" "))}\t${-id}\n`)
    .join("");
}

// Writes the hint files into `dir` and returns the engine flags that use them.
// Both engine binaries take the same flags and read the files while loading.
// Hints are an extra: if the files cannot be written, dictation runs without.
export function hintArgs(dir: string, tokensFile: string): string[] {
  const vocab = path.join(dir, "bpe.vocab");
  const words = path.join(dir, "hints.txt");
  try {
    fs.writeFileSync(vocab, bpeVocab(fs.readFileSync(tokensFile, "utf8")));
    fs.writeFileSync(words, `${HINT_WORDS.join("\n")}\n`);
  } catch {
    return [];
  }
  return [
    "--decoding-method=modified_beam_search",
    "--modeling-unit=bpe",
    `--bpe-vocab=${vocab}`,
    `--hotwords-file=${words}`,
    `--hotwords-score=${HINT_SCORE}`,
  ];
}
