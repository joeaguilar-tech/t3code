// oxlint-disable effecttsgo/node-builtin-import -- The build guard reads source and catalog files directly.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { EXTRA_COPY } from "./brandCopyExtras.ts";

const root = (path: string) => NodeURL.fileURLToPath(new URL(`../../${path}`, import.meta.url));
const require = NodeModule.createRequire(root("apps/desktop/package.json"));
const { hashContent } = require("gt-i18n/internal");
const mobileRequire = NodeModule.createRequire(root("apps/mobile/package.json"));
const babel = mobileRequire("@babel/core");
const { precomputeMessages } = mobileRequire("@generaltranslation/compiler/babel");
type Format = "MESSAGE_TREE" | "JSX";
const hash = (source: unknown, format: Format) => hashContent(source, { $format: format });
const read = (path: string) => NodeFS.readFileSync(root(path), "utf8");
const catalogDir = (app: string) => `apps/${app}/src/i18n/translations`;
const english = (app: string) => JSON.parse(read(`${catalogDir(app)}/en.json`));
const product = /T3[ -]Code/;
const rewrite = (value: unknown): unknown => {
  if (typeof value === "string") return value.replace(/T3([ -])Code/g, "J3$1Code");
  if (Array.isArray(value)) return value.map(rewrite);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
  }
  return value;
};

async function implementation() {
  const path = "./brandCopy.ts";
  expect(NodeFS.existsSync(new URL(path, import.meta.url)), "build-time copy transform").toBe(true);
  return import(/* @vite-ignore */ path);
}

describe.each(["web", "desktop", "mobile"])("%s brand copy", (app) => {
  it("classifies every product-name message and pins its English and hash", async () => {
    const { BRAND, KEEP } = await implementation();
    const en = english(app);
    const brand = BRAND[app];
    const keep = KEEP[app];
    expect(Object.keys(brand).filter((key) => key in keep)).toEqual([]);
    expect(Object.keys({ ...brand, ...keep }).sort()).toEqual(
      Object.keys(en)
        .filter((key) => product.test(JSON.stringify(en[key])))
        .sort(),
    );
    for (const [key, row] of Object.entries({ ...brand, ...keep })) {
      const [format, source] = row as [Format, string];
      expect(JSON.stringify(en[key]), key).toBe(source);
      expect(hash(en[key], format), key).toBe(key);
    }
  });

  it("rewrites and re-keys exactly the branded rows of every catalog", async () => {
    const { BRAND, createBrandCopy } = await implementation();
    const transform = createBrandCopy("j3", app);
    for (const path of NodeFS.globSync(`${catalogDir(app)}/*.json`, { cwd: root("") })) {
      if (path.endsWith("/en.json")) continue;
      const original = JSON.parse(read(path));
      const expected = { ...original };
      for (const [key, row] of Object.entries(BRAND[app])) {
        const [format, source] = row as [Format, string];
        if (!Object.hasOwn(original, key)) continue;
        const next = hash(rewrite(JSON.parse(source)), format);
        expect(Object.hasOwn(original, next), key).toBe(false);
        expected[next] = rewrite(original[key]);
        delete expected[key];
      }
      expect(JSON.parse(transform(read(path), root(path)) ?? read(path)), path).toEqual(expected);
    }
  });

  it("finds all branded messages in source", async () => {
    const { BRAND, createBrandCopy } = await implementation();
    const found = new Set<string>();
    const transform = createBrandCopy("j3", app, (key: string) => found.add(key));
    const { src } = JSON.parse(read(`apps/${app}/gt.config.json`));
    for (const path of NodeFS.globSync(
      src.filter((pattern: string) => !pattern.startsWith("!")),
      {
        cwd: root(`apps/${app}`),
      },
    )) {
      if (path.includes(".test.")) continue;
      const absolute = root(`apps/${app}/${path}`);
      transform(NodeFS.readFileSync(absolute, "utf8"), absolute);
    }
    expect([...found].sort()).toEqual(Object.keys(BRAND[app]).sort());
  });

  it("registers no transform for upstream builds", async () => {
    const { createBrandCopy } = await implementation();
    expect(createBrandCopy(undefined, app)).toBeUndefined();
  });
});

// GT's own compiler hashes each tagged template the way the app builds it (Metro runs this plugin;
// the web build runs the same pass), so its hashes are the keys the branded app looks up.
const compiledHashes = (code: string, filename: string) => {
  const output = babel.transformSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["jsx", "typescript"] },
    plugins: [precomputeMessages],
  }).code as string;
  return new Set(Array.from(output.matchAll(/\$_hash: "([0-9a-f]{16})"/g), (match) => match[1]!));
};

it("re-keys tagged templates, plurals and German compounds to the hash GT compiles", async () => {
  const { BRAND, createBrandCopy } = await implementation();
  const transform = createBrandCopy("j3", "web");
  const id = root("apps/web/src/example.tsx");
  const source = [
    'import { msg, plural, part } from "gt-react";',
    "export const updates = (organization: string) =>",
    "  msg`${{ organization }} manages T3 Code updates.`;",
    "export const removed = (count: number) =>",
    "  msg`${plural({ count }, { one: part`T3 Code removed ${{ count }} hidden character. Read the prompt before you send it.`, other: part`T3 Code removed ${{ count }} hidden characters. Read the prompt before you send it.` })}`;",
    "export const host = (host: string) => msg`T3 Code on ${{ host }} did not answer`;",
  ].join("\n");
  const code = transform(source, id);
  expect(code).toContain("manages J3 Code updates.");
  expect(code).toContain("J3 Code removed ${{ count }} hidden characters.");
  expect(code).toContain("T3 Code on ${{ host }} did not answer");
  const hashes = compiledHashes(code, id);
  const updates = [["organization"], " manages J3 Code updates."];
  expect(hashes).toContain(hash(updates, "MESSAGE_TREE"));
  const path = `${catalogDir("web")}/de.json`;
  const de = JSON.parse(transform(read(path), root(path)));
  expect(JSON.stringify(de[hash(updates, "MESSAGE_TREE")])).toContain("J3 Code");
  const removed = JSON.parse(BRAND.web["69ece49dd9a80d0f"][1]);
  expect(hashes).toContain(hash(rewrite(removed), "MESSAGE_TREE"));
  expect(JSON.stringify(de[hash(rewrite(removed), "MESSAGE_TREE")])).toMatch(/J3 Code/);
  const original = JSON.parse(read(path));
  const compounds = Object.entries(BRAND.web).filter(([key]) =>
    JSON.stringify(original[key] ?? "").includes("T3-Code-"),
  );
  expect(compounds.length).toBeGreaterThan(0);
  for (const [key, [format, english]] of compounds as [string, [Format, string]][]) {
    const branded = JSON.stringify(de[hash(rewrite(JSON.parse(english)), format)]);
    expect(branded, key).toContain("J3-Code-");
    expect(branded, key).not.toMatch(/T3[ -]Code/);
  }
});

it("resolves the rewritten JSX children by their branded hash", async () => {
  const { createBrandCopy } = await implementation();
  const transform = createBrandCopy("j3", "web");
  const source =
    "Servers from your agents' own configs. Adding one copies it to T3 Code without changing their files.";
  const branded = source.replace("T3 Code", "J3 Code");
  const code = transform(`<T>${source}</T>`, root("apps/web/src/example.tsx"));
  expect(code).toBe(`<T>${branded}</T>`);
  const path = `${catalogDir("web")}/de.json`;
  const de = JSON.parse(transform(read(path), root(path)));
  expect(de[hash(branded, "JSX")]).toContain("J3 Code");
});

describe.each(["web", "desktop", "mobile"])("%s compiled brand copy", (app) => {
  it("compiles every branded template to its re-keyed hash and leaves kept ones alone", async () => {
    const { BRAND, KEEP, createBrandCopy } = await implementation();
    const transform = createBrandCopy("j3", app);
    const before = new Set<string>();
    const after = new Set<string>();
    const { src } = JSON.parse(read(`apps/${app}/gt.config.json`));
    for (const path of NodeFS.globSync(
      src.filter((pattern: string) => !pattern.startsWith("!")),
      { cwd: root(`apps/${app}`) },
    )) {
      if (path.includes(".test.")) continue;
      const absolute = root(`apps/${app}/${path}`);
      const code = NodeFS.readFileSync(absolute, "utf8");
      if (!/T3[ -]Code/.test(code)) continue;
      for (const key of compiledHashes(code, absolute)) before.add(key);
      for (const key of compiledHashes(transform(code, absolute) ?? code, absolute)) after.add(key);
    }
    const branded = Object.entries(BRAND[app]).filter(([key]) => before.has(key));
    expect(branded.length).toBeGreaterThan(0);
    for (const [key, row] of branded) {
      const [format, source] = row as [Format, string];
      expect(after.has(key), key).toBe(false);
      expect(after.has(hash(rewrite(JSON.parse(source)), format)), key).toBe(true);
    }
    for (const key of Object.keys(KEEP[app]).filter((key) => before.has(key))) {
      expect(after.has(key), key).toBe(true);
    }
  });
});

it("brands the boot-error heading and keeps upstream reporting copy", async () => {
  const { createBrandCopy } = await implementation();
  const path = "apps/web/src/lib/bootError.ts";
  const code = createBrandCopy("j3", "web")(read(path), root(path));
  expect(code).toContain('element("h1", { textContent: "J3 Code failed to start" })');
  expect(code).toContain('issue.searchParams.set("title", "T3 Code failed to start")');
  expect(code).toContain('console.error("T3 Code failed to start.", error)');
  expect(code).toContain('console.warn("Could not update T3 Code.", error)');
});

it("finds every declared extra copy occurrence in source", async () => {
  const { createBrandCopy } = await implementation();
  const transforms = {
    web: createBrandCopy("j3", "web"),
    desktop: createBrandCopy("j3", "desktop"),
    mobile: createBrandCopy("j3", "mobile"),
  };
  for (const path of Object.keys(EXTRA_COPY)) {
    const surface = path.split("/")[1] as keyof typeof transforms;
    expect(transforms[surface](read(path), root(path)), path).not.toBeNull();
  }
});

it("rejects missing or additional extra copy occurrences", async () => {
  const { createBrandCopy } = await implementation();
  const path = "apps/web/src/lib/bootError.ts";
  const code = read(path);
  const transform = createBrandCopy("j3", "web");
  expect(() =>
    transform(
      code.replace(
        'textContent: "T3 Code failed to start"',
        'textContent: "T3 Code could not start"',
      ),
      root(path),
    ),
  ).toThrow("T3 Code failed to start");
  expect(() =>
    transform(code + '\nconst duplicate = "T3 Code failed to start";', root(path)),
  ).toThrow("T3 Code failed to start");
  expect(() => transform(code.replace('element("h1"', 'element("h2"'), root(path))).toThrow(
    "T3 Code failed to start",
  );
});

it("keeps upstream catalog references", async () => {
  const { KEEP } = await implementation();
  expect(Object.keys(KEEP.web)).toEqual(
    expect.arrayContaining([
      "0cb5a221e9e13a4e",
      "3f2d35c74165d3fb",
      "5931f5f876e1383d",
      "9aaa21da01497d8d",
    ]),
  );
  expect(Object.keys(KEEP.mobile)).toContain("9aaa21da01497d8d");
  expect(Object.keys(KEEP.desktop)).toContain("f2fcf18e12c0e62e");
});

it("preserves mobile asset module exports and changes only icon dependencies", async () => {
  const { createBrandCopy } = await implementation();
  const transform = createBrandCopy("j3", "mobile");
  const path = "apps/mobile/src/components/brandAssets.ts";
  const source = read(path) + "\nexport const futureExport = true;\n";
  const code = transform(source, root(path));
  expect(code).toBe(
    source.replace(/assets\/(?:dev|nightly|prod)\/[^"]+\.png/g, "assets/fork/j3/icon-1024.png"),
  );
});

it("rewrites source through the Vite plugin with a source map", async () => {
  const { brandCopyPlugin } = await implementation();
  expect(brandCopyPlugin(undefined, "web")).toBeUndefined();
  const path = "apps/web/src/lib/bootError.ts";
  const { transform } = brandCopyPlugin("j3", "web");
  expect(transform.order).toBe("pre");
  const result = transform.handler(read(path), root(path));
  expect(result.code).toContain('element("h1", { textContent: "J3 Code failed to start" })');
  expect(result.map.mappings).not.toBe("");
});

it("brands listed copy in raw HTML templates and rejects a changed anchor", async () => {
  const { createBrandCopy } = await implementation();
  const path = "apps/desktop/src/permissions/macPermissionHelper.html";
  const code = read(path);
  const transform = createBrandCopy("j3", "desktop");
  const branded = transform(code, `${root(path)}?raw`);
  expect(branded).toContain('draggable="false" />J3 Code');
  expect(branded).not.toContain("T3 Code");
  expect(() =>
    transform(code.replace('draggable="false" />T3 Code', "/>T3 Code"), `${root(path)}?raw`),
  ).toThrow('draggable="false" />T3 Code');
});
