// oxlint-disable effecttsgo/node-builtin-import -- Build transforms run outside the Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parseSync } from "vite-plus";

import { resolveForkBrand } from "@t3tools/shared/forkBrand";
import { BRAND, KEEP } from "./brandCopyInventory.ts";
import { EXTRA_COPY } from "./brandCopyExtras.ts";

export { BRAND, KEEP } from "./brandCopyInventory.ts";

type Surface = keyof typeof BRAND;
type Format = "MESSAGE_TREE" | "JSX";
type Edit = { start: number; end: number; text: string };
const root = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
const sharedRequire = NodeModule.createRequire(
  new URL("../../packages/shared/package.json", import.meta.url),
);
const product = /T3[ -]Code/g;
const normalize = (value: string) =>
  value
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

function mapStrings(value: unknown, map: (value: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((child) => mapStrings(child, map));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, mapStrings(child, map)]),
    );
  }
  return value;
}

// A message tree's text runs, one per template GT built it from: the outer template and each
// plural or select branch. Text stays text and every placeholder becomes null.
function treeRuns(tree: unknown, runs: string[] = []): string[] {
  if (typeof tree === "string") runs.push(JSON.stringify([tree]));
  if (!Array.isArray(tree)) return runs;
  runs.push(JSON.stringify(tree.map((node) => (typeof node === "string" ? node : null))));
  for (const node of tree) {
    if (Array.isArray(node) && node[2] && typeof node[2] === "object") {
      for (const branch of Object.values(node[2])) treeRuns(branch, runs);
    }
  }
  return runs;
}

interface AstNode {
  type: string;
  start: number;
  end: number;
  value?: unknown;
  quasis?: AstNode[];
  expressions?: AstNode[];
  openingElement?: { name: { name?: string } };
}

const textOf = (node: AstNode) =>
  node.type === "TemplateElement"
    ? (node.value as { cooked?: string }).cooked
    : node.type === "Literal" || node.type === "JSXText"
      ? node.value
      : undefined;

function templateRun(node: AstNode) {
  const run: (string | null)[] = [];
  node.quasis!.forEach((quasi, index) => {
    const text = textOf(quasi);
    if (text) run.push(text as string);
    if (index < node.expressions!.length) run.push(null);
  });
  return JSON.stringify(run);
}

function walk(
  value: unknown,
  inTranslation: boolean,
  visit: (node: AstNode, inTranslation: boolean) => void,
) {
  if (Array.isArray(value)) {
    for (const child of value) walk(child, inTranslation, visit);
  } else if (value && typeof value === "object") {
    const node = value as AstNode;
    const translated =
      inTranslation || (node.type === "JSXElement" && node.openingElement?.name.name === "T");
    if (node.type) visit(node, translated);
    for (const child of Object.values(value)) walk(child, translated, visit);
  }
}

function createCopyEdits(
  selection: string | undefined,
  surface: Surface,
  onSourceMatch?: (key: string) => void,
) {
  const brand = resolveForkBrand(selection);
  if (!brand) return undefined;

  // The hash GT computes at runtime and that its compiler inlines at build time.
  const { hashContent } = sharedRequire("gt-i18n/internal") as {
    hashContent: (source: unknown, options: { $format: Format }) => string;
  };
  const rename = (text: string) =>
    text.replace(product, (match) =>
      match.includes("-") ? brand.name.replaceAll(" ", "-") : brand.name,
    );
  const runs = new Map<string, { brand: Set<string>; keep: Set<string> }>();
  const jsx = new Map<string, { brand: Set<string>; keep: Set<string> }>();
  const rekeys = new Map<string, string>();
  const index = (map: typeof runs, text: string, key: string, branded: boolean) => {
    const entry = map.get(text) ?? { brand: new Set<string>(), keep: new Set<string>() };
    (branded ? entry.brand : entry.keep).add(key);
    map.set(text, entry);
  };

  for (const [inventory, branded] of [
    [BRAND, true],
    [KEEP, false],
  ] as const) {
    for (const [key, [format, encoded]] of Object.entries(inventory[surface])) {
      const source: unknown = JSON.parse(encoded);
      if (branded) rekeys.set(key, hashContent(mapStrings(source, rename), { $format: format }));
      if (format === "MESSAGE_TREE") {
        for (const run of treeRuns(source)) {
          if (run !== rename(run)) index(runs, run, key, branded);
        }
      } else {
        mapStrings(source, (text) => {
          if (text !== rename(text)) index(jsx, normalize(text), key, branded);
          return text;
        });
      }
    }
  }
  const branded = (path: string, text: string, entry: ReturnType<typeof runs.get>) => {
    if (!entry || entry.brand.size === 0) return undefined;
    if (entry.keep.size > 0)
      throw new Error(`Brand copy cannot tell BRAND from KEEP in ${path}: ${text}`);
    return entry.brand;
  };

  const appRoot = `apps/${surface}/`;
  return (code: string, id: string): Edit[] => {
    const path = NodePath.relative(root, id.split("?", 1)[0]!).replaceAll("\\", "/");
    if (
      path.startsWith(`${appRoot}src/i18n/translations/`) &&
      path.endsWith(".json") &&
      !path.endsWith("/en.json")
    ) {
      const catalog: Record<string, unknown> = JSON.parse(code);
      for (const [oldKey, newKey] of rekeys) {
        if (!Object.hasOwn(catalog, oldKey)) continue;
        if (Object.hasOwn(catalog, newKey))
          throw new Error(`Brand copy collision in ${path}: ${newKey}`);
        catalog[newKey] = mapStrings(catalog[oldKey], rename);
        delete catalog[oldKey];
      }
      return [{ start: 0, end: code.length, text: JSON.stringify(catalog) }];
    }
    if (path === "apps/mobile/src/components/brandAssets.ts" && surface === "mobile") {
      const assetPath = NodePath.posix.relative(
        NodePath.posix.dirname(path),
        brand.assets.mobile.iconPng,
      );
      return Array.from(
        code.matchAll(
          /(?<=require\(")(?:\.\.\/)+assets\/(?:dev\/blueprint|nightly\/nightly|prod\/t3-black)-web-apple-touch-180\.png(?="\))/g,
        ),
        (match) => ({ start: match.index, end: match.index + match[0].length, text: assetPath }),
      );
    }
    const extras = EXTRA_COPY[path];
    if (extras && path.startsWith(appRoot) && path.endsWith(".html")) {
      return htmlExtraEdits(path, code, extras, rename);
    }
    if (
      ![appRoot, "packages/shared/src/", "packages/client-runtime/src/"].some((prefix) =>
        path.startsWith(prefix),
      ) ||
      !/\.[cm]?[jt]sx?$/.test(path) ||
      (!extras && !/T3\s+Code|T3-Code/.test(code))
    )
      return [];

    const edits = new Map<number, Edit>();
    const extraMatches = new Map<string, AstNode[]>();
    for (const entry of extras ?? []) {
      extraMatches.set(typeof entry === "string" ? entry : entry.text, []);
    }
    const renameNode = (node: AstNode, extra = false) => {
      const raw = code.slice(node.start, node.end);
      for (const match of raw.matchAll(/T3(?:-|\s+)Code/g)) {
        const start = node.start + match.index;
        if (extra && edits.has(start))
          throw new Error(`Extra brand copy overlaps a translation in ${path}: ${raw}`);
        const text = rename(match[0].replace(/\s+/g, " "));
        edits.set(start, { start, end: start + match[0].length, text });
      }
    };
    const brandNode = (node: AstNode, keys: Set<string>) => {
      for (const part of node.type === "TemplateLiteral" ? node.quasis! : [node]) renameNode(part);
      for (const key of keys) onSourceMatch?.(key);
    };
    walk(parseSync(path, code).program, false, (node, translated) => {
      if (node.type === "TemplateLiteral") {
        const run = templateRun(node);
        const keys = run !== rename(run) ? branded(path, run, runs.get(run)) : undefined;
        if (keys) brandNode(node, keys);
      }
      const value = textOf(node);
      if (typeof value !== "string") return;
      const keys =
        (node.type === "Literal"
          ? branded(path, value, runs.get(JSON.stringify([value])))
          : undefined) ??
        (translated ? branded(path, value, jsx.get(normalize(value))) : undefined);
      const matches = extras && extraMatches.get(normalize(value));
      if (matches) {
        if (keys || translated)
          throw new Error(`Extra brand copy overlaps a translation in ${path}: ${value}`);
        matches.push(node);
      }
      if (keys) brandNode(node, keys);
    });
    for (const entry of extras ?? []) {
      const { text, matchCount, occurrences, precededBy } =
        typeof entry === "string"
          ? { text: entry, matchCount: 1, occurrences: [0], precededBy: undefined }
          : entry;
      const matches = extraMatches.get(text)!.sort((a, b) => a.start - b.start);
      if (matches.length !== matchCount) {
        throw new Error(
          `Expected ${matchCount} occurrences of "${text}" in ${path}, found ${matches.length}`,
        );
      }
      for (const index of occurrences) {
        const node = matches[index];
        if (
          !node ||
          (precededBy && code.slice(node.start - precededBy.length, node.start) !== precededBy)
        ) {
          throw new Error(`Extra brand copy anchor changed in ${path}: "${text}"`);
        }
        renameNode(node, true);
      }
    }
    return [...edits.values()];
  };
}

// Raw HTML templates are not parsed, so their extras match as plain text.
function htmlExtraEdits(
  path: string,
  code: string,
  extras: (typeof EXTRA_COPY)[string],
  rename: (text: string) => string,
): Edit[] {
  const edits: Edit[] = [];
  for (const entry of extras) {
    const { text, matchCount, occurrences } =
      typeof entry === "string" ? { text: entry, matchCount: 1, occurrences: [0] } : entry;
    const starts: number[] = [];
    for (let at = code.indexOf(text); at !== -1; at = code.indexOf(text, at + text.length)) {
      starts.push(at);
    }
    if (starts.length !== matchCount) {
      throw new Error(
        `Expected ${matchCount} occurrences of "${text}" in ${path}, found ${starts.length}`,
      );
    }
    for (const index of occurrences) {
      for (const match of text.matchAll(/T3(?:-|\s+)Code/g)) {
        const start = starts[index]! + match.index;
        edits.push({ start, end: start + match[0].length, text: rename(match[0]) });
      }
    }
  }
  return edits;
}

export function createBrandCopy(
  selection: string | undefined,
  surface: Surface,
  onSourceMatch?: (key: string) => void,
) {
  const collect = createCopyEdits(selection, surface, onSourceMatch);
  if (!collect) return undefined;
  return (code: string, id: string): string | null => {
    const edits = collect(code, id);
    if (edits.length === 0) return null;
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
      code = code.slice(0, start) + text + code.slice(end);
    }
    return code;
  };
}

export function brandCopyPlugin(selection: string | undefined, surface: Surface) {
  const collect = createCopyEdits(selection, surface);
  if (!collect) return undefined;
  const require = NodeModule.createRequire(import.meta.url);
  const viteRequire = NodeModule.createRequire(require.resolve("vite-plus"));
  const MagicString = viteRequire("magic-string") as new (code: string) => {
    overwrite(start: number, end: number, text: string): void;
    toString(): string;
    generateMap(options: { source: string; hires: boolean; includeContent: boolean }): {
      version: number;
      sources: string[];
      sourcesContent: string[];
      names: string[];
      mappings: string;
    };
  };
  return {
    name: "t3code:fork-brand-copy",
    enforce: "pre" as const,
    // GT's compiler hashes messages in an order "pre" transform; this one must run before it.
    transform: {
      order: "pre" as const,
      handler(code: string, id: string) {
        const edits = collect(code, id);
        if (edits.length === 0) return null;
        const output = new MagicString(code);
        for (const { start, end, text } of edits) output.overwrite(start, end, text);
        return {
          code: output.toString(),
          map: output.generateMap({ source: id, hires: false, includeContent: true }),
        };
      },
    },
  };
}
