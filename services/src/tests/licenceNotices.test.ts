import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { APACHE_LICENCE_FILE, NOTICES_FILE, bundledPackageDirs, licenceNotices } =
  require("../../scripts/licenceNotices.cjs") as {
    APACHE_LICENCE_FILE: string;
    NOTICES_FILE: string;
    bundledPackageDirs: (metafile: unknown) => string[];
    licenceNotices: (packageDirs: string[]) => string;
  };

const apacheText = readFileSync(APACHE_LICENCE_FILE, "utf8").replace(/^\n+/, "").trimEnd();

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "licence-notices-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

/** A made-up package under node_modules, with `files` beside its package.json; returns its directory. */
const installPackage = (path: string, name: string, license: string, files: Record<string, string>): string => {
  const root = `node_modules/${path}`;
  write(`${root}/package.json`, JSON.stringify({ name, version: "1.2.3", license }));
  Object.entries(files).forEach(([file, text]) => write(`${root}/${file}`, text));
  return join(dir, root);
};

describe("bundledPackageDirs", () => {
  const input = (bytesInOutput: number) => ({ bytesInOutput });

  it("names each npm package with code in the bundle, once, and nothing else", () => {
    const metafile = {
      inputs: { "node_modules/only-read/index.js": {} },
      outputs: {
        "src/handlers/a/dist/index.js": {
          inputs: {
            "node_modules/@scope/one/dist/index.js": input(10),
            "node_modules/@scope/one/dist/other.js": input(20),
            "node_modules/plain/index.js": input(5),
            "node_modules/plain/node_modules/@scope/nested/lib/index.js": input(5),
            "node_modules/shaken-out/index.js": input(0),
            "src/handlers/a/index.ts": input(100),
            "../contracts/generated/ts/contracts.ts": input(7),
          },
        },
      },
    };
    expect(bundledPackageDirs(metafile)).toEqual([
      "node_modules/@scope/one",
      "node_modules/plain",
      "node_modules/plain/node_modules/@scope/nested",
    ]);
  });
});

describe("licenceNotices", () => {
  it("gives each licence text once, under the packages that carry it", () => {
    const text = licenceNotices([
      installPackage("beta", "beta", "MIT", { LICENSE: "MIT text of beta and alpha\n", "index.js": "code" }),
      installPackage("@scope/gamma", "@scope/gamma", "0BSD", {
        "LICENSE.txt": "0BSD text",
        "CopyrightNotice.txt": "Copyright of gamma",
        "README.md": "read me",
      }),
      installPackage("alpha", "alpha", "MIT", { "LICENCE.md": "MIT text of beta and alpha\r\n" }),
    ]);

    expect(text.split(/^=+$/m).slice(1)).toEqual([
      `\n@scope/gamma\n${"-".repeat(80)}\nCopyright of gamma\n\n0BSD text\n\n`,
      `\nalpha\nbeta\n${"-".repeat(80)}\nMIT text of beta and alpha\n`,
    ]);
  });

  it("reads the same whatever the order, and lists two copies of a package once", () => {
    const packages = [
      installPackage("one", "one", "MIT", { LICENSE: "MIT text" }),
      installPackage("two", "two", "MIT", { LICENSE: "MIT text" }),
      installPackage("two/node_modules/one", "one", "MIT", { LICENSE: "MIT text" }),
      installPackage("three", "three", "ISC", { LICENSE: "ISC text" }),
    ];
    const text = licenceNotices(packages);
    expect(licenceNotices([...packages].reverse())).toBe(text);
    expect(text.match(/^one$/gm)).toHaveLength(1);
  });

  // The file is in every zip, so a version in it would change, and redeploy, every function on any package update.
  it("leaves versions out", () => {
    expect(licenceNotices([installPackage("one", "one", "MIT", { LICENSE: "MIT text" })])).not.toContain("1.2.3");
  });

  it("gives an Apache-2.0 package without a licence file the licence's standard text", () => {
    expect(apacheText).toMatch(/^ +Apache License\s+Version 2\.0, January 2004/);
    const text = licenceNotices([installPackage("bare", "bare", "Apache-2.0", {})]);
    expect(text).toContain(`\nbare\n${"-".repeat(80)}\n${apacheText}\n`);
  });

  it("stops the build for any other package without a licence file", () => {
    const bare = installPackage("bare", "bare", "MIT", { "README.md": "read me" });
    expect(() => licenceNotices([bare])).toThrow("bare is bundled into the Lambda functions but has no licence file");
  });
});

describe("packageLambdas", () => {
  const packageLambdas = () =>
    spawnSync(
      process.execPath,
      [
        join(__dirname, "../../scripts/packageLambdas.cjs"),
        ...["--version", "abc1234", "--handlers-dir", join(dir, "handlers"), "--out-dir", join(dir, "zips")],
      ],
      { encoding: "utf8" },
    );

  it("refuses to zip a function without its licence notices", () => {
    write("handlers/fnA/index.ts", "");
    write("handlers/fnA/dist/index.js", "code");
    const refused = packageLambdas();
    expect(refused.stderr).toContain(`fnA has no ${NOTICES_FILE}`);
    expect(refused.status).toBe(1);

    write(`handlers/fnA/dist/${NOTICES_FILE}`, "notices");
    const packaged = packageLambdas();
    expect(packaged.stderr).toBe("");
    expect(packaged.stdout).toContain("Packaged 1 Lambda artifact(s).");
  });
});
