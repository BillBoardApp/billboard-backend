// Unit checks for the Where bills stand page, website/bills.html and website/bills.js, run without a browser: its words
// and its order against the shared stage table, the counts, search with the app's own examples, the filters, the
// sorting, links to a view, and a file that is missing or old. The bills are the made-up sample of the contracts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const readJson = (file) => JSON.parse(read(file));

const table = readJson("contracts/tables/bill-stages.v1.json");
const sample = readJson("contracts/fixtures/entities/public-bills-file.v1.valid.json");
const sampleIndex = readJson("contracts/fixtures/entities/public-bills-index.v1.valid.json");
const html = read("website/bills.html");
const script = read("website/bills.js");

// Enough of a browser for the scripts to load; the functions under test touch no page. `files` answers the requests.
const files = {};
const requests = [];
const load = (file, names) => {
  const context = vm.createContext({
    URL,
    URLSearchParams,
    Intl,
    console,
    fetch: async (url, options = {}) => {
      requests.push([url, options.cache]);
      const answer = files[new URL(url).pathname.replace("/v1/", "")];
      if (typeof answer === "function") return answer(options);
      return { ok: answer !== undefined, status: answer === undefined ? 403 : 200, json: async () => answer };
    },
    window: { location: { pathname: "/", search: "" } },
    document: { getElementById: () => null, querySelector: () => null, body: { dataset: {} }, head: null },
    navigator: { userAgent: "node", platform: "", maxTouchPoints: 0 },
  });
  vm.runInContext(read(file), context, { filename: file });
  // A TypeError of the page's own realm, which is what its fetch throws.
  return vm.runInContext(`({ ${names}, TypeError })`, context);
};
const page = load(
  "website/bills.js",
  "FILES_URL, STAGES, GROUPS, ENDED_GROUPS, BILL_TYPE_LABELS, billNumber, ordinal, formatDay, countText, leftOutText, " +
    "checkedText, numberKey, makeEntries, topicChoices, topicsShown, readView, writeView, viewAddress, filtersText, " +
    "matchingEntries, countByGroup, sortEntries, nextSort, loadEntries, houseListsAt, nextHouseTurn, settlePick",
);
const app = load("website/app.js", "BILL_TYPE_LABELS, ordinal, formatDate");

// Values from the scripts belong to the vm's realm (its own Array and Object), so compare them as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));

let checks = 0;
const check = async (name, fn) => {
  try {
    await fn();
    checks += 1;
  } catch (error) {
    console.error(`test-website-bills: ${name}`);
    throw error;
  }
};

const NO_BILLS = { bills: [], companionGroups: [] };
const entriesOf = (bills, companionGroups = []) => page.makeEntries(120, { bills, companionGroups }, NO_BILLS);
const entries = page.makeEntries(120, sample, NO_BILLS);
const view = (hash = "") => page.readView(hash);
const numbers = (list) => plain(list.map(({ bill }) => page.billNumber(bill)));
const matches = (hash, list = entries) => numbers(page.matchingEntries(list, view(hash)));
const sorted = (hash, list = entries) => numbers(page.sortEntries(page.matchingEntries(list, view(hash)), view(hash)));
const bill = (guid, over = {}) => {
  const [, congress, billType, billNumber] = /^BILLS-(\d+)([a-z]+)(\d+)$/.exec(guid);
  return { guid, congress, billType, billNumber, title: "", subCategories: [], lifeAreas: [], ...over };
};

await check("the script's stages and groups are the shared table's, word for word and in its order", () => {
  assert.deepEqual(plain(page.STAGES), table.stages.map(({ stage }) => stage));
  assert.deepEqual(plain(page.GROUPS), table.groups);
  assert.deepEqual(plain(page.ENDED_GROUPS), table.endedGroups);
});

await check("the page without JavaScript names the same groups, and says that the list needs it", () => {
  const list = /<ul id="bills-groups"[\s\S]*?<\/ul>/.exec(html)[0];
  const words = [...list.matchAll(/<span class="(?:name|bills-group-meaning)"\s*>([\s\S]*?)<\/span\s*>/g)];
  assert.deepEqual(
    words.map(([, text]) => text.trim()),
    table.groups.flatMap(({ title, meaning }) => [title, meaning]),
  );
  assert.match(html, /<noscript>[\s\S]*This list needs JavaScript\.[\s\S]*https:\/\/www\.congress\.gov\//);
});

await check("the page keeps to the Content Security Policy, and links to nothing that would send what is typed", () => {
  assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=|<form|<iframe|<base|\ssrc="(?!\/)|<script(?![^>]*\ssrc=)/);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|localStorage|cookie/);
});

await check("what needs the list is hidden until the list is there: over an error it would do nothing", () => {
  for (const id of ["bills-tools", "bills-copy", "bills-ai-note", "bills-table", "bills-more"]) {
    const [tag] = new RegExp(`<[a-z]+ id="${id}"[^>]*>`).exec(html) ?? [""];
    assert.match(tag, /class="[^"]*\bhidden\b[^"]*"/, id);
  }
});

await check("the sort arrow shows in a browser that does not know how to keep it from being read out", () => {
  const styles = read("website/styles.css");
  const silent = [...styles.matchAll(/^ *content: ("[^"]*") \/ "";$/gm)];
  assert.equal(silent.length, 2);
  for (const [line, arrow] of silent) assert.ok(styles.includes(`  content: ${arrow};\n${line}`), line);
});

await check("numbers and dates are written as on the shared-bill page", () => {
  assert.deepEqual(plain(page.BILL_TYPE_LABELS), plain(app.BILL_TYPE_LABELS));
  for (const congress of [111, 112, 113, 119, 120, 121, 122, 123]) {
    assert.equal(page.ordinal(congress), app.ordinal(congress));
  }
  assert.equal(page.formatDay("2027-01-03"), app.formatDate("2027-01-03"));
  assert.equal(page.formatDay(undefined), "");
});

await check("the counts are the index's: a pair of identical bills once, in the group of the one that got furthest", () => {
  const counts = plain(page.countByGroup(entries));
  for (const { group, count } of sampleIndex.congresses[0].groups) assert.equal(counts[group], count, group);
  const pair = entries.find(({ others }) => others.length > 0);
  assert.deepEqual([page.billNumber(pair.bill), numbers([{ bill: pair.others[0] }])], ["H.R. 9001", ["S. 9002"]]);
});

await check("a pair of the same stage is shown as its House bill; one without its other bill still counts", () => {
  const pair = [{ primaryGuid: "BILLS-120hr1", memberGuids: ["BILLS-120hr1", "BILLS-120s2"], relationship: "identical" }];
  assert.deepEqual(numbers(entriesOf([bill("BILLS-120s2"), bill("BILLS-120hr1")], pair)), ["H.R. 1"]);
  assert.deepEqual(numbers(entriesOf([bill("BILLS-120s2")], pair)), ["S. 2"]);
});

await check("the recent file is laid over the Congress's file, and other Congresses' bills are left out of it", () => {
  const recent = {
    bills: [bill("BILLS-120hr1", { title: "New" }), bill("BILLS-120hr3"), bill("BILLS-119hr1")],
    companionGroups: [],
  };
  const list = page.makeEntries(120, { bills: [bill("BILLS-120hr1", { title: "Old" })], companionGroups: [] }, recent);
  assert.deepEqual(numbers(list), ["H.R. 1", "H.R. 3"]);
  assert.equal(list[0].bill.title, "New");
});

// The app's own examples (BillsSearchMatchingTests.swift in billboard-ios).
await check("a bill's number in each of the ways people write it finds that bill only", () => {
  const list = entriesOf(["hr1", "hr10", "hres1", "s5"].map((number) => bill(`BILLS-120${number}`)));
  for (const spelling of ["H.R. 1", "HR 1", "hr1", "H.R.1", "HR-1", "H.R. #1", "h. r. 1", "House bill 1", "house bill 001"]) {
    assert.deepEqual(matches(page.writeView({ search: spelling }), list), ["H.R. 1"], spelling);
  }
  assert.deepEqual(matches("search=House resolution 1", list), ["H.Res. 1"]);
  assert.deepEqual(matches("search=Senate bill 5", list), ["S. 5"]);
  assert.deepEqual(matches("search=H.R. 99999", list), []);
  assert.deepEqual(matches("search=1", list), ["H.R. 1", "H.Res. 1"]);
  assert.equal(page.numberKey("Senate joint resolution 21"), "sjres21");
  assert.equal(page.numberKey("house concurrent resolution 3"), "hconres3");
  for (const words of ["housing", "house", "senate bill", "house bill nine", "constructor 1"]) {
    assert.equal(page.numberKey(words), "", words);
  }
});

await check("a number search lists the bill first, then text that names it whole, never a near miss", () => {
  const list = entriesOf([
    bill("BILLS-120hr7", { title: "Gives states 180 days to report" }),
    bill("BILLS-120hr8", { title: "Amends H.R. 1234 on rural roads" }),
    bill("BILLS-120hr9", { title: "Repeals part of H.R. 1, the budget law", stageOn: "2027-02-01" }),
    bill("BILLS-120s1", { title: "Senate bill one" }),
    bill("BILLS-120hr1", { title: "One Big Beautiful Bill" }),
  ]);
  assert.deepEqual(sorted("search=H.R. 1", list), ["H.R. 1", "H.R. 9"]);
  assert.deepEqual(sorted("search=S 1", list), ["S. 1"]);
  assert.deepEqual(sorted("search=H.R. 12", list), []);
});

await check("words are found in the headline, short titles, topics and life areas, all of them, in any order", () => {
  const list = entriesOf([
    bill("BILLS-120hr2", { title: "Medicare dental coverage", subCategories: ["Healthcare"], lifeAreas: ["Medical Costs"] }),
    bill("BILLS-120hr3", { title: "Puente para la Peña", shortTitles: ["SAVE Act"] }),
  ]);
  for (const words of ["dental medicare", "MEDICARE", "healthcare", "medical costs"]) {
    assert.deepEqual(matches(`search=${words}`, list), ["H.R. 2"], words);
  }
  for (const words of ["pena", "save act"]) assert.deepEqual(matches(`search=${words}`, list), ["H.R. 3"], words);
  assert.deepEqual(matches("search=medicare housing", list), []);
  assert.equal(matches("search=   ", list).length, 2);
});

await check("either bill of a pair is found by its number, its chamber or its words, and the pair shows once", () => {
  assert.deepEqual(matches("search=S. 9002"), ["H.R. 9001"]);
  assert.deepEqual(matches("search=rural water testing"), ["H.R. 9001"]);
  assert.ok(matches("started=senate").includes("H.R. 9001"));
  assert.ok(matches("started=house").includes("H.R. 9001"));
});

await check("the filters", () => {
  assert.deepEqual(matches("kind=resolutions").sort(), ["H.J.Res. 9009", "H.Res. 9008", "S.Res. 9007"]);
  assert.equal(matches("ceremonial=no").includes("H.Res. 9008"), false);
  assert.equal(matches("ceremonial=no").length, entries.length - 1);
  // One choice for a topic and a life area of the same name: H.R. 9003 has both, S. 9005 the life area only.
  assert.deepEqual(matches("topic=Transportation").sort(), ["H.R. 9003", "H.R. 9010", "S. 9005"]);
  assert.equal(plain(page.topicChoices(entries)).filter((name) => name === "Transportation").length, 1);
  assert.deepEqual(matches("introducedFrom=2027-02-04&introducedTo=2027-02-09").sort(), ["H.Res. 9008", "S.Res. 9007"]);
  assert.deepEqual(matches("latestFrom=2027-02-15"), ["H.R. 9001"]);
  assert.deepEqual(matches("introducedTo=2027-01-06", entriesOf([bill("BILLS-120hr1")])), [], "a bill without the day");
});

await check("a row names the topic or life area that is picked, whichever of a pair's bills has it", () => {
  const taxed = { subCategories: ["Fiscal Policy"], lifeAreas: ["Taxes", "Child Care"] };
  const pair = [{ primaryGuid: "BILLS-120hr1", memberGuids: ["BILLS-120hr1", "BILLS-120s2"], relationship: "identical" }];
  const [entry] = entriesOf([bill("BILLS-120hr1", { subCategories: ["Labor"] }), bill("BILLS-120s2", taxed)], pair);
  assert.deepEqual(plain(page.topicsShown(entry, "")), ["Labor"]);
  assert.deepEqual(plain(page.topicsShown(entry, "Labor")), ["Labor"]);
  assert.deepEqual(plain(page.topicsShown(entry, "Taxes")), ["Labor", "Taxes"]);
  // Without a topic, a bill shows its life areas.
  const [other] = entriesOf([bill("BILLS-120hr3", { lifeAreas: ["Taxes", "Child Care"] })]);
  assert.deepEqual(plain(page.topicsShown(other, "Taxes")), ["Taxes", "Child Care"]);
});

await check("folded filters say how many are on, a pair of dates as one; the search and Congress are never folded", () => {
  assert.equal(page.filtersText(view("congress=119&search=water&group=approved&sort=number")), "Filters");
  assert.equal(page.filtersText(view("topic=Taxes&started=senate")), "Filters (2 on)");
  assert.equal(page.filtersText(view("introducedFrom=2027-01-05&introducedTo=2027-02-01&ceremonial=no")), "Filters (2 on)");
  assert.equal(page.filtersText(view("latestTo=2027-01-05&kind=bills")), "Filters (2 on)");
});

await check("the usual order: the newest step or floor action first, ceremonial resolutions last", () => {
  const list = entriesOf([
    bill("BILLS-120hres1", { isCommemorative: true, stageOn: "2027-02-20" }),
    bill("BILLS-120hr2", { stageOn: "2027-01-05" }),
    bill("BILLS-120hr3", { stageOn: "2027-01-02", lastFloorOn: "2027-02-01" }),
    bill("BILLS-120hr4"),
  ]);
  assert.deepEqual(sorted("", list), ["H.R. 3", "H.R. 2", "H.R. 4", "H.Res. 1"]);
});

await check("the columns sort both ways, and bills without the day come last either way", () => {
  const on = (day) => ({ introducedDate: day, latestAction: { actionDate: day } });
  const list = entriesOf([
    bill("BILLS-120s2", on("2027-01-05")),
    bill("BILLS-120hr10", on("2027-01-09")),
    bill("BILLS-120hr9"),
  ]);
  assert.deepEqual(sorted("sort=number", list), ["H.R. 9", "H.R. 10", "S. 2"]);
  assert.deepEqual(sorted("sort=-number", list), ["S. 2", "H.R. 10", "H.R. 9"]);
  for (const column of ["introduced", "latest"]) {
    assert.deepEqual(sorted(`sort=-${column}`, list), ["H.R. 10", "S. 2", "H.R. 9"]);
    assert.deepEqual(sorted(`sort=${column}`, list), ["S. 2", "H.R. 10", "H.R. 9"]);
  }
  assert.deepEqual(["", "number", "-number"].map((sort) => page.nextSort("number", sort)), ["number", "-number", ""]);
  assert.deepEqual(["", "-latest", "latest"].map((sort) => page.nextSort("latest", sort)), ["-latest", "latest", ""]);
});

// The index sample's lists: this week's is of Monday, February 15, 2027, and counts until the 17th at 19:40 UTC.
const [inOffice, endedCongress] = sampleIndex.congresses;
const housesAt = (time, { index: from = sampleIndex, congress = inOffice, list } = {}) =>
  page.houseListsAt(from, congress, Date.parse(time), list);
const titlesAt = (...args) => plain(housesAt(...args).map(({ title }) => title));

await check("a House list is named by its week until its Monday begins in Washington, then it is this week's", () => {
  const [first, second] = ["The House's list for the week of February 15", "The House's list for the week of February 22"];
  assert.deepEqual(titlesAt("2027-02-15T04:59:59Z"), [first, second]);
  assert.deepEqual(titlesAt("2027-02-15T05:00:00Z"), ["The House's list this week", second]);
  // In summer Washington is four hours behind, not five.
  const summer = { houseLists: [{ ...sampleIndex.houseLists[0], weekOf: "2027-06-07", showUntil: "2027-06-14T04:00:00Z" }] };
  assert.deepEqual(titlesAt("2027-06-07T03:59:59Z", { index: summer }), ["The House's list for the week of June 7"]);
  assert.deepEqual(titlesAt("2027-06-07T04:00:00Z", { index: summer }), ["The House's list this week"]);
});

await check("nothing of a House list shows from its showUntil on, nor for a Congress that has ended", () => {
  assert.equal(housesAt("2027-02-17T19:39:59Z").length, 2);
  assert.equal(housesAt("2027-02-17T19:40:00Z").length, 0);
  assert.equal(housesAt("2027-02-16T12:00:00Z", { congress: endedCongress }).length, 0);
});

await check("an index without House lists, or with one that cannot be read, is an ordinary one", () => {
  const { houseLists, ...without } = sampleIndex;
  assert.equal(housesAt("2027-02-16T12:00:00Z", { index: without }).length, 0);
  const { bills, ...noBills } = houseLists[0];
  const odd = {
    houseLists: [{ ...houseLists[0], weekOf: "soon" }, { ...houseLists[0], showUntil: "" }, noBills, null, houseLists[1]],
  };
  assert.deepEqual(titlesAt("2027-02-16T12:00:00Z", { index: odd }), ["The House's list for the week of February 22"]);
});

await check("a House list's bills are in its own order, a pair once, and a list without a bill here is left out", () => {
  const listed = (...guids) => ({ houseLists: [{ ...sampleIndex.houseLists[0], bills: guids.map((guid) => ({ guid })) }] });
  const at = "2027-02-16T12:00:00Z";
  const shown = (...guids) => housesAt(at, { index: listed(...guids), list: entries }).map((house) => numbers(house.entries));
  // S. 9002 is the other bill of H.R. 9001's pair. In the usual order S. 9005 comes first.
  assert.deepEqual(shown("BILLS-120hr9010", "BILLS-120s9002", "BILLS-120s9005", "BILLS-120hr9001"), [
    ["H.R. 9010", "H.R. 9001", "S. 9005"],
  ]);
  assert.deepEqual(shown("BILLS-120hr9010", "BILLS-120hr99999"), [["H.R. 9010"]]);
  assert.deepEqual(shown("BILLS-120hr99999"), []);
  // Before the bills are loaded the list is there already, without a count.
  assert.deepEqual(plain(housesAt(at, { index: listed("BILLS-120hr99999") }).map((house) => house.entries ?? null)), [null]);
});

await check("the page looks again exactly when a week starts or a list stops counting", () => {
  const nextAfter = (time, from = sampleIndex) => {
    const turn = page.nextHouseTurn(from, Date.parse(time));
    return Number.isFinite(turn) ? new Date(turn).toISOString() : null;
  };
  assert.equal(nextAfter("2027-02-14T12:00:00Z"), "2027-02-15T05:00:00.000Z");
  assert.equal(nextAfter("2027-02-15T05:00:00Z"), "2027-02-17T19:40:00.000Z");
  assert.equal(nextAfter("2027-02-17T19:40:00Z"), "2027-02-22T05:00:00.000Z");
  assert.equal(nextAfter("2027-02-22T05:00:00Z"), null);
  assert.equal(nextAfter("2027-06-06T12:00:00Z", { houseLists: [{ weekOf: "2027-06-07", showUntil: "" }] }), "2027-06-07T04:00:00.000Z");
  assert.equal(nextAfter("2027-02-14T12:00:00Z", {}), null);
});

await check("a group or a House list is picked, never both, and a list that is gone is let go", () => {
  const lists = housesAt("2027-02-16T12:00:00Z");
  const settled = (hash) => {
    const { picked, view: after } = page.settlePick(view(hash), lists);
    return [picked?.weekOf ?? null, page.writeView(after)];
  };
  assert.deepEqual(settled("house=2027-02-15&search=water"), ["2027-02-15", "house=2027-02-15&search=water"]);
  assert.deepEqual(settled("group=waiting&house=2027-02-22"), ["2027-02-22", "house=2027-02-22"]);
  assert.deepEqual(settled("group=waiting&house=2027-02-08"), [null, "group=waiting"]);
  assert.deepEqual(settled("group=waiting"), [null, "group=waiting"]);
});

await check("the House's lists: the approved sentence, never a promise, a day, or a word about a vote in the Senate", () => {
  const section = /<section id="bills-house"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(section, /class="[^"]*\bhidden\b/);
  const [, sentence] = /<p[^>]*>([\s\S]*?)<\/p>/.exec(section);
  assert.equal(
    sentence.trim().replace(/\s+/g, " "),
    "The House's majority leaders choose this list, and it can change. The Senate doesn't publish one.",
  );
  assert.doesNotMatch(section + script.replace(/^\s*\/\/.*$/gm, ""), /will vote|votes on|Senate's list/i);
});

await check("a link can name a House list by its week, and nothing else", () => {
  assert.equal(page.writeView(view("#house=2027-02-15")), "house=2027-02-15");
  assert.equal(page.writeView(view("#house=this-week")), "");
});

// The site's access logs keep whatever is after a "?", and browsers never send what is after the "#".
await check("what a reader searches for goes after the # of an address, never after a ?", () => {
  assert.equal(page.viewAddress("/bills", view("search=clean water&topic=Energy")), "/bills#search=clean+water&topic=Energy");
  assert.equal(page.viewAddress("/bills", view("")), "/bills");
  // Nothing else in the script turns a view into text, so no other address can hold one.
  assert.equal(script.match(/\bwriteView\(/g).length, 1);
});

await check("a link keeps the view, and leaves out what it cannot be", () => {
  const link = "congress=119&group=passed_one&search=clean+water&topic=Energy&introducedFrom=2025-02-01&sort=-latest";
  assert.equal(page.writeView(view(`#${link}`)), link);
  assert.equal(page.writeView(view("")), "");
  assert.equal(page.writeView(view("#group=party&sort=votes&started=x&introducedTo=2025-13-40&ceremonial=yes&other=1")), "");
});

await check("the count, the bills a topic leaves out, and the time", () => {
  assert.equal(page.countText(31, 840), "31 of 840 bills");
  assert.equal(page.countText(20253, 20253), "20,253 bills");
  assert.equal(page.countText(1, 1), "1 bill");
  assert.equal(page.leftOutText(7387), "7,387 bills have no topic or life area, so this filter leaves them out.");
  assert.equal(page.leftOutText(1), "1 bill has no topic or life area, so this filter leaves it out.");
  const checked = "2026-12-22T20:10:00.000Z";
  const at = (hours) => page.checkedText(checked, Date.parse(checked) + hours * 3_600_000);
  assert.match(at(3), /^Last checked December 2\d, 2026, \d{1,2}:\d{2} [AP]M$/u);
  assert.match(at(3.01), / · This list may be out of date\.$/);
});

const index = { ...sampleIndex, recent: { ...sampleIndex.recent, file: "recent.json" } };
const [{ file: congressFile }] = index.congresses;

await check("the files are asked for by the names in the index, beside it", async () => {
  Object.assign(files, { [congressFile]: sample, "recent.json": NO_BILLS });
  requests.length = 0;
  const { entries: list, isOld } = await page.loadEntries(index, 120);
  assert.equal(list.length, entries.length);
  assert.equal(isOld, false);
  assert.deepEqual(requests.map(([url]) => url).sort(), [congressFile, "recent.json"].map((name) => page.FILES_URL + name));
});

await check("without the recent file the list still shows and says it may be old; without its own file there is none", async () => {
  delete files["recent.json"];
  const { entries: list, isOld } = await page.loadEntries(index, 120);
  assert.deepEqual([list.length, isOld], [entries.length, true]);
  delete files[congressFile];
  await assert.rejects(page.loadEntries(index, 120), /HTTP 403/);
});

await check("a copy the browser kept from our other address, which it refuses here, is asked for once more", async () => {
  files["recent.json"] = NO_BILLS;
  files[congressFile] = ({ cache }) => {
    if (cache !== "reload") throw new page.TypeError("Failed to fetch");
    return { ok: true, status: 200, json: async () => sample };
  };
  requests.length = 0;
  assert.equal((await page.loadEntries(index, 120)).entries.length, entries.length);
  assert.equal(requests.filter(([url]) => url.endsWith(congressFile)).length, 2);
});

console.log(`test-website-bills: ok (${checks} checks)`);
