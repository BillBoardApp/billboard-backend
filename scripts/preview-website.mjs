// Serves website/ on this computer the way CloudFront does, so that /bills can be looked at before it is live:
//
//   node scripts/preview-website.mjs [port] [folder of public bill files]
//
// It adds the site's Content Security Policy and its addresses without ".html" (infra/lib/stacks/share-site.ts), and
// answers for the public bill files with the contracts' made-up sample, or with the files in the folder. Listens on this
// computer only.
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = path.join(root, "website");
const [port = "8080", filesDir] = process.argv.slice(2);
const origin = `http://127.0.0.1:${port}`;
const readJson = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const PAGES = ["/privacy", "/roadmap", "/support", "/about", "/bills"];
const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; " +
  "form-action 'none'; frame-ancestors 'none'";

// The sample has one Congress. The other one in its index gets the same bills, in the groups of a Congress that ended.
const sampleFiles = () => {
  const index = readJson("contracts/fixtures/entities/public-bills-index.v1.valid.json");
  const file = readJson("contracts/fixtures/entities/public-bills-file.v1.valid.json");
  const { stages } = readJson("contracts/tables/bill-stages.v1.json");
  // The House's lists are for this week and the next, or they would have run out.
  index.houseLists.forEach((list, week) => {
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) + 7 * week);
    list.weekOf = monday.toISOString().slice(0, 10);
    list.showUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  });
  const files = { "index.json": index, [index.recent.file]: file };
  for (const { congress, ended, file: name } of index.congresses) {
    const text = JSON.stringify(file).replaceAll("BILLS-120", `BILLS-${congress}`).replaceAll('"congress":"120"', `"congress":"${congress}"`);
    const { bills, companionGroups } = JSON.parse(text);
    const groupOf = ({ stage }) => stages.find((entry) => entry.stage === stage)?.[ended ? "endedGroup" : "group"];
    files[name] = { bills: bills.map((bill) => ({ ...bill, group: groupOf(bill) })), companionGroups };
  }
  return files;
};
const files = filesDir ? null : sampleFiles();

const answer = (pathname) => {
  if (pathname.startsWith("/v1/")) {
    const name = path.basename(pathname);
    if (files) return files[name] && [".json", JSON.stringify(files[name])];
    return [".json", readFileSync(path.join(filesDir, name))];
  }
  const page = pathname.replace(/\/$/, "");
  const file = PAGES.includes(page) ? `${page}.html` : path.extname(pathname) ? pathname : "/index.html";
  const body = readFileSync(path.join(siteDir, path.normalize(file)));
  // The page asks for the files here instead of at their own address.
  if (file === "/bills.js") return [".js", body.toString().replace(/const FILES_URL = .*/, `const FILES_URL = "${origin}/v1/";`)];
  return [path.extname(file), body];
};

http
  .createServer((request, response) => {
    let found;
    try {
      found = answer(new URL(request.url, origin).pathname);
    } catch {
      found = undefined;
    }
    if (!found) return response.writeHead(404).end();
    const [extension, body] = found;
    const type = TYPES[extension] ?? "application/octet-stream";
    return response.writeHead(200, { "Content-Type": type, "Content-Security-Policy": POLICY, "Cache-Control": "no-store" }).end(body);
  })
  .listen(Number(port), "127.0.0.1", () => console.log(`${origin}/bills`));
