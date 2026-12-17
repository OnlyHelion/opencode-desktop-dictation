// The coding-term hint module for the gui halves, ported from src/hints.ts.
// Without the hints Parakeet spells what it hears ("Oxlant", "cubectal",
// "Vittist"); the flags and the vocab ranking are measured on the real
// engine. The fs-writing half of the old hintArgs retires with the sandbox
// (no fs in a Psychoscript half): the app half reads tokens.txt and writes
// the two files through the Process service, using the paths this module
// hands out. Pure module, seam-1 tested in test/gui-hints.test.ts.

// Coding terms the engine is nudged towards. Leave out everyday words (React,
// Rust, commit): the model already gets those right, and a hint can only pull
// other words towards them. "PostgreSQL" is out because it turned "Postgres
// query" into "PostgreSQL".
const HINT_WORDS = [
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

// Bonus per matched token, measured on the real engine: coding terms improve
// up to 2.5 and plain speech is unchanged. At 3 a word next to a hint went
// missing and at 5 a transcript was cut off halfway, so do not raise it
// untested.
const HINT_SCORE = 2.5;

// The engine splits hints into model tokens with a sentencepiece vocabulary,
// which the bundle does not ship. tokens.txt ("<token> <id>" per line) holds
// the same pieces, and ranking them by id is what sentencepiece BPE scores
// are. Port verbatim from src/hints.ts.
//
// The stages are separate pure functions so gui/chunked.js can drive them in
// bounded slices with yields between (the 2026-12-17 round died in the
// unbounded vocab build): bpeLines splits AND filters, bpeRankLine is the
// per-line rank (the negated line index - an O(n) map, not a sort; the
// engine orders by the score at load), and bpeVocab is the whole-input
// composition the seam-1 pins.
/**
 * The vocab lines: split on \r?\n, empty lines dropped.
 * @param {string} tokens
 * @returns {string[]}
 */
function bpeLines(tokens) {
  return tokens.split(/\r?\n/).filter((line) => line !== "");
}

/**
 * One ranked vocab line: the token (everything before its last space) with
 * the negated line index as the engine's score.
 * @param {string} line
 * @param {number} id the line's index in the filtered list
 * @returns {string}
 */
function bpeRankLine(line, id) {
  return `${line.slice(0, line.lastIndexOf(" "))}\t${-id}\n`;
}

/**
 * @param {string} tokens
 * @returns {string}
 */
function bpeVocab(tokens) {
  return bpeLines(tokens).map(bpeRankLine).join("");
}

/**
 * The engine flags that use the two hint files, in the shape the real engine
 * verified. Both engine binaries take the same flags and read the files
 * while loading.
 * @param {string} vocabPath
 * @param {string} wordsPath
 * @returns {string[]}
 */
function hintFlagArgs(vocabPath, wordsPath) {
  return [
    "--decoding-method=modified_beam_search",
    "--modeling-unit=bpe",
    `--bpe-vocab=${vocabPath}`,
    `--hotwords-file=${wordsPath}`,
    `--hotwords-score=${HINT_SCORE}`,
  ];
}

module.exports = { HINT_WORDS, HINT_SCORE, bpeLines, bpeRankLine, bpeVocab, hintFlagArgs };
