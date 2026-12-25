// The Where bills stand page (/bills): every bill of a Congress, grouped by how far it got, with search and filters.
//
// The bills come from the public bill files (contracts: public-bills-index and public-bills-file), which hold public
// facts only: no votes, no results, no theme scores and no In the news marks. The page never ranks bills by votes or by
// party. It works out nothing about a bill itself: the group of each one is in the file.
//
// What a reader searches for never leaves the browser. The view is kept in the part of the address after "#", which
// browsers do not send; never put it after a "?", which the site's logs would record.

const FILES_URL = "https://bills.billboard-project.com/v1/";
const PAGE_SIZE = 50;
const STALE_AFTER_MS = 3 * 60 * 60 * 1000;

// ---------- The shared stage table ----------

// contracts/tables/bill-stages.v1.json, word for word: the stages, the furthest along first, and the groups before and
// after a Congress ends. scripts/ci/test-website-bills.mjs fails when this copy or the list in bills.html differs.
const STAGES = [
  "law",
  "vetoed",
  "passed_both",
  "adopted",
  "passed_both_differ",
  "passed_house",
  "passed_senate",
  "failed",
  "tabled",
  "calendar",
  "reported",
  "committee",
];
const GROUPS = [
  { group: "in_committee", title: "In committee", meaning: "With a committee, or not yet lined up for a vote." },
  {
    group: "waiting",
    title: "Waiting for a vote",
    meaning: "Ready for the House or Senate to vote on. Includes bills both passed in different forms.",
  },
  {
    group: "passed_one",
    title: "Passed one chamber",
    meaning: "The House or the Senate said yes. The other has not yet.",
  },
  { group: "approved", title: "Approved", meaning: "Became law, or passed all the votes it needs." },
  { group: "rejected", title: "Rejected", meaning: "Voted down, set aside by a vote, or vetoed." },
];
const ENDED_GROUPS = [
  {
    group: "ended",
    title: "Ended without passing",
    meaning: "The Congress ended before the House or Senate passed it, or before they agreed on one version.",
  },
  {
    group: "passed_one",
    title: "Passed one chamber only",
    meaning: "The House or the Senate said yes. The other did not before the Congress ended.",
  },
  { group: "approved", title: "Approved", meaning: "Became law, or passed all the votes it needs." },
  { group: "rejected", title: "Rejected", meaning: "Voted down, set aside by a vote, or vetoed." },
];
const groupsOf = (ended) => (ended ? ENDED_GROUPS : GROUPS);

// ---------- Numbers, dates and words ----------

// As in app.js (the test compares them). The order is the one bills are sorted in by number.
const BILL_TYPE_LABELS = {
  hr: "H.R.",
  s: "S.",
  hjres: "H.J.Res.",
  sjres: "S.J.Res.",
  hconres: "H.Con.Res.",
  sconres: "S.Con.Res.",
  hres: "H.Res.",
  sres: "S.Res.",
};
const BILL_TYPES = Object.keys(BILL_TYPE_LABELS);
const billNumber = (bill) => `${BILL_TYPE_LABELS[bill.billType] ?? bill.billType} ${bill.billNumber}`;
const billKey = (bill) => `${bill.billType}${bill.billNumber}`;
const chamberOf = (bill) => (bill.billType.startsWith("h") ? "house" : "senate");
const kindOf = (bill) => (bill.billType === "hr" || bill.billType === "s" ? "bills" : "resolutions");

const ordinal = (value) => {
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[value % 10];
  return `${value}${suffix && ![11, 12, 13].includes(value % 100) ? suffix : "th"}`;
};

// Congress's dates are calendar days, so they are written as they are, whatever the reader's time zone.
const DAY_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const formatDay = (day) => (day ? DAY_FORMAT.format(new Date(`${day}T00:00:00Z`)) : "");
const formatTime = (iso) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short" }).format(new Date(iso)).replace(" at ", ", ");
const formatCount = (value) => value.toLocaleString("en-US");

const countText = (shown, total) => {
  const bills = `${formatCount(total)} ${total === 1 ? "bill" : "bills"}`;
  return shown === total ? bills : `${formatCount(shown)} of ${bills}`;
};
const leftOutText = (count) =>
  count === 1
    ? "1 bill has no topic or life area, so this filter leaves it out."
    : `${formatCount(count)} bills have no topic or life area, so this filter leaves them out.`;
const checkedText = (iso, now) =>
  `Last checked ${formatTime(iso)}${now - Date.parse(iso) > STALE_AFTER_MS ? " · This list may be out of date." : ""}`;

// ---------- Search, as the app searches (Features/BillBoard/BillsSearch.swift) ----------

// Without case or accents: "Peña" and "pena" are the same.
const fold = (value) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const SPOKEN_BILL_TYPES = [
  ["housebill", "hr"],
  ["senatebill", "s"],
  ["houseresolution", "hres"],
  ["senateresolution", "sres"],
  ["housejointresolution", "hjres"],
  ["senatejointresolution", "sjres"],
  ["houseconcurrentresolution", "hconres"],
  ["senateconcurrentresolution", "sconres"],
];

// "H.R. 900", "hr900", "HR-900", "H.R. #900" or "House bill 900" -> "hr900"; "" when the search is not a bill number.
const numberKey = (search) => {
  let compact = search.toLowerCase().replace(/[.\-#\s]/g, "");
  const spoken = SPOKEN_BILL_TYPES.find(([words]) => compact.startsWith(words));
  if (spoken) compact = spoken[1] + compact.slice(spoken[0].length);
  const match = /^([a-z]+)0*([1-9]\d*)$/.exec(compact);
  return match && BILL_TYPES.includes(match[1]) ? `${match[1]}${match[2]}` : "";
};

// Whether `needle` is in `text` with no letter or digit right before or after it, so "H.R. 1" is not in "H.R. 1234".
const containsWhole = (text, needle) => {
  const isWordCharacter = (character) => character !== undefined && /[\p{L}\p{N}]/u.test(character);
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (!isWordCharacter(text[at - 1]) && !isWordCharacter(text[at + needle.length])) return true;
  }
  return false;
};

// A search as a test for entries, or null for a blank one. A bill number finds that bill, and text that names it whole;
// a number alone finds every bill with it; anything else must have all of its words somewhere in the bill.
const searchTest = (search) => {
  const folded = fold(search.trim());
  if (!folded) return null;
  const key = numberKey(search);
  if (key) return (entry) => entry.keys.includes(key) || containsWhole(entry.text, folded);
  if (/^\d+$/.test(folded)) {
    return (entry) => entry.bills.some((bill) => bill.billNumber === folded) || containsWhole(entry.text, folded);
  }
  const words = folded.split(/\s+/);
  return (entry) => words.every((word) => entry.text.includes(word));
};

// ---------- The list ----------

const stageRank = (bill) => {
  const rank = STAGES.indexOf(bill.stage);
  return rank === -1 ? STAGES.length : rank;
};
const laterOf = (left = "", right = "") => (left > right ? left : right);

// One line of the table: a bill, or a pair of identical bills, which the bill that got furthest stands for. `keys`,
// `text` and `topics` are of both bills, so either one finds the pair.
const makeEntry = (bills) => {
  const [bill, ...others] = [...bills].sort((left, right) => stageRank(left) - stageRank(right));
  const topics = [...new Set(bills.flatMap((each) => [...each.subCategories, ...each.lifeAreas]))];
  return {
    bill,
    others,
    bills,
    keys: bills.map(billKey),
    topics,
    text: fold([...bills.flatMap((each) => [each.title, ...(each.shortTitles ?? [])]), ...topics].join("\n")),
    newest: laterOf(bill.stageOn, bill.lastFloorOn),
    // By type, then by number. No bill number has more than five digits.
    order: BILL_TYPES.indexOf(bill.billType) * 100_000 + Number(bill.billNumber),
  };
};

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const byNumber = (left, right) => left.order - right.order;
// The order without a sort, which is the phone's: the newest step or floor action first, with the ceremonial resolutions
// last. Never by votes or party.
const inUsualOrder = (left, right) =>
  Number(left.bill.isCommemorative === true) - Number(right.bill.isCommemorative === true) ||
  compare(right.newest, left.newest) ||
  byNumber(left, right);

// The entries of a Congress, in the usual order: its file with the recent file laid over it, which is the newer of the
// two.
const makeEntries = (congress, file, recent) => {
  const bills = new Map();
  for (const bill of [...file.bills, ...recent.bills]) {
    if (bill.congress === String(congress)) bills.set(bill.guid, bill);
  }
  const pairs = new Map();
  for (const pair of [...file.companionGroups, ...recent.companionGroups]) pairs.set(pair.primaryGuid, pair);
  const entries = [];
  for (const { memberGuids } of pairs.values()) {
    const members = memberGuids.map((guid) => bills.get(guid)).filter(Boolean);
    for (const { guid } of members) bills.delete(guid);
    if (members.length > 0) entries.push(makeEntry(members));
  }
  for (const bill of bills.values()) entries.push(makeEntry([bill]));
  return entries.sort(inUsualOrder);
};

// Every topic and life area in the list, A to Z. A name can be both ("Transportation"): it is one choice.
const topicChoices = (entries) => [...new Set(entries.flatMap(({ topics }) => topics))].sort();

// The topics a row names, or the life areas of a bill without any. The picked one is always among them, or a row the
// filter found would not show why.
const topicsShown = ({ bill, topics }, picked) => {
  const names = bill.subCategories.length > 0 ? bill.subCategories : bill.lifeAreas;
  return topics.includes(picked) && !names.includes(picked) ? [...names, picked] : names;
};

// ---------- The view: what is searched, filtered and sorted ----------

const EMPTY_VIEW = {
  congress: "",
  group: "",
  // A House list, by the Monday of its week.
  house: "",
  search: "",
  topic: "",
  started: "",
  kind: "",
  introducedFrom: "",
  introducedTo: "",
  latestFrom: "",
  latestTo: "",
  ceremonial: "",
  sort: "",
};
const SORTS = ["number", "-number", "introduced", "-introduced", "latest", "-latest"];
const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const isShort = (value) => value.length <= 200;
// What each part of the address may be; anything else is left out, as if it were not there.
const VIEW_RULES = {
  congress: (value) => /^\d{1,3}$/.test(value),
  group: (value) => [...GROUPS, ...ENDED_GROUPS].some(({ group }) => group === value),
  house: isDay,
  search: isShort,
  topic: isShort,
  started: (value) => ["house", "senate"].includes(value),
  kind: (value) => ["bills", "resolutions"].includes(value),
  introducedFrom: isDay,
  introducedTo: isDay,
  latestFrom: isDay,
  latestTo: isDay,
  ceremonial: (value) => value === "no",
  sort: (value) => SORTS.includes(value),
};

// "#congress=119&group=passed_one" -> a view.
const readView = (hash) => {
  const parts = new URLSearchParams(hash.replace(/^#/, ""));
  const view = { ...EMPTY_VIEW };
  for (const [name, isAllowed] of Object.entries(VIEW_RULES)) {
    const value = parts.get(name)?.trim();
    if (value && isAllowed(value)) view[name] = value;
  }
  return view;
};

// A view -> "congress=119&group=passed_one", without what is not set.
const writeView = (view) =>
  new URLSearchParams(Object.keys(EMPTY_VIEW).flatMap((name) => (view[name] ? [[name, view[name]]] : []))).toString();

// The address of a view. Always made here, so that what is searched for goes after the "#" and never after a "?".
const viewAddress = (path, view) => {
  const written = writeView(view);
  return written ? `${path}#${written}` : path;
};

// The parts of a view that are set in the filters, the two days of a pair of dates together.
const FILTERS = [
  ["topic"],
  ["started"],
  ["kind"],
  ["introducedFrom", "introducedTo"],
  ["latestFrom", "latestTo"],
  ["ceremonial"],
];
// The line the filters fold behind on a narrow window, which has to say when some of them shorten the list.
const filtersText = (view) => {
  const on = FILTERS.filter((names) => names.some((name) => view[name])).length;
  return on > 0 ? `Filters (${on} on)` : "Filters";
};

const isBetween = (day, from, to) => (!from && !to) || (Boolean(day) && (!from || day >= from) && (!to || day <= to));

// The entries that match everything in the view but its group or House list, whose counts the buttons show.
const matchingEntries = (entries, view) => {
  const isFound = searchTest(view.search);
  return entries.filter((entry) => {
    const { bill, bills, topics } = entry;
    return (
      (!view.topic || topics.includes(view.topic)) &&
      (!view.started || bills.some((each) => chamberOf(each) === view.started)) &&
      (!view.kind || kindOf(bill) === view.kind) &&
      (!view.ceremonial || !bill.isCommemorative) &&
      isBetween(bill.introducedDate, view.introducedFrom, view.introducedTo) &&
      isBetween(bill.latestAction?.actionDate, view.latestFrom, view.latestTo) &&
      (!isFound || isFound(entry))
    );
  });
};

// ---------- The House's weekly lists ----------

// From the index: the bills the House's majority leaders listed for this week and the next two. The House may vote on
// them. The page never says that it will, or on which day, because the list does not.

const EASTERN_DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
// The day it is in Washington, YYYY-MM-DD, whatever the reader's time zone.
const easternDay = (time) => {
  const { year, month, day } = Object.fromEntries(
    EASTERN_DAY.formatToParts(time).map(({ type, value }) => [type, value]),
  );
  return `${year}-${month}-${day}`;
};
const MONTH_AND_DAY = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

// The first moment of a Monday in Washington: 04:00 UTC in summer, 05:00 in winter.
const weekStart = (weekOf) =>
  ["04", "05"].map((hour) => Date.parse(`${weekOf}T${hour}:00:00Z`)).find((time) => easternDay(time) >= weekOf);

// The entries on a House list, in the list's order. A pair of identical bills is there once, by the first of the two.
const onHouseList = (guids, entries) => {
  const places = new Map(guids.map((guid, place) => [guid, place]));
  const placeOf = ({ bills }) => Math.min(...bills.map(({ guid }) => places.get(guid) ?? Infinity));
  return entries
    .filter(({ bills }) => bills.some(({ guid }) => places.has(guid)))
    .sort((left, right) => placeOf(left) - placeOf(right));
};

// The lists a reader may see at `now`, the earliest first: only for the Congress in office, and none from its
// `showUntil` on, so ask again each time. `entries` are the Congress's bills once they are loaded. Each list then has
// its own, and one without any is left out.
const houseListsAt = (index, { ended }, now, entries) =>
  (ended ? [] : (index.houseLists ?? []))
    .filter((list) => isDay(list?.weekOf ?? "") && Array.isArray(list.bills) && now < Date.parse(list.showUntil))
    .map(({ weekOf, bills }) => ({
      weekOf,
      title:
        now >= weekStart(weekOf)
          ? "The House's list this week"
          : `The House's list for the week of ${MONTH_AND_DAY.format(new Date(`${weekOf}T00:00:00Z`))}`,
      entries: entries && onHouseList(bills.map(({ guid }) => guid), entries),
    }))
    .filter((list) => !list.entries || list.entries.length > 0);

// When what houseListsAt says next changes by itself: a week starts, or a list stops counting. Infinity for never.
const nextHouseTurn = (index, now) =>
  Math.min(
    ...(index.houseLists ?? [])
      .flatMap((list) => (isDay(list?.weekOf ?? "") ? [weekStart(list.weekOf), Date.parse(list.showUntil)] : []))
      .filter((time) => time > now),
  );

// What is picked of the groups and the House's lists: one of them at most. A list that is not there (any more) is let
// go, and a link that names a list and a group means the list.
const settlePick = (view, houseLists) => {
  const picked = houseLists.find(({ weekOf }) => weekOf === view.house);
  return { picked, view: { ...view, ...(picked ? { group: "" } : { house: "" }) } };
};

const countByGroup = (entries) => {
  const counts = {};
  for (const { bill } of entries) if (bill.group) counts[bill.group] = (counts[bill.group] ?? 0) + 1;
  return counts;
};

// Bills without the day come last, whichever way the column is sorted.
const byDay = (dayOf, direction) => (left, right) => {
  const [leftDay, rightDay] = [dayOf(left) ?? "", dayOf(right) ?? ""];
  if (!leftDay || !rightDay) return compare(rightDay, leftDay);
  return direction * compare(leftDay, rightDay);
};

// The order of the table. Without a sort the entries keep the one they have (the usual one, or a House list's), except
// that a search for a bill's number puts that bill first.
const sortEntries = (entries, view) => {
  if (!view.sort) {
    const key = numberKey(view.search);
    const hasNumber = ({ keys }) => keys.includes(key);
    return key ? [...entries.filter(hasNumber), ...entries.filter((entry) => !hasNumber(entry))] : entries;
  }
  const direction = view.sort.startsWith("-") ? -1 : 1;
  const inColumn = {
    number: (left, right) => direction * byNumber(left, right),
    introduced: byDay(({ bill }) => bill.introducedDate, direction),
    latest: byDay(({ bill }) => bill.latestAction?.actionDate, direction),
  }[view.sort.replace("-", "")];
  return [...entries].sort((left, right) => inColumn(left, right) || byNumber(left, right));
};

// A column's button: its natural way first (the newest day, the lowest number), then the other way, then no sort.
const nextSort = (column, current) => {
  const [first, second] = column === "number" ? ["number", "-number"] : [`-${column}`, column];
  if (current === first) return second;
  return current === second ? "" : first;
};

// ---------- Loading ----------

const fetchJson = async (name, options = {}) => {
  const response = await fetch(`${FILES_URL}${name}`, { credentials: "omit", ...options });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

// The site opens at two addresses, and a file the browser kept from one of them can say that only that one may read it.
// The browser then refuses it here, so ask once more past its own copy.
const loadJson = async (name, options) => {
  try {
    return await fetchJson(name, options);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return fetchJson(name, { cache: "reload" });
  }
};

// The bills of a Congress in the index. Without the recent file the list still shows, up to 6 hours old: `isOld` then
// says so. Without the Congress's own file there is no list.
const loadEntries = async (index, congress) => {
  const { file } = index.congresses.find((entry) => entry.congress === congress);
  let isOld = false;
  const [bills, recent] = await Promise.all([
    loadJson(file),
    loadJson(index.recent.file).catch(() => {
      isOld = true;
      return { bills: [], companionGroups: [] };
    }),
  ]);
  return { entries: makeEntries(congress, bills, recent), isOld };
};

// ---------- The page ----------

const byId = (id) => document.getElementById(id);
const setVisible = (id, visible) => byId(id).classList.toggle("hidden", !visible);

// An element with a class and children (elements or plain text, which is never read as markup).
const make = (tag, className, ...children) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
};

const state = {
  index: null,
  view: { ...EMPTY_VIEW },
  // Congress -> what loadEntries gave.
  lists: new Map(),
  shown: PAGE_SIZE,
  // The entries of the table, all pages.
  rows: [],
  // Which of the two lists of groups the buttons are of.
  groupsEnded: null,
  // The entries that match the search and the filters, for the counts of the House's lists.
  matching: [],
  // The wait for the next change of the House's lists.
  houseTurn: undefined,
  // The wait before "Link copied" goes away.
  copied: undefined,
};

const congressNow = () => {
  const { congresses } = state.index;
  return congresses.find(({ congress }) => String(congress) === state.view.congress) ?? congresses[0];
};

// A button for a group, or for a House list. Only one of them all is picked at a time; the picked one lets go.
const makeChoice = (name, value, title, ...more) => {
  const button = make("button", "bills-group", make("span", "name", title), make("span", "bills-group-count"), ...more);
  button.type = "button";
  button.dataset.value = value;
  button.addEventListener("click", () =>
    changeView({ group: "", house: "", [name]: state.view[name] === value ? "" : value }),
  );
  return make("li", "", button);
};

// Whether it is picked, and its count: "840", or "31 of 840" with a search or a filter.
const renderChoice = (button, picked, count, total) => {
  button.setAttribute("aria-pressed", String(picked === button.dataset.value));
  button.querySelector(".bills-group-count").textContent =
    count === total ? formatCount(total) : `${formatCount(count)} of ${formatCount(total)}`;
};

// The groups as buttons, in place of the page's plain list. They are made once and then only changed, so the one with
// the focus keeps it.
const makeGroupButtons = (ended) => {
  byId("bills-groups").replaceChildren(
    ...groupsOf(ended).map(({ group, title, meaning }) =>
      makeChoice("group", group, title, make("span", "bills-group-meaning", meaning)),
    ),
  );
};

const renderGroups = (picked, counts, totals) => {
  const { ended } = congressNow();
  if (state.groupsEnded !== ended) makeGroupButtons(ended);
  state.groupsEnded = ended;
  for (const button of document.querySelectorAll("#bills-groups button")) {
    const { value: group } = button.dataset;
    renderChoice(button, picked, counts[group] ?? 0, totals[group] ?? 0);
  }
};

// The House's lists above the groups: they are not groups, and a bill on one is in its group too. A list that is still
// there keeps its button, and so the focus, when its title or its count changes. The counts wait for the bills.
const renderHouseLists = (houseLists, picked) => {
  const box = byId("bills-house-lists");
  const buttons = new Map([...box.querySelectorAll("button")].map((button) => [button.dataset.value, button]));
  const matching = new Set(state.matching);
  for (const { weekOf, title, entries } of houseLists) {
    if (!buttons.has(weekOf)) box.append(makeChoice("house", weekOf, title));
    const button = buttons.get(weekOf) ?? box.lastElementChild.firstElementChild;
    buttons.delete(weekOf);
    button.querySelector(".name").textContent = title;
    renderChoice(button, picked, entries?.filter((entry) => matching.has(entry)).length ?? 0, entries?.length ?? 0);
    if (!entries) button.querySelector(".bills-group-count").textContent = "";
  }
  for (const button of buttons.values()) button.parentElement.remove();
  setVisible("bills-house", houseLists.length > 0);
  // A timer waits for 24 days at most, and a list is of this week or the next two.
  clearTimeout(state.houseTurn);
  const turn = nextHouseTurn(state.index, Date.now());
  if (turn < Infinity) state.houseTurn = setTimeout(keepHouseListsCurrent, turn - Date.now());
};

const houseListsNow = () => {
  const now = congressNow();
  return houseListsAt(state.index, now, Date.now(), state.lists.get(now.congress)?.entries);
};

const cell = (tag, role, label, className, ...children) => {
  const element = make(tag, className, ...children);
  element.setAttribute("role", role);
  if (label) element.dataset.label = label;
  return element;
};

const renderRow = (entry) => {
  const { bill, others } = entry;
  const link = make("a", "bills-headline", bill.title || billNumber(bill));
  link.href = `/b/${encodeURIComponent(bill.guid)}`;
  const { title: groupTitle } = groupsOf(congressNow().ended).find(({ group }) => group === bill.group) ?? {};
  const number = cell("th", "rowheader", "", "bills-number", billNumber(bill));
  number.scope = "row";
  if (others.length > 0) number.append(make("span", "bills-also", `Also ${others.map(billNumber).join(", ")}`));
  const headline = cell("td", "cell", "", "", link);
  // With a group picked, every row is in it. On a House list it says how far the bill got.
  if (groupTitle && !state.view.group) headline.append(make("span", "bills-row-group", groupTitle));
  const latest = bill.latestAction ?? {};
  const row = make(
    "tr",
    "",
    number,
    headline,
    cell("td", "cell", "Topic", "bills-topic", topicsShown(entry, state.view.topic).join(", ")),
    cell("td", "cell", "Introduced", "bills-day", formatDay(bill.introducedDate)),
    cell(
      "td",
      "cell",
      "Latest step",
      "bills-latest",
      ...(latest.text ? [make("span", "bills-step", latest.text)] : []),
      ...(latest.actionDate ? [make("span", "bills-day", formatDay(latest.actionDate))] : []),
    ),
  );
  row.setAttribute("role", "row");
  return row;
};

const renderMore = () => {
  const left = state.rows.length - state.shown;
  setVisible("bills-more", left > 0);
  if (left > 0) byId("bills-more").textContent = `Show ${Math.min(left, PAGE_SIZE)} more`;
};

const renderTable = () => {
  byId("bills-rows").replaceChildren(...state.rows.slice(0, state.shown).map(renderRow));
  for (const header of document.querySelectorAll("#bills-table th[data-sort]")) {
    const isSorted = state.view.sort.replace("-", "") === header.dataset.sort;
    if (isSorted) header.setAttribute("aria-sort", state.view.sort.startsWith("-") ? "descending" : "ascending");
    else header.removeAttribute("aria-sort");
  }
  setVisible("bills-table", state.rows.length > 0);
  setVisible("bills-ai-note", state.rows.length > 0);
  setVisible("bills-empty", state.rows.length === 0);
  renderMore();
};

const FIELDS = {
  congress: "bills-congress",
  search: "bills-search",
  topic: "bills-topic",
  started: "bills-started",
  kind: "bills-kind",
  introducedFrom: "bills-introduced-from",
  introducedTo: "bills-introduced-to",
  latestFrom: "bills-latest-from",
  latestTo: "bills-latest-to",
};

const makeOption = (value, label) => {
  const option = make("option", "", label);
  option.value = value;
  return option;
};

const renderFields = (entries) => {
  const congress = byId("bills-congress");
  congress.replaceChildren(
    ...state.index.congresses.map((entry) => makeOption(entry.congress, `${ordinal(entry.congress)} Congress`)),
  );
  const topic = byId("bills-topic");
  const choices = topicChoices(entries ?? []);
  // A link can name a topic this Congress does not have: it stays picked, and nothing matches it.
  if (state.view.topic && !choices.includes(state.view.topic)) choices.push(state.view.topic);
  topic.replaceChildren(topic.options[0], ...choices.map((name) => makeOption(name, name)));
  for (const [name, id] of Object.entries(FIELDS)) {
    const value = name === "congress" ? String(congressNow().congress) : state.view[name];
    if (byId(id).value !== value) byId(id).value = value;
  }
  byId("bills-ceremonial").checked = state.view.ceremonial === "no";
  byId("bills-filters-label").textContent = filtersText(state.view);
};

// Everything the view decides. Until the list is loaded, the counts are the index's.
const render = () => {
  const now = congressNow();
  const list = state.lists.get(now.congress);
  const houseLists = houseListsNow();
  const { picked, view } = settlePick(state.view, houseLists);
  // Only now is it known whether the page has bills of a list that a link names.
  if (list) state.view = view;
  renderFields(list?.entries);
  byId("bills-checked").textContent = checkedText(state.index.lastCheckedAt, list?.isOld ? Infinity : Date.now());
  if (!list) {
    const counts = Object.fromEntries(now.groups.map(({ group, count }) => [group, count]));
    renderGroups(view.group, counts, counts);
    renderHouseLists(houseLists, view.house);
    return;
  }
  const matching = (state.matching = matchingEntries(list.entries, state.view));
  renderGroups(view.group, countByGroup(matching), countByGroup(list.entries));
  renderHouseLists(houseLists, view.house);
  const inGroup = state.view.group ? matching.filter(({ bill }) => bill.group === state.view.group) : matching;
  const shown = new Set(matching);
  state.rows = sortEntries(picked ? picked.entries.filter((entry) => shown.has(entry)) : inGroup, state.view);
  byId("bills-count").textContent = countText(state.rows.length, list.entries.length);
  const leftOut = list.entries.filter(({ topics }) => topics.length === 0).length;
  byId("bills-left-out").textContent = leftOutText(leftOut);
  setVisible("bills-left-out", Boolean(state.view.topic) && leftOut > 0);
  renderTable();
};

const showError = () => {
  byId("bills-count").textContent = "";
  setVisible("bills-error", true);
};

// Shows the list of the picked Congress, loading it first when it has to. A slower answer for a Congress picked before
// is kept, but not shown, and nor is its error.
const showList = async () => {
  const { congress, ended } = congressNow();
  // Before and after its end a Congress has other groups, so a group kept from another Congress may not be one.
  if (!groupsOf(ended).some(({ group }) => group === state.view.group)) state.view.group = "";
  setVisible("bills-error", false);
  if (!state.lists.has(congress)) {
    state.rows = [];
    for (const id of ["bills-table", "bills-ai-note", "bills-empty", "bills-more", "bills-left-out"]) setVisible(id, false);
    byId("bills-count").textContent = "Loading bills…";
    render();
    const list = await loadEntries(state.index, congress).catch(() => null);
    if (list) state.lists.set(congress, list);
    if (congressNow().congress !== congress) return;
    if (!list) return showError();
  }
  render();
};

const changeView = (change) => {
  // The search is taken along, as it may have been typed just before another filter was changed.
  Object.assign(state.view, { search: byId("bills-search").value }, change);
  state.shown = PAGE_SIZE;
  if ("congress" in change) showList();
  else render();
  history.replaceState(null, "", viewAddress(`${location.pathname}${location.search}`, state.view));
};

// A House list begins its week, and stops counting, by itself while the page is open. The table is left as it is, unless
// it shows a list that is gone.
const keepHouseListsCurrent = () => {
  if (!state.index) return;
  const focused = document.activeElement;
  const houseLists = houseListsNow();
  const { house } = settlePick(state.view, houseLists).view;
  if (house === state.view.house) renderHouseLists(houseLists, house);
  else changeView({ house });
  // The keyboard and a screen reader go on from the count when what they were on went away.
  if (focused !== document.activeElement) byId("bills-count").focus();
};

const copyLink = async () => {
  // The Congress is always named, so the link shows the same bills once another one has begun.
  const view = { ...state.view, congress: String(congressNow().congress) };
  await navigator.clipboard.writeText(viewAddress(`${location.origin}${location.pathname}`, view));
  // The button says it to the eye, the status next to it to a screen reader.
  byId("bills-copy").textContent = byId("bills-copied").textContent = "Link copied";
  clearTimeout(state.copied);
  state.copied = setTimeout(() => {
    byId("bills-copy").textContent = "Copy link to this view";
    byId("bills-copied").textContent = "";
  }, 3000);
};

const showMore = () => {
  const from = state.shown;
  state.shown += PAGE_SIZE;
  byId("bills-rows").append(...state.rows.slice(from, state.shown).map(renderRow));
  renderMore();
  // The keyboard and a screen reader go on from the first new bill.
  byId("bills-rows").children[from].querySelector("a").focus();
};

const load = async (options) => {
  state.index = await loadJson("index.json", options);
  setVisible("bills-tools", true);
  setVisible("bills-copy", Boolean(navigator.clipboard));
  await showList();
};

const start = () => {
  setVisible("bills-list", true);
  state.view = readView(location.hash);
  for (const [name, id] of Object.entries(FIELDS)) {
    let wait;
    // A pause after each key, so a long word is searched, and read out, once.
    byId(id).addEventListener(name === "search" ? "input" : "change", ({ target }) => {
      clearTimeout(wait);
      wait = setTimeout(() => changeView({ [name]: target.value }), name === "search" ? 200 : 0);
    });
  }
  byId("bills-ceremonial").addEventListener("change", ({ target }) =>
    changeView({ ceremonial: target.checked ? "no" : "" }),
  );
  byId("bills-clear").addEventListener("click", () => {
    changeView({ ...EMPTY_VIEW, congress: state.view.congress });
  });
  for (const header of document.querySelectorAll("#bills-table th[data-sort]")) {
    header.querySelector("button").addEventListener("click", () =>
      changeView({ sort: nextSort(header.dataset.sort, state.view.sort) }),
    );
  }
  byId("bills-more").addEventListener("click", showMore);
  byId("bills-retry").addEventListener("click", () => {
    setVisible("bills-error", false);
    // The index may name a file that is gone by now.
    load({ cache: "reload" }).catch(showError);
  });
  byId("bills-copy").addEventListener("click", () => copyLink().catch(() => undefined));
  // The filters fold away on a narrow window, and are always there on a wide one.
  const isWide = matchMedia("(min-width: 48em)");
  const foldFilters = () => (byId("bills-filters").open = isWide.matches);
  isWide.addEventListener("change", foldFilters);
  foldFilters();
  // A link to another view of this page, or the Back button.
  addEventListener("hashchange", () => {
    if (!state.index) return;
    state.view = readView(location.hash);
    state.shown = PAGE_SIZE;
    showList();
  });
  // A timer can be late after the computer slept.
  document.addEventListener("visibilitychange", keepHouseListsCurrent);
  byId("bills-count").textContent = "Loading bills…";
  load().catch(showError);
};

if (byId("bills-list")) start();
