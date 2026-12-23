// The licence notices that go into every Lambda zip (CON-17). A bundle is a copy of the npm packages in it, and their
// licences ask for their text and copyright lines to go with each copy. esbuild's own comments are not enough: most
// packages keep the licence in a file, not in the code.
//
// One file covers every function, so it holds no version numbers: the packages of one function would otherwise change
// every zip when they are updated, and redeploy functions that did not change. It is the same for the same lockfile.

const fs = require("fs");
const path = require("path");

const NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";
/** The licence of this repository, whose file is the standard text of the Apache License 2.0. */
const APACHE_LICENCE_FILE = path.join(__dirname, "..", "..", "LICENSE");

const HEADER = `Third-party notices

Billboard's Lambda functions are bundled with code from the npm packages named here, each under the licence below its
name. A function may hold only some of them.
`;

// Up to the last node_modules in the path: a package can hold its own copy of another.
const PACKAGE_DIR = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/;
const LICENCE_FILE_NAME = /^(?:licen[cs]e|copying|copyright|notice)/i;

/** The directories of the npm packages with code in the bundles of an esbuild metafile, sorted. */
function bundledPackageDirs(metafile) {
  const dirs = new Set();
  for (const { inputs } of Object.values(metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
      const dir = bytesInOutput > 0 && file.match(PACKAGE_DIR)?.[0];
      if (dir) dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

const readText = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd();

/** The licence and notice files of a package. A package without one must be under Apache-2.0, whose text is known. */
function licenceText(packageDir, { name, license }) {
  const files = fs
    .readdirSync(packageDir)
    .filter((file) => LICENCE_FILE_NAME.test(file))
    .sort();
  if (files.length > 0) return files.map((file) => readText(path.join(packageDir, file))).join("\n\n");
  if (license === "Apache-2.0") return readText(APACHE_LICENCE_FILE);
  throw new Error(
    `${name} is bundled into the Lambda functions but has no licence file (its package.json says ${license}): ` +
      "add its licence text in scripts/licenceNotices.cjs",
  );
}

/** The notices file for the packages in `packageDirs`: each licence text once, under the packages that carry it. */
function licenceNotices(packageDirs) {
  const namesByText = new Map();
  for (const packageDir of packageDirs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const text = licenceText(packageDir, manifest);
    namesByText.set(text, (namesByText.get(text) ?? new Set()).add(manifest.name));
  }
  const sections = [...namesByText]
    .map(([text, names]) => `${"=".repeat(80)}\n${[...names].sort().join("\n")}\n${"-".repeat(80)}\n${text}\n`)
    .sort();
  return [HEADER, ...sections].join("\n");
}

module.exports = { APACHE_LICENCE_FILE, NOTICES_FILE, bundledPackageDirs, licenceNotices };
