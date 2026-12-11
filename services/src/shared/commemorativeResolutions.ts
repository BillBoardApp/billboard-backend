import { normalizeBillTypeCode, plainBillGuid, type BillTypeCode } from "./billCompanions";

/**
 * Ceremonial ("commemorative") resolutions: simple and concurrent resolutions that designate a day or
 * week, recognize a group, or honor or congratulate someone. They change no law and lead the Bills list
 * whenever several are introduced at once (feature review 2026-10-28, S6). The server tags them so they
 * get no topics and no life areas (topics too since 2026-10-29: a card still showed a followed topic), keep
 * their first-publication date, and stay out of "new bill" pushes, topic and
 * life-area matches and the Weekly Brief's "Worth a quick look". The stored processed bill keeps the
 * summarizer's labels; the manifest row, GET /processed-bill and userMatcher's matching leave them out.
 *
 * The test is deliberately narrow:
 * - Only simple and concurrent resolutions (H.Res., S.Res., H.Con.Res., S.Con.Res.). Bills and joint
 *   resolutions can become law, so a "Designating the facility..." bill is never tagged.
 * - The title must open with a ceremonial verb. Congress's official title is used when present; without
 *   it, the generated headline, which uses the plain form ("Recognize Community Health Workers Week").
 *   Since 2026-10-29 the openings include "Encouraging the recognition of" (BILLS-119hres1572, a card seen
 *   in the app), "Expressing support for July to be designated as", "Commending" and a leading
 *   "A resolution" or "A concurrent resolution", which official titles also use for a day, a month or an anniversary.
 * - A title that also condemns, censures, impeaches, disapproves, calls on or urges anyone, or expresses
 *   "the sense of" a chamber, is not ceremonial and is never tagged, even when it opens with "Recognizing".
 * - Since 2026-12-11 (a review that read every tagged resolution), neither is a title that takes a policy position
 *   in a few anchored wordings (POLICY_POSITION_RE): it recognizes that a claim holds, or a need; recognizes something
 *   as a threat, crisis, problem or priority, or a genocide; encourages Congress or the Government to pass or fund
 *   something; states the duty of the Federal Government; or expresses concern.
 * - A headline that decides (there is no official title) is a paraphrase: "Recognize Overdose Awareness Day
 *   and fight the opioid crisis", "Celebrate Jimmy Lai and Free Hong Kong Activists". One that also asks to
 *   free, fight, stop or defend, or adds "and support ...", is not ceremonial either: an official title
 *   would ask through "calling on" or "urging", which the rule above catches, but the headline drops them.
 * - Since 2026-10-29 (second review round), a deciding headline is also ceremonial when it opens Make,
 *   Declare, Create, Name or Support (or Making, Declaring, Creating, Naming, Supporting) or National and names a day,
 *   week, month or year ("Make May ALS Awareness Month", "Declare National Clean Energy Week"), with the same
 *   exclusions and the same free, fight, stop and defend guard. A period that counts or dates ("this year", "every
 *   day", "within a week", "a 40-hour work week", "Election Day") does not designate one. Official titles are not
 *   held to this clause, but Congress's titles for the bills it tags use more openings than the verbs above
 *   ("Supports the designation of", "Expressing support for designation of", "Supporting the mission and goals of",
 *   "Raising awareness ... by designating", "A concurrent resolution supporting ..."; govinfo BILLSTATUS and bill text,
 *   read 2026-10-29). Those openings are tagged too, so a re-summary that stores the official title keeps such a bill
 *   tagged.
 * - A curated override stands over all of the above (CURATED_OVERRIDES, by guid), for the bill and for an identical
 *   companion it is carried to (CURATED_OVERRIDE_COMPANIONS). A bill held for review is not tagged until it has been
 *   reviewed, whatever its titles (HELD_FOR_REVIEW).
 *
 * Why a curated list: no wording rule separates every ceremonial resolution from one that takes a policy position. A
 * "Recognizing the importance of ..." title can honor an anniversary or argue for a national priority, and a headline
 * can paraphrase away the "calling on" that would mark it. Where the title rule and a reading of the bill's text
 * disagree, the project reviews the bill and records the result here by guid, with a one-line reason, so that the
 * label does not flip when a re-summary changes the title. The test is the same for every bill: ceremonial means it
 * designates a day, week, month or year, or recognizes, honors or commemorates, and asks no one to act; a resolution
 * that also urges a policy, calls its cause a national priority or recognizes a denial of rights is not ceremonial.
 */

/**
 * Curated overrides of 2026-10-29 and 2026-12-11 on borderline resolutions (RUNBOOK 4.12), keyed by plain guid: true is
 * ceremonial. They hold whichever title decides: the headline now, and Congress's official title once the bill is
 * summarized again (billSummarizer stores it, from the bill text or else Congress's title), which a new version may do
 * at its next write. The first five are the headline-decided rows the relabel's review read as borderline. No title
 * rule decides all five as the review did, because their official titles (govinfo BILLSTATUS, read 2026-10-29) say
 * otherwise:
 * - BILLS-119hres48, "Honor MLK and celebrate diversity", is ceremonial; officially "Honoring Reverend Dr. Martin
 *   Luther King, Jr., by celebrating diversity, promoting tolerance, and condemning hate.", which "condemning" keeps
 *   out of the rule.
 * - BILLS-119hres862, "Honor Buffalo Soldiers with commemorative stamp", is ceremonial; officially "Expressing the
 *   sense of the House of Representatives that a commemorative postage stamp should be issued in honor of the Buffalo
 *   Soldiers.", a sense of the House.
 * - BILLS-119hres1365, "Recognize ARFID as serious eating disorder", is not; officially "Recognizing ... (ARFID) as a
 *   serious feeding and eating disorder and acknowledging the urgent need ..." for awareness, research and care.
 * - BILLS-119hconres107, "Recognizing gun violence as a serious problem on America's 250th birthday", is not;
 *   officially "Recognizing the importance of saving lives, reducing gun violence, and strengthening public safety as
 *   the United States celebrates its 250th anniversary.", which no wording test tells from a ceremonial "Recognizing
 *   the importance of".
 * - BILLS-119hres1304, "Honoring DC military members denied voting rights", is not; officially "Recognizing on Memorial
 *   Day, May 25, 2026, the denial of voting representation in Congress and full local self-government through
 *   statehood for ..." the District's servicemembers and veterans.
 * On 2026-10-29 a wording rule ("Recognize X as a serious ...", a headline naming statehood, voting rights or a
 * priority) would have decided hres1365 and hres1304 only, and untagged resolutions nobody had reviewed. The rest are
 * the second review round of 2026-10-29, on the look-alikes the pull request asked about, each against what its titles
 * decide. On 2026-12-11, after a review that read every tagged resolution, the anchored wordings of POLICY_POSITION_RE
 * were added (they now also untag hres1365's, hconres112's and hres1528's titles), and the bills they do not catch were
 * listed below by guid. Add a guid only after such a review, with its date and reason.
 */
const CURATED_OVERRIDES: ReadonlyMap<string, boolean> = new Map([
  // 2026-10-29, first round: the five rows the relabel's review read as borderline.
  ["BILLS-119hres48", true],
  ["BILLS-119hres862", true],
  ["BILLS-119hres1365", false],
  ["BILLS-119hconres107", false],
  ["BILLS-119hres1304", false],
  // 2026-10-29, second round. Not ceremonial: a policy goal's importance or a need (hconres107).
  ["BILLS-119hres955", false], // "Recognizing the importance of a continued commitment to ending pediatric HIV ..."
  ["BILLS-119hconres112", false], // "Recognizing the need to improve physical access to ... federally funded facilities"
  // Ceremonial: the yearly Equal Pay Day resolutions, so no title (a "disparity", a "wage gap") can untag them.
  ["BILLS-119hconres81", true], // Equal Pay Day: "Recognizing the significance of equal pay and the disparity ..."
  ["BILLS-119hconres42", true], // Equal Pay Day: "Recognizing wage gap for Black women"
  ["BILLS-119sconres36", true], // Equal Pay Day: "Recognizing wage gap between men and Black women"
  ["BILLS-119hconres114", true], // Equal Pay Day: "Recognizing ... the disparity in wages paid to ... Black women."
  ["BILLS-119hconres56", true], // Equal Pay Day: "Recognizing ... the disparity in wages paid to Latina women ..."
  ["BILLS-119hconres123", true], // Equal Pay Day: "Recognizing the disparity in wages paid to Latinas ..."
  ["BILLS-119hres829", true], // Equal Pay Day: "Recognizing ... the pay disparity between disabled women and ... men."
  // 2026-10-29, second round. Not ceremonial, as hres1304 and hres1365: a denial of rights, a national priority.
  ["BILLS-119hres440", false], // hres1304's headline, "Honoring DC military members denied voting rights", for 2025
  ["BILLS-119hres1528", false], // "Recognize suicide prevention as a national health priority"
  // Ceremonial, like hres48, though the headline fights or stops hate and the official title calls on or condemns.
  ["BILLS-119sres738", true], // "Celebrate Jewish American Heritage Month and fight hate"
  ["BILLS-119hres819", true], // "Honoring Indian Americans and stopping racism against them"
  // 2026-12-11, the maintainers' answers to the review's open questions: ceremonial, whatever a title says.
  // Hawaiian History Month: a heritage month; its Federal trust responsibility wording is standard.
  ["BILLS-119hres787", true], // "Expressing support for the designation of September 2025 as Hawaiian History..."
  ["BILLS-119hres1590", true], // "Expressing support for the designation of September 2026 as Hawaiian History..."
  ["BILLS-119sres419", true], // "Expressing support for the designation of September 2025 as Hawaiian History..."
  // The Louisville shootings anniversary, a memorial (it was held).
  ["BILLS-119hres329", true], // "Commemorating the second anniversary of the shootings that occurred in..."
  // LGBTQ+ Servicemembers and Veterans Day, an observance.
  ["BILLS-119hres1572", true], // "Encouraging the recognition of a National LGBTQ+ Servicemembers and Veterans Day."
  ["BILLS-119sres408", true], // "Recognizing September 20, 2025, as National LGBTQ+ Servicemembers and Veterans Day."
  ["BILLS-119sres868", true], // "Recognizing September 20, 2026, as National LGBTQ+ Servicemembers and Veterans Day."
  // Gun Violence Awareness Day and Month, and National Shooting Sports Month: observances.
  ["BILLS-119sres756", true], // "Recognize Gun Violence Awareness Day and Month"
  ["BILLS-119hres457", true], // "Expressing support for the designation of June 6, 2025, as National Gun Violence..."
  ["BILLS-119sres260", true], // "Expressing support for the designation of June 6, 2025, as National Gun Violence..."
  ["BILLS-119hres1342", true], // "Expressing support for the designation of June 5, 2026, as National Gun Violence..."
  ["BILLS-119hres1477", true], // "Honoring the contributions of small manufacturers of firearms to the economy..."
  // Abortion Provider Appreciation Day 2025 and 2026 (sconres9 was held; sconres28, whose text condemns, is not
  // ceremonial).
  ["BILLS-119hconres18", true], // "Recognize Abortion Providers Appreciation Day"
  ["BILLS-119hconres78", true], // "Honor Abortion Providers Day"
  ["BILLS-119sconres9", true], // "Recognize abortion providers on March 10"
  // Observances and honors a reviewer had raised.
  ["BILLS-119hres1225", true], // "Commending the Islamic Republic of Pakistan for its efforts to facilitate peace..."
  ["BILLS-119hres219", true], // "Recognizing the contributions of the Charles B. Rangel Graduate Fellowship..."
  ["BILLS-119hres225", true], // "Supporting the designation of March as Autoimmune Awareness Month and supporting..."
  ["BILLS-119sres210", true], // "Honoring and commending the 80th anniversary of the Blinded Veterans Association."
  ["BILLS-119sres437", true], // "Honoring the pilots, maintainers, analysts, sailors, support aircraft, and..."
  ["BILLS-119sres482", true], // "Recognizing the week of November 3 through November 7, 2025, as National Veterans..."
  ["BILLS-119sres509", true], // "Designating October 16, 2025, and October 16, 2026, as World Food Day."
  ["BILLS-119sres540", true], // "Recognizing Human Rights Day on December 10, 2025, and commemorating the 77th..."
  ["BILLS-119sres580", true], // "Honor cops who protected Capitol on January 6"
  ["BILLS-119sres587", true], // "National School Choice Week"
  ["BILLS-119sres613", true], // "A resolution recognizing the Army-Navy football game as America’s Game."
  ["BILLS-119sres762", true], // "Supporting the designation of the second Friday in June as National Service and..."
  ["BILLS-119sres933", true], // "Expressing support for the designation of October 2026 as National Dyslexia..."
  ["BILLS-119sres958", true], // "Recognizing the week of November 9 through November 13, 2026, as National..."
  // Twins of sres738, hres862 and hres819, ceremonial since 2026-10-29.
  ["BILLS-119sres246", true], // "Recognizing the significance of Jewish American Heritage Month and calling on..."
  ["BILLS-119hres352", true], // "Calling on elected officials and civil society leaders to counter antisemitism..."
  ["BILLS-119hres1251", true], // "Fight antisemitism and celebrate Jewish-American contributions"
  ["BILLS-119hres1565", true], // "Expressing the sense of the House of Representatives that the United States..."
  ["BILLS-119hres69", true], // "Celebrating Hindu Americans, condemning attacks on Hindu places of worship..."
  // Equal Pay Day, as hconres81 and the others, and look-alikes of hres48 and hres862, so no title can untag them.
  ["BILLS-119hconres21", true], // "Recognizing the significance of equal pay and the disparity between wages paid..."
  ["BILLS-119hres1637", true], // "Recognizing the significance of equal pay and the pay disparity between disabled..."
  ["BILLS-119sconres41", true], // "Recognizing the significance of equal pay and the disparity in wages paid to..."
  ["BILLS-119hres1004", true], // "Honor MLK and stand against hate"
  ["BILLS-119hres1077", true], // "Honor a Black Army pioneer with a stamp"
  // 2026-12-11, the review that read every tagged resolution: not ceremonial, by the maintainers' decision. Each takes
  // a policy or political position in its text that the guards (NOT_CEREMONIAL_RE, POLICY_POSITION_RE, below) do not
  // catch by its title, today or after a re-summary. The deciding title:
  ["BILLS-119hres475", false], // "Supporting the designation of Family Month."
  ["BILLS-119hres1338", false], // "Supporting the designation of June as Family Month."
  ["BILLS-119hres333", false], // "Recognizing the enduring cultural and historical significance of emancipation in..."
  ["BILLS-119hres1180", false], // "Recognizing the enduring cultural and historical significance of emancipation in..."
  ["BILLS-119hres1087", false], // "Recognizing community water fluoridation as a safe, effective public health inte..."
  ["BILLS-119hres1168", false], // "Recognizing U.S. Immigration and Customs Enforcement for their work in protectin..."
  ["BILLS-119hres1208", false], // "Expressing support for honoring Earth Day, and for other purposes."
  ["BILLS-119hres1245", false], // "Recognizing the importance of the Greenhouse Gas Reporting Program to protect th..."
  ["BILLS-119hres1290", false], // "Recognizing the significant and often overlooked behavioral health needs experie..."
  ["BILLS-119hres1382", false], // "Celebrating the historic anniversary of the June 24, 2022, decision of the Supre..."
  ["BILLS-119hres1383", false], // "Commemorating the one-year anniversary of the enactment of the Working Families..."
  ["BILLS-119hres1497", false], // "Commemorating the 13 United States servicemembers killed at Abbey Gate during an..."
  ["BILLS-119hres1569", false], // "Recognizing the importance of protecting continuous Medicaid coverage for indivi..."
  ["BILLS-119hres1584", false], // "Honoring 50 years of the Hyde Amendment"
  ["BILLS-119hres1672", false], // "Recognizing violence against women in politics as a global phenomenon and suppor..."
  ["BILLS-119hres206", false], // "Recognizing the importance of stepped-up basis under section 1014 of the Internal..."
  ["BILLS-119hres37", false], // "Recognizing the 4th anniversary of the Trump administration’s Secretary of the Air..."
  ["BILLS-119hres57", false], // "Recognizing the benefits of natural gas to the United States economy and environme..."
  ["BILLS-119hres586", false], // "Recognizing and applauding President Trump for brokering a peace agreement betwee..."
  ["BILLS-119hres7", false], // "Recognizing the importance of access to comprehensive, high-quality, life-affirming..."
  ["BILLS-119hres754", false], // "Recognizing the psychological impact of immigration enforcement overreach on indi..."
  ["BILLS-119hres764", false], // "Recognizing the continuing disparities in Black youth mental health access and tr..."
  ["BILLS-119hres880", false], // "Recognizing the strategic value of the historical partnership between the United..."
  ["BILLS-119sconres28", false], // "Expressing support for the recognition of March 10, 2026, as Abortion Provider..."
  ["BILLS-119sres112", false], // "Recognizing the partnership between the United States and Ukraine."
  ["BILLS-119sres23", false], // "Recognizing the 4th anniversary of the Trump administration’s Secretary of the Air..."
  ["BILLS-119sres30", false], // "Honoring Mississippi's Gestational Age Act."
  ["BILLS-119sres343", false], // "Recognizing the important work of the United States Preventive Services Task Force."
  ["BILLS-119sres445", false], // "Congratulating President Donald J. Trump for achieving peace in the Middle East."
  ["BILLS-119sres652", false], // "Recognizing the importance of the United States-Japan Alliance and welcoming the..."
  ["BILLS-119sres787", false], // "Celebrating the Dobbs abortion decision anniversary"
  ["BILLS-119sres912", false], // "Honoring the Hyde Amendment's 50-year history"
  ["BILLS-119hres1093", false], // "Recognize Bhutanese refugee suffering and push for peace"
  ["BILLS-119hres1289", false], // "Recognizing Palestinian Nakba and refugee rights"
  ["BILLS-119hres409", false], // "Recognizing Palestinian Nakba and refugee rights"
  ["BILLS-119hres629", false], // "Honor Dr. Farmer, commit to global health care for poor countries"
  ["BILLS-119sres796", false], // "Celebrating America's 250th birthday and immigrant rights"
  ["BILLS-119hres1147", false], // "Recognizing the United States legacy of dismissed pain and denied autonomy in wo..."
  ["BILLS-119hres1404", false], // "Recognizing the 250th Anniversary of the United States and reaffirming the impor..."
  ["BILLS-119hres1409", false], // "Recognizing the upcoming 250th anniversary of the United States of America and r..."
  ["BILLS-119hres1418", false], // "Honoring the life and legacy of Father Stan, a prominent human rights activist w..."
  ["BILLS-119hres154", false], // "Commemorating the heroic sacrifices of the people of Ukraine 3 years after Russia..."
  ["BILLS-119hres158", false], // "Recognizing three years of Ukraine defending its sovereign territory against the..."
  ["BILLS-119hres431", false], // "Recognizing the importance of the Arctic Council and reaffirming the commitment o..."
  ["BILLS-119hres561", false], // "Honoring the life and legacy of Father Stan, a prominent human rights activist wh..."
  ["BILLS-119hres841", false], // "Expressing support for the recognition and commemoration of the Sikh Genocide of..."
  ["BILLS-119sres167", false], // "Recognizing the importance of the Arctic Council and reaffirming the commitment o..."
  ["BILLS-119sres291", false], // "Celebrating the June 2025 North Atlantic Treaty Organization Summit in the Hague..."
  ["BILLS-119sres310", false], // "Recognizing Tunisia’s leadership in the Arab Spring and expressing support for up..."
  ["BILLS-119sres350", false], // "Recognizing widespread decades-long human rights abuses in Eritrea, including ind..."
  ["BILLS-119sres462", false], // "Recognizing Nobel Prize winner María Corina Machado and reaffirming support for d..."
  ["BILLS-119sres657", false], // "Commending Taiwan on the 30th anniversary of its first direct presidential electi..."
  ["BILLS-119sres814", false], // "Recognizing the importance of independent living and economic self-sufficiency fo..."
  ["BILLS-119sres835", false], // "Celebrating the July 2026 North Atlantic Treaty Organization Summit in Ankara, Tü..."
]);

/**
 * Bills a curated override covers through the bill it was made for, keyed by plain guid: not an override of their
 * own, and named as such (curatedOverrideCompanionOf). Each is a published companion pair (BILL_COMPANION_GROUPS)
 * that CRS lists as identical, and the Weekly Brief shows such a pair as one item, ceremonial when either member is
 * (weeklyDigestBuilder companionGroupCandidate).
 * - BILLS-119sconres34, "Recognizing gun violence as a public health problem on America's 250th birthday", follows
 *   hconres107 ("A concurrent resolution recognizing the importance of saving lives, ..."). Tagged by its headline, it
 *   would take hconres107's topics out of the Brief whenever both bills are in it. The review kept it so on 2026-10-29
 *   (second round).
 * - BILLS-119sconres16, "Recognizing Black Women's Equal Pay Day", follows hconres42, an Equal Pay Day resolution
 *   overridden as ceremonial so that no title can untag it (2026-10-29, second round). Its own official
 *   title, "A concurrent resolution recognizing the significance of equal pay and the disparity in wages paid to men
 *   and to Black women.", is the one sconres36's decision guards against.
 */
const CURATED_OVERRIDE_COMPANIONS: ReadonlyMap<string, string> = new Map([
  ["BILLS-119sconres34", "BILLS-119hconres107"],
  ["BILLS-119sconres16", "BILLS-119hconres42"],
]);

/**
 * Bills held for review (RUNBOOK 4.12, "Held for review"), keyed by plain guid: not tagged, whatever their titles,
 * until they are reviewed (then a guid in CURATED_OVERRIDES). The holds of 2026-10-29 are bills a title rule tagged
 * (most by the day, week and month clause) while their text takes a policy position the guard does not catch, the kind
 * the curated overrides record as not ceremonial (hconres107, hres1365, hres1304, hres955, hconres112, hres440,
 * hres1528); they stayed as they were in production. The holds of 2026-12-11 untag bills that were tagged until then:
 * twins of held or overridden bills, borderline rows (judged from their stored summaries, not the bill text), two rows
 * POLICY_POSITION_RE untags today, held so that a later title cannot tag them. Held, a
 * bill keeps its topics and life areas on its row, from GET /processed-bill and in push matching. A reason's quote is
 * from the bill text (govinfo, read 2026-10-29) unless marked as a summary's; a "Borderline" reason quotes the deciding
 * title.
 */
const HELD_FOR_REVIEW: ReadonlyMap<string, string> = new Map([
  // The review of 2026-10-29 (second round).
  ["BILLS-119hconres53", "Support World Contraception Day and birth control access: a sense of the House on access"],
  ["BILLS-119hres375", "Renewable Fuels Month: its processed bill says it also sets up an E-15 council"],
  ["BILLS-119hres390", "Foster Care Month: 'encouraging Congress to implement policy' (official title)"],
  // The review of the second round's build (2026-10-29), from the bill text rather than the headline's paraphrase.
  ["BILLS-119hres756", "Voting Rights Month 2025: 'encourages Congress to pass' the Freedom to Vote Act"],
  ["BILLS-119sres854", "Voting Rights Month 2026: encourages Congress to pass voting rights legislation (its summary)"],
  ["BILLS-119hres662", "Black Breastfeeding Week: 'Congress must fully support and encourage policies'"],
  ["BILLS-119hres535", "Public Safety Awareness Day: 'commits to advancing policies that strengthen law enforcement'"],
  ["BILLS-119hres441", "Mental Health Awareness Month: 'declares mental health a national priority'"],
  [
    "BILLS-119sres743",
    "Children's Mental Health Week: 'urges youth mental health be categorized as a national priority'",
  ],
  ["BILLS-119hres524", "Sickle Cell Awareness Day 2025: 'commits to ensuring equitable access'; calls on HHS"],
  ["BILLS-119sres292", "Sickle Cell Awareness Day 2025: 'commits to ensuring equitable access'; calls on HHS"],
  ["BILLS-119hres1371", "Sickle Cell Awareness Day 2026: 'commits to ensuring equitable access'; calls on HHS"],
  ["BILLS-119sres780", "Sickle Cell Awareness Day 2026: 'commits to ensuring equitable access'; calls on HHS"],
  ["BILLS-119hres891", "Rural Health Day: 'a commitment to advancing policies to improve health care accessibility'"],
  ["BILLS-119hres1260", "AANHPI Mental Health Day: encourages health agencies 'to adopt laws, policies'"],
  ["BILLS-119sres714", "AANHPI Mental Health Day: encourages health agencies 'to adopt laws, policies'"],
  ["BILLS-119hres1039", "Black HIV/AIDS Awareness Day: asks HHS to prioritize Minority AIDS Initiative grants"],
  ["BILLS-119hres684", "Firearm Suicide Prevention Day: safe storage of firearms (hconres107's subject)"],
  ["BILLS-119hres523", "ASK Day 2025: secure storage of guns; professionals to discuss gun ownership with patients"],
  ["BILLS-119hres1373", "ASK Day 2026: secure storage of guns; professionals to discuss gun ownership with patients"],
  ["BILLS-119hres1514", "988 Day: 'Recognizing suicide as a serious public health problem' (hres1528's framing)"],
  ["BILLS-119sres853", "988 Day, the Senate's: hres1514's twin, held with it"],
  [
    "BILLS-119hres1024",
    "Human Trafficking Prevention Month: 'urges ... secure borders, effective immigration enforcement'",
  ],
  ["BILLS-119hres735", "American Families Month: 'calls for policies that support nuclear families'"],
  ["BILLS-119hres753", "Peace Month: 'calls on Congress to promote peace' (its official title says so too)"],
  [
    "BILLS-119hres843",
    "Day of Political Prisoners: Government efforts to 'hold accountable those regimes', 'urges it to continue'",
  ],
  ["BILLS-119sres640", "International Women's Day: 'urges the United States Government'; 'to pursue policies'"],
  [
    "BILLS-119sres643",
    "Detransition Awareness Day: 'commits to fostering the biological reality of young men and women'",
  ],
  // 2026-12-11, the review that read every tagged resolution: tagged until then, untagged while held. Twins of the
  // bills above and of the ones overridden on 2026-10-29; borderline rows (the review read their stored summaries,
  // not the bill text).
  [
    "BILLS-119hres1542",
    "Voting Rights Month 2026 (House): sres854's title word for word; encourages Congress to pass voting rights legislation (summary)",
  ],
  [
    "BILLS-119sres390",
    "Voting Rights Month 2025 (Senate): encourages Congress to pass voting rights legislation (summary), as hres756",
  ],
  [
    "BILLS-119sres249",
    "Mental Health Awareness Month 2025: 'declares mental health a national priority' (summary), as hres441",
  ],
  [
    "BILLS-119hres1329",
    "Mental Health Awareness Month 2026: 'declares mental health a national priority' (summary), as hres441",
  ],
  [
    "BILLS-119sres251",
    "Children's Mental Health Week 2025: sres743's 2025 twin (bill text to check for the priority clause)",
  ],
  [
    "BILLS-119hres407",
    "AANHPI Mental Health Day 2025: encourages agencies 'to adopt laws, policies, and guidance' (summary), as hres1260",
  ],
  ["BILLS-119sres208", "AANHPI Mental Health Day 2025, the Senate's: sres714's 2025 twin"],
  ["BILLS-119hres1673", "Rural Health Day 2026: 'commits to advancing policies' (summary), as hres891"],
  [
    "BILLS-119sres507",
    "Rural Health Day 2025, the Senate's: commitment to improving access and affordability, as hres891",
  ],
  [
    "BILLS-119sres966",
    "Rural Health Day 2026, the Senate's: commitment to improving access and affordability, as hres891",
  ],
  ["BILLS-119hres1491", "Black Breastfeeding Week 2026: calls on Congress to support policies, as hres662"],
  [
    "BILLS-119sres472",
    "Day of Political Prisoners (Senate): urges the Government to hold regimes accountable, as hres843",
  ],
  ["BILLS-119hres224", "Detransition Awareness Day (House): malpractice and HHS guideline asks, sres643's subject"],
  [
    "BILLS-119hres1020",
    "Borderline (review of 2026-12-11, stored summary): 'Honor Trump for Greenland military control agreement'",
  ],
  [
    "BILLS-119hres1188",
    "Borderline (review of 2026-12-11, stored summary): 'Recognize lifeguards as first responders'",
  ],
  ["BILLS-119hres1478", "Borderline (review of 2026-12-11, stored summary): 'Recognize the Simele Massacre of 1933'"],
  [
    "BILLS-119hres799",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing President Donald J. Trump’s Role as a Transformational Peace...'",
  ],
  [
    "BILLS-119sres281",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating the 95th anniversary of the enactment of the Tariff Act of...'",
  ],
  [
    "BILLS-119sres326",
    "Borderline (review of 2026-12-11, stored summary): 'Remembering the 33rd anniversary of the bombing of the Embassy of Israel...'",
  ],
  [
    "BILLS-119sres890",
    "Borderline (review of 2026-12-11, stored summary): 'Remembering, on the 105th anniversary of the Chinese Communist Party, th...'",
  ],
  [
    "BILLS-119hres1120",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the recognition of March 14, 2026, as Black Midwives Day and...'",
  ],
  [
    "BILLS-119hres1183",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week of April 11 through April 17, 202...'",
  ],
  [
    "BILLS-119hres1190",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of April 19 through April 25, 2026, as Nation...'",
  ],
  [
    "BILLS-119hres1222",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the designation of the week of April 24 through April 30 as...'",
  ],
  [
    "BILLS-119hres1273",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring mothers, and recognizing the significance of motherhood and the...'",
  ],
  [
    "BILLS-119hres129",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of February 9, 2025, as the first...'",
  ],
  [
    "BILLS-119hres1358",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring the victims and survivors of the December 13, 2025, mass shooti...'",
  ],
  [
    "BILLS-119hres1364",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating 10 years since the Pulse nightclub shooting in Orlando, Fl...'",
  ],
  [
    "BILLS-119hres1425",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring Transportation Security Officers for their sacrifice and dedica...'",
  ],
  [
    "BILLS-119hres1583",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of October as National Promotoras...'",
  ],
  [
    "BILLS-119hres1587",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of September 2026 as National Kin...'",
  ],
  [
    "BILLS-119hres1602",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the importance of access to pre-exposure prophylaxis (PrEP)...'",
  ],
  [
    "BILLS-119hres1634",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the recognition of October 26, 2026, as Intersex...'",
  ],
  [
    "BILLS-119hres1643",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the contributions of Hispanic and Latino servicemembers in t...'",
  ],
  [
    "BILLS-119hres1659",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring the life and legacy of Kylie Kupperman and supporting the desig...'",
  ],
  [
    "BILLS-119hres1681",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating and supporting the goals of World AIDS Day.'",
  ],
  [
    "BILLS-119hres169",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the Dominican community’s presence and contributions to Wash...'",
  ],
  [
    "BILLS-119hres175",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the seriousness of polycystic ovary syndrome (PCOS) and expr...'",
  ],
  [
    "BILLS-119hres210",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the goals and ideals of National Women and Girls HIV/AIDS Awa...'",
  ],
  [
    "BILLS-119hres231",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the longstanding and invaluable contributions of Black midwi...'",
  ],
  [
    "BILLS-119hres298",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of April 7, 2025, as World Health...'",
  ],
  [
    "BILLS-119hres331",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the goals and ideals of National Youth HIV/AIDS Awareness Day.'",
  ],
  [
    "BILLS-119hres332",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week of April 11 through April 17, 202...'",
  ],
  [
    "BILLS-119hres402",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring mothers, and recognizing the significance of motherhood and the...'",
  ],
  [
    "BILLS-119hres445",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the goals and ideals of the month of May as Sex Ed For All Mo...'",
  ],
  [
    "BILLS-119hres453",
    "Borderline (review of 2026-12-11, stored summary): 'Designating a day in May 2025, as Disability Reproductive Equity Day.'",
  ],
  [
    "BILLS-119hres461",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the contributions of independent workers and contractors to...'",
  ],
  [
    "BILLS-119hres482",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing World Oceans Day and the need to protect, conserve, maintain...'",
  ],
  [
    "BILLS-119hres512",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of Sunday, June 15, 2025, as Fath...'",
  ],
  [
    "BILLS-119hres514",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating 9 years since the Pulse nightclub shooting in Orlando, Flo...'",
  ],
  [
    "BILLS-119hres515",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating the 90th birthday of His Holiness the Dalai Lama on July 6...'",
  ],
  [
    "BILLS-119hres536",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week including June 23, 2025, as Natio...'",
  ],
  [
    "BILLS-119hres549",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of June 26 as LGBTQI+ Equality Day.'",
  ],
  [
    "BILLS-119hres619",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the goals and ideals of Minority Mental Health Awareness Mont...'",
  ],
  [
    "BILLS-119hres620",
    "Borderline (review of 2026-12-11, stored summary): 'Celebrating the 60th anniversary of Medicaid.'",
  ],
  [
    "BILLS-119hres628",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the 20th anniversary of the Renewable Fuel Standard and its...'",
  ],
  [
    "BILLS-119hres686",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week of September 14, 2025, through Se...'",
  ],
  [
    "BILLS-119hres698",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the victims, survivors, and thousands of other Americans imp...'",
  ],
  [
    "BILLS-119hres717",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring Juan López, a Honduran Catholic leader and human rights advocat...'",
  ],
  [
    "BILLS-119hres724",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the eighth anniversary of Hurricane Maria’s destruction of P...'",
  ],
  [
    "BILLS-119hres771",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of September 2025 as National Kin...'",
  ],
  [
    "BILLS-119hres790",
    "Borderline (review of 2026-12-11, stored summary): 'Designating October 10, 2025, as American Girls in Sports Day.'",
  ],
  [
    "BILLS-119hres804",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the importance of Spanish-language media in the United States.'",
  ],
  [
    "BILLS-119hres809",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of the second Monday in October 2...'",
  ],
  [
    "BILLS-119hres81",
    "Borderline (review of 2026-12-11, stored summary): 'Commending efforts to eradicate the wild poliovirus.'",
  ],
  [
    "BILLS-119hres838",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating the annual celebration of Día de los Muertos in the United...'",
  ],
  [
    "BILLS-119hres898",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing November 2025 as National Family Caregivers Month.'",
  ],
  [
    "BILLS-119hres921",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the 30th anniversary of the Dayton Peace Accords.'",
  ],
  [
    "BILLS-119hres961",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the schools selected as National Blue Ribbon Schools for 202...'",
  ],
  [
    "BILLS-119sconres24",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the 30th anniversary of the Dayton Peace Accords.'",
  ],
  [
    "BILLS-119sres128",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing March 14, 2025, as Black Midwives Day and the longstanding a...'",
  ],
  [
    "BILLS-119sres171",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the goals and ideals of National Youth HIV/AIDS Awareness Day.'",
  ],
  [
    "BILLS-119sres172",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week of April 11 through April 17, 202...'",
  ],
  [
    "BILLS-119sres21",
    "Borderline (review of 2026-12-11, stored summary): 'Designating October 10, 2025, as American Girls in Sports Day.'",
  ],
  [
    "BILLS-119sres273",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the contributions of Black people to the musical heritage of...'",
  ],
  [
    "BILLS-119sres283",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating the 90th birthday of His Holiness the 14th Dalai Lama on J...'",
  ],
  [
    "BILLS-119sres295",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the designation of the week of June 23 through June 29, 2025...'",
  ],
  [
    "BILLS-119sres306",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of June 26 as LGBTQI+ Equality Day.'",
  ],
  [
    "BILLS-119sres358",
    "Borderline (review of 2026-12-11, stored summary): 'Honor Dr. Paul Farmer's work on global health'",
  ],
  [
    "BILLS-119sres364",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the 20th anniversary of the Renewable Fuel Standard and its...'",
  ],
  [
    "BILLS-119sres426",
    "Borderline (review of 2026-12-11, stored summary): 'Designating the week of October 5, 2025, through October 11, 2025, as Re...'",
  ],
  [
    "BILLS-119sres450",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of the second Monday in October 2...'",
  ],
  [
    "BILLS-119sres459",
    "Borderline (review of 2026-12-11, stored summary): 'Honoring the strategic importance of the C5+1 diplomatic platform and re...'",
  ],
  [
    "BILLS-119sres460",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the accomplishments of President Donald J. Trump and recomme...'",
  ],
  [
    "BILLS-119sres505",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the success of the Memphis Safe Task Force.'",
  ],
  [
    "BILLS-119sres522",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating and supporting the goals of World AIDS Day.'",
  ],
  [
    "BILLS-119sres646",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing March 14, 2026, as Black Midwives Day and the longstanding a...'",
  ],
  [
    "BILLS-119sres650",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the heritage, culture, and contributions of American Indian...'",
  ],
  [
    "BILLS-119sres700",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of April 1, 2026, through April 3...'",
  ],
  [
    "BILLS-119sres710",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing Maternal Mental Health Day to raise awareness about maternal...'",
  ],
  [
    "BILLS-119sres841",
    "Borderline (review of 2026-12-11, stored summary): 'Celebrating Ukraine's 35 years of independence'",
  ],
  [
    "BILLS-119sres891",
    "Borderline (review of 2026-12-11, stored summary): 'Designating the week of September 27, 2026, through October 3, 2026, as...'",
  ],
  [
    "BILLS-119sres900",
    "Borderline (review of 2026-12-11, stored summary): 'Expressing support for the designation of the second Monday in October 2...'",
  ],
  [
    "BILLS-119sres934",
    "Borderline (review of 2026-12-11, stored summary): 'Designating October 10, 2026, as American Girls in Sports Day.'",
  ],
  [
    "BILLS-119sres937",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the seriousness of polycystic ovary syndrome (PCOS) and expr...'",
  ],
  [
    "BILLS-119sres947",
    "Borderline (review of 2026-12-11, stored summary): 'Designating September 2026 as National Childhood Cancer Awareness Month.'",
  ],
  [
    "BILLS-119sres978",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating and supporting the goals of World AIDS Day.'",
  ],
  [
    "BILLS-119sres985",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the importance of Promise Neighborhoods in strengthening com...'",
  ],
  ["BILLS-119sres422", "PCOS Awareness Month 2025: the twin of hres175 and sres937, held on 2026-12-11"],
  ["BILLS-119hres919", "World AIDS Day 2025: the same title as hres1681 and sres522, held on 2026-12-11"],
  ["BILLS-119hres1109", "Women and Girls HIV/AIDS Awareness Day: the same title as hres210, held on 2026-12-11"],
  ["BILLS-119sres189", "Fair Chance Jobs Month 2025: the 2025 twin of sres700, held on 2026-12-11"],
  [
    "BILLS-119hres697",
    "Borderline (review of 2026-12-11, stored summary): 'Recognize suicide prevention as important public health issue'",
  ],
  ["BILLS-119hres915", "Borderline (review of 2026-12-11, stored summary): 'Recognize Ukrainian famine as genocide'"],
  [
    "BILLS-119sres737",
    "Borderline (review of 2026-12-11, stored summary): 'Recognize Foster Care Month and Help Kids in Care'",
  ],
  [
    "BILLS-119hres1215",
    "Borderline (review of 2026-12-11, stored summary): 'Commending the Holy See for its enduring diplomatic relationship with Ta...'",
  ],
  [
    "BILLS-119hres1366",
    "Borderline (review of 2026-12-11, stored summary): 'Commending Taiwan on the 30th anniversary of its first direct presidenti...'",
  ],
  [
    "BILLS-119hres1616",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the importance of biodiversity conservation, welcoming the R...'",
  ],
  [
    "BILLS-119hres361",
    "Borderline (review of 2026-12-11, stored summary): 'Supporting the recognition of April 4, 2025, as the International Day fo...'",
  ],
  [
    "BILLS-119hres777",
    "Borderline (review of 2026-12-11, stored summary): 'Commending the Council of Europe for its efforts in seeking justice for...'",
  ],
  [
    "BILLS-119sconres20",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing the 50th anniversary of the Helsinki Final Act and reaffirmi...'",
  ],
  [
    "BILLS-119sres188",
    "Borderline (review of 2026-12-11, stored summary): 'Recognizing April 4, 2025, as the International Day for Mine Awareness a...'",
  ],
  [
    "BILLS-119sres304",
    "Borderline (review of 2026-12-11, stored summary): 'Commemorating the 75th anniversary of the outbreak of the Korean War and...'",
  ],
  ["BILLS-119sres502", "Family Caregivers Month 2025 (Senate): the same title as hres898, held on 2026-12-11"],
  ["BILLS-119sres142", "Native women's heritage (Senate, 2025): the same title as sres650, held on 2026-12-11"],
  ["BILLS-119hres827", "Intersex Awareness Day 2025: the 2025 twin of hres1634, held on 2026-12-11"],
]);

const CEREMONIAL_TYPES: ReadonlySet<BillTypeCode> = new Set(["hres", "sres", "hconres", "sconres"]);

// A day, week, month or year that designates one, not one that counts or dates: "this year", "every day", "one year
// after", "within a week", "a four-day work week", "fiscal year 2027", "Election Day" do not.
const DESIGNATED_PERIOD =
  "(?<!\\b(?:this|next|last|every|each|per|coming|one|two|three|four|five|fiscal|calendar|election|within an?|" +
  "after an?|in an?|for an?|once an?|-hour|-day)[\\s-])\\b(?:day|month|(?<!\\bwork[\\s-])week|(?<!\\bschool[\\s-])year)\\b";

// Official titles ("Expressing support for the designation of ...", "Recognizing ...") and generated
// headlines ("Recognize ...", "Designate ...", "Honor ..."). Anchored at the start of the title, after an
// optional "A resolution" or "A concurrent resolution" ("A resolution observing the 1-year anniversary of ...").
const CEREMONIAL_OPENING_RE = new RegExp(
  "^(?:a (?:concurrent )?resolution )?(?:" +
    [
      // "Expressing support for designation of ...", "... for the annual designation of ...", "Supports the designation
      // of ..." (Congress's titles for bills the day, week and month clause tags).
      "expressing support (?:for|of) (?:the )?(?:annual )?(?:designation|goals and ideals|observance|celebration|recognition)",
      "support(?:s|ing)? the (?:annual )?(?:designation|goals and ideals|observance|celebration|recognition)",
      // "Expressing support for July to be designated as Disability Pride Month." A day, week, month or year only:
      // "... to be designated as a foreign terrorist organization" is policy.
      "(?:expressing support for|supporting) [^.;]{1,80}? to be designated as [^.;]{0,100}?\\b(?:day|week|month|year)",
      // These name a day, week, month or year too: "Supporting the mission and goals of National Fentanyl Awareness Day",
      // "Supporting the contributions and goals of Lavender Growers Month", "Expressing support of the goal of celebrating
      // a "National Day of Honor and Respect"", "Supporting the contributions of Catholic schools ... and celebrating the
      // 52nd annual National Catholic Schools Week", "Expressing support for a "World Sickle Cell Awareness Day"",
      // "Expressing support for the month of April as "Sikh History Month"", "A resolution expressing support for
      // declaring 2026 the "Year of Math"", "Raising awareness and encouraging the prevention of stalking by designating
      // January 2026 as ...", "Original Black History Month Resolution of 2026". Without one they can be policy
      // ("Expressing support for declaring a national emergency"). A bare "Supporting the goals of" is left out:
      // "Supporting the goals of Overdose Awareness Day and strengthening efforts to combat the opioid crisis"
      // (BILLS-119hres666, whose headline the guard keeps) asks for more.
      `(?:expressing support (?:for|of)|support(?:s|ing)?) the (?:mission|contributions) and goals of [^.;]{0,100}?${DESIGNATED_PERIOD}`,
      `expressing support (?:for|of) the goal of (?:celebrating|recognizing|honou?ring|observing|commemorating) [^.;]{0,100}?${DESIGNATED_PERIOD}`,
      `support(?:s|ing)? the contributions of [^.;]{0,150}?${DESIGNATED_PERIOD}`,
      `expressing support for (?:the month of|an?) [^.;]{0,100}?${DESIGNATED_PERIOD}`,
      `expressing support for (?:declaring|designating|honou?ring|recognizing|celebrating|commemorating|observing) [^.;]{0,100}?${DESIGNATED_PERIOD}`,
      `raising awareness [^.;]{0,150}? by designating [^.;]{0,100}?${DESIGNATED_PERIOD}`,
      `original [^.;]{0,80}?${DESIGNATED_PERIOD} resolution of \\d{4}`,
      // "Encouraging the recognition of a National LGBTQ+ Servicemembers and Veterans Day."
      "encourag(?:e|es|ing) (?:the )?(?:recognition|designation|observance|celebration|commemoration)",
      "commend(?:s|ing)?",
      "designat(?:e|es|ing)",
      "recogniz(?:e|es|ing)",
      "honou?r(?:s|ing)?",
      "commemorat(?:e|es|ing)",
      "celebrat(?:e|es|ing)",
      "congratulat(?:e|es|ing)",
      "observ(?:e|es|ing)",
      "mark(?:s|ing)? the \\d",
      "remember(?:s|ing)?",
      "mourn(?:s|ing)?",
    ].join("|") +
    ")\\b",
  "i",
);

// Anything adversarial or policy-making anywhere in the title keeps it out.
const NOT_CEREMONIAL_RE =
  /\b(?:condemn\w*|censur\w*|impeach\w*|disapprov\w*|reprimand\w*|expel\w*|call(?:s|ing)? (?:on|for|upon)|urg(?:e|es|ing)|demand\w*|oppos\w*|reject\w*|denounc\w*|sense of (?:the )?(?:house|senate|congress))\b/i;

// A title that takes a policy position the verbs above do not catch (the review of 2026-12-11, which read every tagged
// resolution; tested like NOT_CEREMONIAL_RE, on the official title and on a deciding headline). Each alternative is
// anchored to a recognizing, encouraging, affirming or stating phrase, so a word alone (an "invasion" or a "sovereign" nation in an
// anniversary, a "civic duty" to vote) never decides. It recognizes "that" a claim holds (not "that day"), or the need
// for something (or affirms it); it recognizes something as a threat, crisis, problem, emergency, priority, disease, disorder, issue or
// epidemic, a human right, a terrorist organization, or a genocide, unless a designated day, week, month or year is
// named right after it (PERIOD_NAMED_NEXT); it encourages Congress, the Senate, the States or the Government to pass,
// fund, reauthorize, ratify, protect or end something; it states the duty, obligation or responsibility of the Federal
// Government, the United States or Congress to do something (not a trust or treaty responsibility, which heritage
// months reaffirm); it expresses concern or alarm (not "concern for" victims); or it supports the passage of a law,
// affirms a right or its support for something, or commits or pledges to protect, pass or fund something. A title that
// commends or celebrates a policy without these words is left to the review: bills these do not catch are decided by
// guid (CURATED_OVERRIDES, HELD_FOR_REVIEW).
// A designated day, week, month or year named right after a keyword: up to four words, none of them a counting or
// joining word ("each year", "every day", "that kills"), then the period ("Crisis Clinician Week", "Lyme Disease
// Prevention Month", "Genocide Awareness and Prevention Month").
const PERIOD_NAMED_NEXT = String.raw`(?!(?:\s+(?!(?:each|every|a|an|the|that|which|this|per|who|to|of|in|for|by|on)\b)[\w’'-]+){0,4}?\s+(?:day|week|month|year)\b)`;
const POLICY_POSITION_RE = new RegExp(
  [
    String.raw`\brecogniz(?:e|es|ing)(?:,[^.;]{0,120}?,)? that\b(?! (?:day|week|month|year|date|anniversary)\b)`,
    String.raw`\b(?:recogniz|affirm|reaffirm)\w* (?:the )?(?:[\w-]+ ){0,3}need\b`,
    String.raw`\brecogniz\w*\b[^.;]{0,120}?\bas (?:an? |the )?(?:[\w’'-]+ ){0,5}?(?:threat|crisis|problem|emergency|priority|disease|disorder|issue|epidemic|genocide|human rights?|terrorist organizations?)\b(?!-)` +
      PERIOD_NAMED_NEXT,
    String.raw`\brecogniz\w*\b[^.;]{0,120}?\bas (?:[\w’'-]+ ){0,2}?genocide\b` + PERIOD_NAMED_NEXT,
    String.raw`\brecogni(?:z\w*|tion)\b(?:(?!remembrance|awareness|commemorat)[^.;]){0,60}?\bgenocide\b` +
      PERIOD_NAMED_NEXT,
    String.raw`\bencourag(?:e|es|ing) (?:the )?(?:congress|senate|house|federal|united states|states|state and local|administration|president|government|agencies|policymakers|lawmakers)\b[^.;]{0,60}? to (?:implement|pursue|pass|enact|adopt|invest|fund|protect|restore|reinstate|end|reauthorize|increase|expand|establish|provide|ratify|strengthen|prioritize)\b`,
    String.raw`(?<!trust |treaty |trust and treaty |special )\b(?:duty|obligation|responsibility) of (?:the )?(?:federal government|united states(?: government)?|congress) to\b`,
    String.raw`\bexpressing (?:grave |deep |serious )?(?:concern|disappointment|alarm|outrage)\b(?! for\b)`,
    String.raw`\bsupport(?:s|ing)? (?:the )?(?:passage|enactment) of\b|\b(?:re)?affirm(?:s|ing)? (?:the |its )?(?:right (?:to|of)|support for)\b|\b(?:commit(?:s|ting)?|pledg(?:e|es|ing)) to (?:protect|pass|enact|fund|restore|end|expand|defend)\b`,
  ].join("|"),
  "i",
);

// What a generated headline adds when the resolution also asks for something (see the module comment). Only a
// headline that decides is held to it: an official title says "fighting" or "free" of what it honors ("the
// firefighters who died fighting the fire"), and asks through the verbs above. "fighter" is not "fight".
const NOT_CEREMONIAL_HEADLINE_RE =
  /\b(?:free|fight(?:s|ing)?|stop(?:s|ping)?|defend(?:s|ing)?|and support(?:s|ing)?)\b/i;

// A deciding headline that designates without a ceremonial verb (since 2026-10-29, second review round): it
// opens with one of these words and names a day, week, month or year anywhere after ("Make May ALS Awareness Month",
// "Support Blood Clot Awareness Month", "National Hazing Awareness Week", "Make 2026 the Year of Math"), one that
// designates (DESIGNATED_PERIOD: not "Make Medicare negotiate drug prices this year", "Supporting a 40-hour work week",
// "Create the budget for fiscal year 2027"). The exclusions and the guard above still apply.
const CEREMONIAL_HEADLINE_RE = new RegExp(
  `^(?:mak(?:e|ing)|declar(?:e|ing)|creat(?:e|ing)|nam(?:e|ing)|support(?:ing)?|national)\\b.*?${DESIGNATED_PERIOD}`,
  "i",
);

export interface CommemorativeInput {
  /**
   * The bill's guid, any form plainBillGuid accepts (a text-version suffix is ignored): a curated override of the bill
   * (CURATED_OVERRIDES, or its companion's: CURATED_OVERRIDE_COMPANIONS) stands over its titles, and a bill held for
   * review (HELD_FOR_REVIEW) is not tagged. Without it the titles decide.
   */
  guid?: unknown;
  /** Any form normalizeBillTypeCode accepts ("hres", "HRES", "H.Res.", "house-resolution"). */
  billType: unknown;
  /** Congress's official title. Preferred when present. */
  officialTitle?: string | null;
  /** The generated plain-language headline. Used only when there is no official title. */
  title?: string | null;
}

/**
 * The curated override for this bill (true: ceremonial), its own (CURATED_OVERRIDES) or its companion's
 * (CURATED_OVERRIDE_COMPANIONS), or undefined when its titles decide.
 */
export function curatedCommemorativeOverride(guid: unknown): boolean | undefined {
  const plain = plainBillGuid(guid);
  if (!plain) return undefined;
  return CURATED_OVERRIDES.get(plain) ?? CURATED_OVERRIDES.get(CURATED_OVERRIDE_COMPANIONS.get(plain) ?? "");
}

/**
 * The plain guid of the bill whose curated override this bill follows as its companion (CURATED_OVERRIDE_COMPANIONS),
 * or undefined when the override is the bill's own or there is none.
 */
export function curatedOverrideCompanionOf(guid: unknown): string | undefined {
  const plain = plainBillGuid(guid);
  return plain ? CURATED_OVERRIDE_COMPANIONS.get(plain) : undefined;
}

/**
 * Whether the bill is held for review (HELD_FOR_REVIEW): not tagged, whatever its titles, until it is reviewed.
 * A curated override of it stands over the hold.
 */
export function heldForReview(guid: unknown): boolean {
  const plain = plainBillGuid(guid);
  return plain !== null && HELD_FOR_REVIEW.has(plain);
}

/** The guids with a curated override of their own (CURATED_OVERRIDES), so tests can pin the whole list. */
export function curatedOverrideGuids(): string[] {
  return [...CURATED_OVERRIDES.keys()];
}

/** The guids held for review (HELD_FOR_REVIEW), so tests can pin the whole list. */
export function heldForReviewGuids(): string[] {
  return [...HELD_FOR_REVIEW.keys()];
}

/** True when the measure is a ceremonial simple or concurrent resolution (see the module comment). */
export function isCommemorativeResolution(input: CommemorativeInput): boolean {
  const decided = curatedCommemorativeOverride(input.guid);
  if (decided !== undefined) return decided;
  if (heldForReview(input.guid)) return false;
  const billType = normalizeBillTypeCode(input.billType);
  if (!billType || !CEREMONIAL_TYPES.has(billType)) return false;
  const official = typeof input.officialTitle === "string" ? input.officialTitle.trim() : "";
  if (official) {
    return (
      CEREMONIAL_OPENING_RE.test(official) && !NOT_CEREMONIAL_RE.test(official) && !POLICY_POSITION_RE.test(official)
    );
  }
  const headline = typeof input.title === "string" ? input.title.trim() : "";
  if (
    !headline ||
    NOT_CEREMONIAL_RE.test(headline) ||
    POLICY_POSITION_RE.test(headline) ||
    NOT_CEREMONIAL_HEADLINE_RE.test(headline)
  ) {
    return false;
  }
  if (CEREMONIAL_OPENING_RE.test(headline)) return true;
  return CEREMONIAL_HEADLINE_RE.test(headline);
}

/**
 * The input `isCommemorativeResolution` takes for a stored processed bill (processed-bills/<guid>.json, or a document
 * that wraps its raw snapshot in content.rawSnapshot), read as CreateBillsManifest reads it for the manifest row: the
 * guid (for a curated override), the type from its identifier, Congress's official title, and the headline the row
 * takes as its title. scripts/relabelCeremonialRows.ts reads the same, so it plans exactly the rows CreateBillsManifest
 * would relabel.
 */
export function processedBillCommemorativeInput(document: unknown): CommemorativeInput {
  const parsed = asRecord(document);
  const wrapped = asRecord(asRecord(parsed?.content)?.rawSnapshot);
  const raw = wrapped ?? parsed;
  const content = asRecord(raw?.content);
  const contentBill = asRecord(asRecord(content?.bill)?.bill) ?? asRecord(content?.bill);
  const identifier = asRecord(raw?.identifier) ?? asRecord(parsed?.identifier);
  const guid = raw?.guid ?? parsed?.guid ?? asRecord(raw?.metadata)?.guid ?? asRecord(parsed?.metadata)?.guid ?? null;
  const officialTitle = raw?.officialTitle ?? parsed?.officialTitle;
  const title =
    contentBill?.title ?? raw?.title ?? asRecord(parsed?.metadata)?.title ?? asRecord(raw?.metadata)?.title ?? null;
  return {
    guid: typeof guid === "string" ? guid : null,
    billType: identifier?.billType,
    officialTitle: typeof officialTitle === "string" ? officialTitle : null,
    title: typeof title === "string" ? title : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
