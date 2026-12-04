#!/usr/bin/env node
/**
 * Records which MPS build each development build (9999.9) of an MPS library
 * was compiled against. Run after fetch-versions.mjs, before fetch-deps.mjs
 * (which merges the result into data/deps/). Writes:
 *
 *   data/deps/mps-pins.json   slug -> version -> [depSlug, depVersion, repo, file] | null
 *
 * The POMs of these libraries never declare MPS, so the pin is read from the
 * build script at the commit the build carries as its last version segment
 * (`9999.9.27026.adcaada-SNAPSHOT` -> `adcaada`). Development builds pin a
 * com.jetbrains.mps:mps-prerelease build number; after a release they may pin
 * com.jetbrains:mps instead -- both are recognized.
 *
 * Where the pin lives differs per repository and over time, so every file in
 * PIN_FILES, then the library's `pinFiles` (libraries.json), is tried in order
 * and the first MPS coordinate wins; a `$variable` is resolved across all of them:
 *   - gradle/libs.versions.toml  `mps = { module = "com.jetbrains.mps:mps-prerelease", version.ref = "mps" }`
 *                                or `mps = "com.jetbrains.mps:mps-prerelease:261.25134.10131"`
 *   - build.gradle(.kts)         `mps("com.jetbrains.mps:mps-prerelease:263.6259.158")`, or `$var`
 *                                defined by `val`/`def`/`ext.` in the script
 *   - gradle.properties          the value of a variable referenced above
 *
 * A commit is looked up in the library's own repository first, then in every
 * other tracked repository: some artifacts are published from a sibling
 * repository (com.mbeddr:platform SNAPSHOTs carry MPS-extensions commits).
 *
 * Commits never change, so each version is resolved exactly once; null means
 * no tracked repository has the commit, or none of its files pins MPS.
 * Transient failures are retried next run.
 *
 * Usage: node scripts/fetch-mps-pins.mjs [--max <n>|all]   (default 150)
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareVersions, isDevelopmentLine, isMpsLibrary, slugFor } from '../versions-lib.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const OUTPUT = join(DATA_DIR, 'deps', 'mps-pins.json');

const RAW = 'https://raw.githubusercontent.com';
const PIN_FILES = ['gradle/libs.versions.toml', 'build.gradle.kts', 'build.gradle'];
const PROPERTIES_FILE = 'gradle.properties';
const CONCURRENCY = 6;
const TIMEOUT_MS = 20000;
const ATTEMPTS = 3;
const DEFAULT_MAX = 150;

/** Maven coordinate of MPS -> the slug of the tracked library. */
const MPS_COORDINATES = new Map([
  ['com.jetbrains.mps:mps-prerelease', 'com.jetbrains.mps_mps-prerelease'],
  ['com.jetbrains:mps', 'com.jetbrains_mps'],
]);

/** Only development builds: `9999.9` (`999.9` builds point at long-pruned MPS builds). */
const PINNED_LINE = '9999.9';

function parseMax(argv) {
  const index = argv.indexOf('--max');
  if (index === -1) return DEFAULT_MAX;
  if (argv[index + 1] === 'all') return Infinity;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--max needs a non-negative integer or "all", got "${argv[index + 1]}"`);
  return value;
}

async function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Response text, null on 404, throws on anything else after retries. */
async function fetchText(url) {
  let lastError;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError;
}

/** Lines with `#` and `//` comments removed (good enough for build scripts). */
const uncommented = (text) =>
  text.split('\n').map((line) => line.replace(/(^|\s)(#|\/\/).*$/, '')).join('\n');

/** `[section]` body of a TOML file. */
function tomlSection(text, name) {
  return text.match(new RegExp(`^\\[${name}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm'))?.[1] ?? '';
}

/** MPS pin of a version catalog: { coordinate, version } or null. */
export function pinFromToml(text) {
  const clean = uncommented(text);
  const versions = tomlSection(clean, 'versions');
  for (const entry of tomlSection(clean, 'libraries').split('\n')) {
    // Short form: `mps = "com.jetbrains.mps:mps-prerelease:261.25134.10131"`.
    const short = entry.match(/^\s*[\w.-]+\s*=\s*"([^":]+:[^":]+):([^"]+)"/);
    if (short && MPS_COORDINATES.has(short[1])) return { coordinate: short[1], version: short[2] };
    const module = entry.match(/module\s*=\s*"([^":]+:[^":]+)"/)?.[1] ??
      (() => {
        const group = entry.match(/group\s*=\s*"([^"]+)"/)?.[1];
        const name = entry.match(/name\s*=\s*"([^"]+)"/)?.[1];
        return group && name ? `${group}:${name}` : null;
      })();
    if (!module || !MPS_COORDINATES.has(module)) continue;
    const literal = entry.match(/version\s*=\s*"([^"]+)"/)?.[1];
    const ref = entry.match(/version\.ref\s*=\s*"([^"]+)"/)?.[1];
    const version = literal ??
      (ref ? versions.match(new RegExp(`^\\s*"?${ref.replace(/[.-]/g, '\\$&')}"?\\s*=\\s*"([^"]+)"`, 'm'))?.[1] : null);
    if (version) return { coordinate: module, version };
  }
  return null;
}

/**
 * MPS pin of a Gradle build script: a literal version, or `$name` / `${name}`
 * resolved from a `val`/`def`/`ext.name = "..."` in the script itself, then in
 * `others` (the other build files at the same commit), then a `name=...` in
 * gradle.properties. `others` is called lazily.
 */
export async function pinFromScript(text, others) {
  const clean = uncommented(text);
  const coordinates = [...MPS_COORDINATES.keys()].map((c) => c.replace(/\./g, '\\.')).join('|');
  const match = clean.match(new RegExp(`["'](${coordinates}):([^"']+)["']`));
  if (!match) return null;
  const [, coordinate, raw] = match;
  const variable = raw.match(/^\$\{?([A-Za-z_][\w.]*)\}?$/)?.[1];
  if (!variable) return /^[\w.-]+$/.test(raw) ? { coordinate, version: raw } : null;
  const name = variable.replace(/[.]/g, '\\.');
  const assignment = new RegExp(`(?:(?:val|var|def)\\s+|ext\\.)${name}\\s*(?::\\s*String\\s*)?=\\s*["']([^"'$]+)["']`);
  const property = new RegExp(`^\\s*${name}\\s*=\\s*(\\S+)\\s*$`, 'm');
  for (const source of [clean, ...(await others()).map(uncommented)]) {
    const version = source.match(assignment)?.[1] ?? source.match(property)?.[1];
    if (version) return { coordinate, version };
  }
  return null;
}

/**
 * First MPS pin found in a repository at one commit: null if none, undefined
 * if the commit is not there. `extraFiles` are repository-specific places the
 * coordinate has lived (libraries.json `pinFiles`).
 */
async function pinAt(repo, sha, extraFiles = []) {
  const texts = new Map();
  const read = async (file) => {
    if (!texts.has(file)) texts.set(file, await fetchText(`${RAW}/${repo}/${sha}/${file}`));
    return texts.get(file);
  };
  const files = [...PIN_FILES, ...extraFiles];
  const others = async (except) => {
    const all = [];
    for (const file of [...files, PROPERTIES_FILE]) {
      if (file === except) continue;
      const text = await read(file);
      if (text !== null) all.push(text);
    }
    return all;
  };
  let commitSeen = false;
  for (const file of files) {
    const text = await read(file);
    if (text === null) continue;
    commitSeen = true;
    const pin = file.endsWith('.toml') ? pinFromToml(text) : await pinFromScript(text, () => others(file));
    if (pin) return { ...pin, file };
  }
  // No build file at all: the commit is in another repository.
  if (!commitSeen && (await read(PROPERTIES_FILE)) === null) return undefined;
  return null;
}

const commitOf = (version) => version.replace(/-SNAPSHOT$/i, '').match(/\.([0-9a-f]{7,40})$/)?.[1] ?? null;

async function pool(items, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  }));
}

async function main() {
  const max = parseMax(process.argv.slice(2));
  const configured = JSON.parse(await readFile(join(ROOT, 'scripts', 'libraries.json'), 'utf8'));
  const libraries = configured.filter((library) => isMpsLibrary(library) && library.repo && library.repo !== 'JetBrains/MPS');
  const repos = [...new Set(libraries.map((library) => library.repo))];
  const extraFiles = (repo) => [...new Set(libraries.filter((l) => l.repo === repo).flatMap((l) => l.pinFiles ?? []))];
  const previous = (await readJsonIfExists(OUTPUT))?.libraries ?? {};

  const caches = new Map();
  const missing = [];
  for (const library of libraries) {
    const slug = slugFor(library);
    const full = await readJsonIfExists(join(DATA_DIR, `${slug}.json`));
    const line = full?.lines.find((entry) => entry.line === PINNED_LINE);
    const released = new Set(line?.versions.map((entry) => entry.v) ?? []);
    const versions = {};
    for (const [version, pin] of Object.entries(previous[slug] ?? {})) {
      if (released.has(version)) versions[version] = pin;
    }
    (line?.versions ?? []).forEach((entry, index) => {
      if (!(entry.v in versions) && commitOf(entry.v)) missing.push({ library, slug, version: entry.v, index });
    });
    caches.set(slug, versions);
  }

  // Newest build of every library first, then walk backwards.
  missing.sort((a, b) => a.index - b.index);
  const jobs = missing.slice(0, max);
  process.stderr.write(`${missing.length} development builds without a pin, resolving ${jobs.length}\n`);

  // Libraries built from one repository share commits; resolve each once.
  const resolved = new Map();
  const resolve = (library, sha) => {
    if (!resolved.has(sha)) {
      resolved.set(sha, (async () => {
        for (const repo of [library.repo, ...repos.filter((r) => r !== library.repo)]) {
          const pin = await pinAt(repo, sha, extraFiles(repo));
          if (pin !== undefined) return pin && { ...pin, repo };
        }
        return null;
      })());
    }
    return resolved.get(sha);
  };

  let failed = 0;
  let unpinned = 0;
  await pool(jobs, async ({ library, slug, version }) => {
    try {
      const pin = await resolve(library, commitOf(version));
      if (!pin) unpinned++;
      caches.get(slug)[version] = pin
        ? [MPS_COORDINATES.get(pin.coordinate), pin.version, pin.repo, pin.file]
        : null;
    } catch (error) {
      failed++;
      process.stderr.write(`FAIL  ${slug}:${version} -- ${error.message}\n`);
    }
  });

  const payload = { libraries: {} };
  for (const [slug, versions] of caches) {
    const sorted = Object.entries(versions).sort(([a], [b]) => compareVersions(b, a));
    if (sorted.length) payload.libraries[slug] = Object.fromEntries(sorted);
  }
  await mkdir(dirname(OUTPUT), { recursive: true });
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const changed = !existsSync(OUTPUT) || (await readFile(OUTPUT, 'utf8')) !== text;
  if (changed) await writeFile(OUTPUT, text);
  process.stderr.write(
    `\nResolved ${jobs.length - failed - unpinned}, no pin ${unpinned}, failed ${failed}, ` +
    `still missing ${missing.length - jobs.length + failed}${changed ? ', wrote mps-pins.json' : ''}.\n`,
  );
  if (jobs.length > 0 && failed === jobs.length) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
