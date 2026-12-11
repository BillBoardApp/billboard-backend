/**
 * The bills the review of 2026-12-11 (every tagged resolution read) put in shared/commemorativeResolutions.ts: the
 * maintainers' "not ceremonial" overrides (CURATED_OVERRIDES false) and the bills held for review (HELD_FOR_REVIEW),
 * each with the headline and official title its stored processed bill had on 2026-12-11.
 */
export interface ReviewedResolution {
  guid: string;
  billType: "hres" | "sres" | "hconres" | "sconres";
  headline: string;
  officialTitle: string | null;
}

export const NOT_CEREMONIAL_2026_12_11: readonly ReviewedResolution[] = [
  {
    guid: "BILLS-119hres475",
    billType: "hres",
    headline: "Recognize Family Month and end Pride Month",
    officialTitle: "Supporting the designation of Family Month.",
  },
  {
    guid: "BILLS-119hres1338",
    billType: "hres",
    headline: "Designate June as Family Month instead of Pride Month",
    officialTitle: "Supporting the designation of June as Family Month.",
  },
  {
    guid: "BILLS-119hres333",
    billType: "hres",
    headline: "Recognize DC Emancipation Day and Support Statehood",
    officialTitle:
      "Recognizing the enduring cultural and historical significance of emancipation in the Nation’s capital on the anniversary of President Abraham Lincoln’s signing of the District of Columbia Compensated Emancipation Act, which established the first freed on April 16, 1862, and celebrating passage of the District of Columbia statehood bill in the House of Representatives.",
  },
  {
    guid: "BILLS-119hres1180",
    billType: "hres",
    headline: "Recognize DC Emancipation Day and call for statehood",
    officialTitle:
      "Recognizing the enduring cultural and historical significance of emancipation in the Nation’s capital on the anniversary of President Abraham Lincoln’s signing of the District of Columbia Compensated Emancipation Act, which established the first freed on April 16, 1862, and celebrating passage of the District of Columbia statehood bill in the House of Representatives.",
  },
  {
    guid: "BILLS-119hres1087",
    billType: "hres",
    headline: "Recognizes water fluoridation as safe public health measure",
    officialTitle:
      "Recognizing community water fluoridation as a safe, effective public health intervention to prevent tooth decay and promote oral and physical health.",
  },
  {
    guid: "BILLS-119hres1168",
    billType: "hres",
    headline: "Recognizes ICE for protecting communities from violent criminals",
    officialTitle:
      "Recognizing U.S. Immigration and Customs Enforcement for their work in protecting communities from violent criminals and illegal aliens.",
  },
  {
    guid: "BILLS-119hres1208",
    billType: "hres",
    headline: "Express support for honoring Earth Day",
    officialTitle: "Expressing support for honoring Earth Day, and for other purposes.",
  },
  {
    guid: "BILLS-119hres1245",
    billType: "hres",
    headline: "Recognizes Greenhouse Gas Reporting Program's importance",
    officialTitle:
      "Recognizing the importance of the Greenhouse Gas Reporting Program to protect the United States scientific integrity, public health, environment, and economic growth.",
  },
  {
    guid: "BILLS-119hres1290",
    billType: "hres",
    headline: "Recognizes behavioral health needs of rare disease patients",
    officialTitle:
      "Recognizing the significant and often overlooked behavioral health needs experienced by individuals and families affected by rare diseases, and for other purposes.",
  },
  {
    guid: "BILLS-119hres1382",
    billType: "hres",
    headline: "Celebrates Supreme Court Dobbs decision on abortion",
    officialTitle:
      "Celebrating the historic anniversary of the June 24, 2022, decision of the Supreme Court of the United States in Dobbs v. Jackson Women’s Health Organization.",
  },
  {
    guid: "BILLS-119hres1383",
    billType: "hres",
    headline: "Commemorates one-year anniversary of Working Families Tax Cuts",
    officialTitle: "Commemorating the one-year anniversary of the enactment of the Working Families Tax Cuts.",
  },
  {
    guid: "BILLS-119hres1497",
    billType: "hres",
    headline: "Commemorates 13 servicemembers killed at Abbey Gate in Afghanistan",
    officialTitle:
      "Commemorating the 13 United States servicemembers killed at Abbey Gate during and as a result of President Biden’s disastrous Afghanistan withdrawal.",
  },
  {
    guid: "BILLS-119hres1569",
    billType: "hres",
    headline: "Recognizing Medicaid Coverage Protection for Cancer Patients",
    officialTitle:
      "Recognizing the importance of protecting continuous Medicaid coverage for individuals undergoing active cancer treatment.",
  },
  {
    guid: "BILLS-119hres1584",
    billType: "hres",
    headline: "Honoring 50 years of the Hyde Amendment",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1672",
    billType: "hres",
    headline: "Recognizes violence against women in politics globally",
    officialTitle:
      "Recognizing violence against women in politics as a global phenomenon and supporting women’s full and equal participation in political life.",
  },
  {
    guid: "BILLS-119hres206",
    billType: "hres",
    headline: "Recognize stepped-up basis for family farms and businesses",
    officialTitle:
      "Recognizing the importance of stepped-up basis under section 1014 of the Internal Revenue Code of 1986 in preserving family-owned farms and small businesses.",
  },
  {
    guid: "BILLS-119hres37",
    billType: "hres",
    headline: "Recognize Space Command headquarters decision for Huntsville",
    officialTitle:
      "Recognizing the 4th anniversary of the Trump administration’s Secretary of the Air Force announcing Redstone Arsenal in Huntsville, Alabama, as the preferred location for United States Space Command Headquarters.",
  },
  {
    guid: "BILLS-119hres57",
    billType: "hres",
    headline: "Recognizes natural gas as affordable and green energy",
    officialTitle:
      "Recognizing the benefits of natural gas to the United States economy and environment, and recognizing natural gas as an affordable and green energy.",
  },
  {
    guid: "BILLS-119hres586",
    billType: "hres",
    headline: "Recognizes Trump peace agreement between Rwanda and DRC",
    officialTitle:
      "Recognizing and applauding President Trump for brokering a peace agreement between Rwanda and the Democratic Republic of the Congo (DRC) and supporting diplomatic and economic efforts to achieve lasting peace in the region.",
  },
  {
    guid: "BILLS-119hres7",
    billType: "hres",
    headline: "Recognizes importance of comprehensive medical care for women",
    officialTitle:
      "Recognizing the importance of access to comprehensive, high-quality, life-affirming medical care for women of all ages.",
  },
  {
    guid: "BILLS-119hres754",
    billType: "hres",
    headline: "Recognizes psychological impact of immigration enforcement",
    officialTitle:
      "Recognizing the psychological impact of immigration enforcement overreach on individuals, their families, and their community.",
  },
  {
    guid: "BILLS-119hres764",
    billType: "hres",
    headline: "Recognizes disparities in Black youth mental health access",
    officialTitle: "Recognizing the continuing disparities in Black youth mental health access and treatment.",
  },
  {
    guid: "BILLS-119hres880",
    billType: "hres",
    headline: "Recognizes U.S.-India strategic partnership value",
    officialTitle: "Recognizing the strategic value of the historical partnership between the United States and India.",
  },
  {
    guid: "BILLS-119sconres28",
    billType: "sconres",
    headline: "Recognize March 10, 2026 as Abortion Provider Appreciation Day",
    officialTitle: "Expressing support for the recognition of March 10, 2026, as Abortion Provider Appreciation Day.",
  },
  {
    guid: "BILLS-119sres112",
    billType: "sres",
    headline: "Recognizes U.S.-Ukraine partnership and support",
    officialTitle: "Recognizing the partnership between the United States and Ukraine.",
  },
  {
    guid: "BILLS-119sres23",
    billType: "sres",
    headline: "Recognize Huntsville as Space Command Headquarters Location",
    officialTitle:
      "Recognizing the 4th anniversary of the Trump administration’s Secretary of the Air Force announcing Redstone Arsenal in Huntsville, Alabama, as the preferred location for United States Space Command Headquarters.",
  },
  {
    guid: "BILLS-119sres30",
    billType: "sres",
    headline: "Honors Mississippi's Gestational Age Act",
    officialTitle: "Honoring Mississippi's Gestational Age Act.",
  },
  {
    guid: "BILLS-119sres343",
    billType: "sres",
    headline: "Recognize United States Preventive Services Task Force Work",
    officialTitle: "Recognizing the important work of the United States Preventive Services Task Force.",
  },
  {
    guid: "BILLS-119sres445",
    billType: "sres",
    headline: "Congratulates President Trump for Middle East peace efforts",
    officialTitle: "Congratulating President Donald J. Trump for achieving peace in the Middle East.",
  },
  {
    guid: "BILLS-119sres652",
    billType: "sres",
    headline: "Recognizes U.S.-Japan Alliance and welcomes Prime Minister's visit",
    officialTitle:
      "Recognizing the importance of the United States-Japan Alliance and welcoming the visit of Prime Minister Takaichi Sanae to the United States.",
  },
  {
    guid: "BILLS-119sres787",
    billType: "sres",
    headline: "Celebrating the Dobbs abortion decision anniversary",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres912",
    billType: "sres",
    headline: "Honoring the Hyde Amendment's 50-year history",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1093",
    billType: "hres",
    headline: "Recognize Bhutanese refugee suffering and push for peace",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1289",
    billType: "hres",
    headline: "Recognizing Palestinian Nakba and refugee rights",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres409",
    billType: "hres",
    headline: "Recognizing Palestinian Nakba and refugee rights",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres629",
    billType: "hres",
    headline: "Honor Dr. Farmer, commit to global health care for poor countries",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres796",
    billType: "sres",
    headline: "Celebrating America's 250th birthday and immigrant rights",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1147",
    billType: "hres",
    headline: "Recognizes women's health care injustices and affirms patient autonomy",
    officialTitle:
      "Recognizing the United States legacy of dismissed pain and denied autonomy in women’s health care, and affirming the Federal Government’s duty to protect individual dignity and advance patient-centered care in women’s health.",
  },
  {
    guid: "BILLS-119hres1404",
    billType: "hres",
    headline: "Recognizes 250th Anniversary and Affirms Healthcare Access",
    officialTitle:
      "Recognizing the 250th Anniversary of the United States and reaffirming the importance of prevention, public health, and access to healthcare.",
  },
  {
    guid: "BILLS-119hres1409",
    billType: "hres",
    headline: "Recognizes 250th Anniversary and Reaffirms Commitment to Immigrant Communities",
    officialTitle:
      "Recognizing the upcoming 250th anniversary of the United States of America and reaffirming the commitment of the House of Representatives to the Nation’s founding ideals of liberty, equality, and opportunity for all immigrant communities in the United States.",
  },
  {
    guid: "BILLS-119hres1418",
    billType: "hres",
    headline: "Honors Father Stan and calls for investigation into his death",
    officialTitle:
      "Honoring the life and legacy of Father Stan, a prominent human rights activist who died while in custody of the Indian state on July 5, 2021, and encouraging India to pursue an independent investigation into his arrest, incarceration, and death.",
  },
  {
    guid: "BILLS-119hres154",
    billType: "hres",
    headline: "Commemorates Ukraine's resistance to Russian invasion",
    officialTitle:
      "Commemorating the heroic sacrifices of the people of Ukraine 3 years after Russian President Vladimir Putin’s illegal and unprovoked war against Ukraine on February 24, 2022, and recognizing the terrible cost of Russia’s committing crimes against Humanity aggression.",
  },
  {
    guid: "BILLS-119hres158",
    billType: "hres",
    headline: "Recognizes Ukraine's three-year defense against Russian invasion",
    officialTitle:
      "Recognizing three years of Ukraine defending its sovereign territory against the Russian Federation’s second unprovoked assault and full-scale invasion.",
  },
  {
    guid: "BILLS-119hres431",
    billType: "hres",
    headline: "Recognizes Arctic Council importance and U.S. commitment",
    officialTitle:
      "Recognizing the importance of the Arctic Council and reaffirming the commitment of the United States to the Arctic Council.",
  },
  {
    guid: "BILLS-119hres561",
    billType: "hres",
    headline: "Honors Father Stan and Calls for Investigation into His Death",
    officialTitle:
      "Honoring the life and legacy of Father Stan, a prominent human rights activist who died while in custody of the Indian State on July 5, 2021, and encouraging India to pursue an independent investigation into his arrest, incarceration, and death.",
  },
  {
    guid: "BILLS-119hres841",
    billType: "hres",
    headline: "Recognize and commemorate the Sikh Genocide of 1984",
    officialTitle: "Expressing support for the recognition and commemoration of the Sikh Genocide of 1984.",
  },
  {
    guid: "BILLS-119sres167",
    billType: "sres",
    headline: "Recognizes Arctic Council importance and U.S. commitment",
    officialTitle:
      "Recognizing the importance of the Arctic Council and reaffirming the commitment of the United States to the Arctic Council.",
  },
  {
    guid: "BILLS-119sres291",
    billType: "sres",
    headline: "Celebrate NATO Summit and Reaffirm Transatlantic Security",
    officialTitle:
      "Celebrating the June 2025 North Atlantic Treaty Organization Summit in the Hague, the Netherlands, and reaffirming priorities pertaining to transatlantic security and our commitment to NATO.",
  },
  {
    guid: "BILLS-119sres310",
    billType: "sres",
    headline: "Recognize Tunisia's Arab Spring Leadership and Democratic Concerns",
    officialTitle:
      "Recognizing Tunisia’s leadership in the Arab Spring and expressing support for upholding its democratic principles and norms.",
  },
  {
    guid: "BILLS-119sres350",
    billType: "sres",
    headline: "Condemns Eritrea's Human Rights Abuses and Calls for Democratic Reforms",
    officialTitle:
      "Recognizing widespread decades-long human rights abuses in Eritrea, including indefinite imprisonment, inhumane prison conditions, and the absence of democratic institutions, and expressing support for the rights and freedom of the Eritrean people.",
  },
  {
    guid: "BILLS-119sres462",
    billType: "sres",
    headline: "Recognizes Maria Corina Machado and supports Venezuelan democracy",
    officialTitle:
      "Recognizing Nobel Prize winner María Corina Machado and reaffirming support for democracy in Venezuela.",
  },
  {
    guid: "BILLS-119sres657",
    billType: "sres",
    headline: "Commend Taiwan's 30 Years of Democratic Elections",
    officialTitle:
      "Commending Taiwan on the 30th anniversary of its first direct presidential election in 1996, and expressing support for Taiwan in the preservation of its democratic institutions.",
  },
  {
    guid: "BILLS-119sres814",
    billType: "sres",
    headline: "Recognizes Independent Living Rights for People with Disabilities",
    officialTitle:
      "Recognizing the importance of independent living and economic self-sufficiency for individuals with disabilities made possible by the Americans with Disabilities Act of 1990 and calling to protect the right of individuals with disabilities to live in their own homes and communities.",
  },
  {
    guid: "BILLS-119sres835",
    billType: "sres",
    headline: "Celebrates NATO Summit and reaffirms U.S. commitment to alliance",
    officialTitle:
      "Celebrating the July 2026 North Atlantic Treaty Organization Summit in Ankara, Türkiye, and reaffirming priorities pertaining to transatlantic security and the United States commitment to NATO.",
  },
];

export const HELD_2026_12_11: readonly ReviewedResolution[] = [
  {
    guid: "BILLS-119hres1542",
    billType: "hres",
    headline: "Designates September 2026 as National Voting Rights Month",
    officialTitle: "Designating September 2026 as National Voting Rights Month.",
  },
  {
    guid: "BILLS-119sres390",
    billType: "sres",
    headline: "Designates September 2025 as National Voting Rights Month",
    officialTitle: "Designating September 2025 as National Voting Rights Month.",
  },
  {
    guid: "BILLS-119sres249",
    billType: "sres",
    headline: "Designate May 2025 as Mental Health Awareness Month",
    officialTitle: "Expressing support for the designation of May 2025 as Mental Health Awareness Month.",
  },
  {
    guid: "BILLS-119hres1329",
    billType: "hres",
    headline: "Supports Mental Health Awareness Month in May 2026",
    officialTitle: "Expressing support for the designation of May 2026 as Mental Health Awareness Month.",
  },
  {
    guid: "BILLS-119sres251",
    billType: "sres",
    headline: "Designate May 4-10, 2025 as Children's Mental Health Awareness Week",
    officialTitle:
      "Supporting the designation of May 4 through May 10, 2025, as Children's Mental Health Awareness Week.",
  },
  {
    guid: "BILLS-119hres407",
    billType: "hres",
    headline: "Designates May 10, 2025, as Asian American Mental Health Day",
    officialTitle:
      "Supporting the designation of May 10, 2025, as National Asian American, Native Hawaiian, and Pacific Islander Mental Health Day.",
  },
  {
    guid: "BILLS-119sres208",
    billType: "sres",
    headline: "Recognize Asian American Mental Health Day",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1673",
    billType: "hres",
    headline: "Support National Rural Health Day Goals",
    officialTitle: "Supporting the goals and ideals of National Rural Health Day.",
  },
  {
    guid: "BILLS-119sres507",
    billType: "sres",
    headline: "Designates November 20, 2025, as National Rural Health Day",
    officialTitle: "Designating November 20, 2025, as National Rural Health Day.",
  },
  {
    guid: "BILLS-119sres966",
    billType: "sres",
    headline: "Designates November 19, 2026, as National Rural Health Day",
    officialTitle: "Designating November 19, 2026, as National Rural Health Day.",
  },
  {
    guid: "BILLS-119hres1491",
    billType: "hres",
    headline: "Support Black Breastfeeding Week Designation",
    officialTitle:
      "Expressing support for the designation of the week of August 25 through August 31, 2026, as Black Breastfeeding Week.",
  },
  {
    guid: "BILLS-119sres472",
    billType: "sres",
    headline: "Designate October 30 as International Day of Political Prisoners",
    officialTitle: "Supporting the designation of October 30 as the International Day of Political Prisoners.",
  },
  {
    guid: "BILLS-119hres224",
    billType: "hres",
    headline: "Recognize Detransition Awareness Day",
    officialTitle: "Expressing support for the recognition of Detransition Awareness Day.",
  },
  {
    guid: "BILLS-119hres1020",
    billType: "hres",
    headline: "Honor Trump for Greenland military control agreement",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1188",
    billType: "hres",
    headline: "Recognize lifeguards as first responders",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1478",
    billType: "hres",
    headline: "Recognize the Simele Massacre of 1933",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres799",
    billType: "hres",
    headline: "Recognizes Trump's Diplomatic Achievements for Nobel Peace Prize Consideration",
    officialTitle:
      "Recognizing President Donald J. Trump’s Role as a Transformational Peacemaker Whose Achievements in International Diplomacy Merit the Nobel Peace Prize.",
  },
  {
    guid: "BILLS-119sres281",
    billType: "sres",
    headline: "Commemorates 95th Anniversary of Tariff Act of 1930",
    officialTitle: "Commemorating the 95th anniversary of the enactment of the Tariff Act of 1930.",
  },
  {
    guid: "BILLS-119sres326",
    billType: "sres",
    headline: "Remember bombings in Buenos Aires, support justice efforts",
    officialTitle:
      "Remembering the 33rd anniversary of the bombing of the Embassy of Israel in Buenos Aires on March 17, 1992, and the 31st anniversary of the bombing of the Argentine-Israeli Mutual Association building in Buenos Aires on July 18, 1994, and recommitting to efforts to uphold justice for the victims of the attacks.",
  },
  {
    guid: "BILLS-119sres890",
    billType: "sres",
    headline: "Remembers victims of Chinese Communist Party actions",
    officialTitle:
      "Remembering, on the 105th anniversary of the Chinese Communist Party, the countless lives the Chinese Communist Party has destroyed and the people currently living in fear of its tyrannical ambitions.",
  },
  {
    guid: "BILLS-119hres1120",
    billType: "hres",
    headline: "Recognize March 14, 2026, as Black Midwives Day",
    officialTitle:
      "Supporting the recognition of March 14, 2026, as Black Midwives Day and the longstanding and invaluable contributions of Black midwives to maternal and infant health in the United States.",
  },
  {
    guid: "BILLS-119hres1183",
    billType: "hres",
    headline: "Designate April 11-17, 2026 as Black Maternal Health Week",
    officialTitle:
      "Supporting the designation of the week of April 11 through April 17, 2026, as Black Maternal Health Week, founded by Black Mamas Matter Alliance, Inc. (BMMA), to bring national attention to the maternal and reproductive health crisis in the United States and the importance of reducing maternal mortality and morbidity among Black women and birthing people.",
  },
  {
    guid: "BILLS-119hres1190",
    billType: "hres",
    headline: "Designate April 19-25, 2026 as National Crime Victims' Rights Week",
    officialTitle:
      "Supporting the designation of April 19 through April 25, 2026, as National Crime Victims’ Rights Week.",
  },
  {
    guid: "BILLS-119hres1222",
    billType: "hres",
    headline: "Recognizes National Reentry Week for formerly incarcerated people",
    officialTitle:
      "Recognizing the designation of the week of April 24 through April 30 as the annual National Reentry Week.",
  },
  {
    guid: "BILLS-119hres1273",
    billType: "hres",
    headline: "Honor mothers and motherhood on Mother's Day",
    officialTitle:
      "Honoring mothers, and recognizing the significance of motherhood and the impact mothers have on raising the next generation, on the occasion of Mother’s Day.",
  },
  {
    guid: "BILLS-119hres129",
    billType: "hres",
    headline: "Designate February 9, 2025, as Gulf of America Day",
    officialTitle:
      "Expressing support for the designation of February 9, 2025, as the first ever Gulf of America Day and celebrating the importance of changing the Gulf of Mexico to the Gulf of America.",
  },
  {
    guid: "BILLS-119hres1358",
    billType: "hres",
    headline: "Honors victims of Brown University mass shooting",
    officialTitle:
      "Honoring the victims and survivors of the December 13, 2025, mass shooting at Brown University in Providence, Rhode Island.",
  },
  {
    guid: "BILLS-119hres1364",
    billType: "hres",
    headline: "Commemorates 10 Years Since Pulse Nightclub Shooting",
    officialTitle: "Commemorating 10 years since the Pulse nightclub shooting in Orlando, Florida, on June 12, 2016.",
  },
  {
    guid: "BILLS-119hres1425",
    billType: "hres",
    headline: "Honors Transportation Security Officers During Government Shutdowns",
    officialTitle:
      "Honoring Transportation Security Officers for their sacrifice and dedication to public service during Federal Government shutdowns.",
  },
  {
    guid: "BILLS-119hres1583",
    billType: "hres",
    headline: "Designate October as National Promotoras Month",
    officialTitle: "Expressing support for the designation of October as National Promotoras Month.",
  },
  {
    guid: "BILLS-119hres1587",
    billType: "hres",
    headline: "Designate September 2026 as National Kinship Care Month",
    officialTitle: "Expressing support for the designation of September 2026 as National Kinship Care Month.",
  },
  {
    guid: "BILLS-119hres1602",
    billType: "hres",
    headline: "Recognizes PrEP importance and designates National PrEP Day",
    officialTitle:
      "Recognizing the importance of access to pre-exposure prophylaxis (PrEP) for HIV prevention and supporting the designation of Saturday, October 10, 2026, as National PrEP Day.",
  },
  {
    guid: "BILLS-119hres1634",
    billType: "hres",
    headline: "Recognize October 26, 2026, as Intersex Awareness Day",
    officialTitle:
      "Expressing support for the recognition of October 26, 2026, as Intersex Awareness Day, and supporting the goals and ideals of Intersex Awareness Day.",
  },
  {
    guid: "BILLS-119hres1643",
    billType: "hres",
    headline: "Recognizes Hispanic and Latino Military Service and Leadership",
    officialTitle:
      "Recognizing the contributions of Hispanic and Latino servicemembers in the United States Armed Forces and promoting Hispanic and Latino leadership within all branches of the military.",
  },
  {
    guid: "BILLS-119hres1659",
    billType: "hres",
    headline: "Honor Kylie Kupperman and designate November 13 as Kylie's Day",
    officialTitle:
      "Honoring the life and legacy of Kylie Kupperman and supporting the designation of November 13, 2026, as Kylie’s Day.",
  },
  {
    guid: "BILLS-119hres1681",
    billType: "hres",
    headline: "Supports World AIDS Day goals and HIV prevention efforts",
    officialTitle: "Commemorating and supporting the goals of World AIDS Day.",
  },
  {
    guid: "BILLS-119hres169",
    billType: "hres",
    headline: "Recognizes Dominican community contributions to Washington Heights",
    officialTitle: "Recognizing the Dominican community’s presence and contributions to Washington Heights and Inwood.",
  },
  {
    guid: "BILLS-119hres175",
    billType: "hres",
    headline: "Recognizes PCOS as serious disorder, supports awareness month",
    officialTitle:
      "Recognizing the seriousness of polycystic ovary syndrome (PCOS) and expressing support for the designation of the month of September as PCOS Awareness Month.",
  },
  {
    guid: "BILLS-119hres210",
    billType: "hres",
    headline: "Support National Women and Girls HIV/AIDS Awareness Day",
    officialTitle: "Supporting the goals and ideals of National Women and Girls HIV/AIDS Awareness Day.",
  },
  {
    guid: "BILLS-119hres231",
    billType: "hres",
    headline: "Recognize Black Midwives' Contributions to Maternal Health",
    officialTitle:
      "Recognizing the longstanding and invaluable contributions of Black midwives to maternal and infant health in the United States.",
  },
  {
    guid: "BILLS-119hres298",
    billType: "hres",
    headline: "Expresses Support for World Health Day April 7, 2025",
    officialTitle:
      "Expressing support for the designation of April 7, 2025, as World Health Day and recognizing the importance of prioritizing public health nationally and globally.",
  },
  {
    guid: "BILLS-119hres331",
    billType: "hres",
    headline: "Support National Youth HIV/AIDS Awareness Day Goals",
    officialTitle: "Supporting the goals and ideals of National Youth HIV/AIDS Awareness Day.",
  },
  {
    guid: "BILLS-119hres332",
    billType: "hres",
    headline: "Designate April 11-17, 2025 as Black Maternal Health Week",
    officialTitle:
      "Supporting the designation of the week of April 11 through April 17, 2025, as the eighth annual Black Maternal Health Week, founded by Black Mamas Matter Alliance, Inc. (BMMA), to bring national attention to the maternal and reproductive health crisis in the United States and the importance of reducing maternal mortality and morbidity among Black women and birthing people.",
  },
  {
    guid: "BILLS-119hres402",
    billType: "hres",
    headline: "Honor mothers and recognize motherhood on Mother's Day",
    officialTitle:
      "Honoring mothers, and recognizing the significance of motherhood and the impact mothers have on raising the next generation, on the occasion of Mother’s Day.",
  },
  {
    guid: "BILLS-119hres445",
    billType: "hres",
    headline: "Supports Sex Ed For All Month in May",
    officialTitle:
      "Supporting the goals and ideals of the month of May as Sex Ed For All Month: Equity and Access for All.",
  },
  {
    guid: "BILLS-119hres453",
    billType: "hres",
    headline: "Designates Disability Reproductive Equity Day in May 2025",
    officialTitle: "Designating a day in May 2025, as Disability Reproductive Equity Day.",
  },
  {
    guid: "BILLS-119hres461",
    billType: "hres",
    headline: "Recognizes independent workers' contributions to economy",
    officialTitle: "Recognizing the contributions of independent workers and contractors to the American economy.",
  },
  {
    guid: "BILLS-119hres482",
    billType: "hres",
    headline: "Recognizes World Oceans Day and ocean protection needs",
    officialTitle:
      "Recognizing World Oceans Day and the need to protect, conserve, maintain, and rebuild the ocean and its resources.",
  },
  {
    guid: "BILLS-119hres512",
    billType: "hres",
    headline: "Supports Father's Day Designation on June 15, 2025",
    officialTitle: "Expressing support for the designation of Sunday, June 15, 2025, as Father’s Day.",
  },
  {
    guid: "BILLS-119hres514",
    billType: "hres",
    headline: "Commemorates 9 years since Pulse nightclub shooting",
    officialTitle: "Commemorating 9 years since the Pulse nightclub shooting in Orlando, Florida, on June 12, 2016.",
  },
  {
    guid: "BILLS-119hres515",
    billType: "hres",
    headline: "Commemorates Dalai Lama's 90th Birthday as Day of Compassion",
    officialTitle:
      "Commemorating the 90th birthday of His Holiness the Dalai Lama on July 6, 2025, as A Day of Compassion, and expressing support for the human rights, religious freedom, and cultural and linguistic protection of the Tibetan people.",
  },
  {
    guid: "BILLS-119hres536",
    billType: "hres",
    headline: "Designate week of June 23, 2025, as National Women's Sports Week",
    officialTitle:
      "Supporting the designation of the week including June 23, 2025, as National Women’s Sports Week to celebrate the anniversary of the passage of title IX and the growth of women’s sports.",
  },
  {
    guid: "BILLS-119hres549",
    billType: "hres",
    headline: "Designate June 26 as LGBTQI+ Equality Day",
    officialTitle: "Expressing support for the designation of June 26 as LGBTQI+ Equality Day.",
  },
  {
    guid: "BILLS-119hres619",
    billType: "hres",
    headline: "Recognize Minority Mental Health Awareness Month",
    officialTitle:
      "Supporting the goals and ideals of Minority Mental Health Awareness Month and recognizing the disproportionate impacts of mental health conditions and struggles on minority populations and communities.",
  },
  {
    guid: "BILLS-119hres620",
    billType: "hres",
    headline: "Celebrate Medicaid's 60th Anniversary",
    officialTitle: "Celebrating the 60th anniversary of Medicaid.",
  },
  {
    guid: "BILLS-119hres628",
    billType: "hres",
    headline: "Recognizes 20th Anniversary of Renewable Fuel Standard",
    officialTitle:
      "Recognizing the 20th anniversary of the Renewable Fuel Standard and its foundational role in strengthening United States energy security, supporting rural communities, growing the United States economy, and improving environmental performance.",
  },
  {
    guid: "BILLS-119hres686",
    billType: "hres",
    headline: "Supports Telehealth Awareness Week in September 2025",
    officialTitle:
      "Supporting the designation of the week of September 14, 2025, through September 20, 2025, as Telehealth Awareness Week.",
  },
  {
    guid: "BILLS-119hres698",
    billType: "hres",
    headline: "Recognizes September 11 victims and security efforts",
    officialTitle:
      "Recognizing the victims, survivors, and thousands of other Americans impacted by the September 11, 2001, attacks, and for other purposes.",
  },
  {
    guid: "BILLS-119hres717",
    billType: "hres",
    headline: "Honors Juan López, Honduran human rights advocate",
    officialTitle:
      "Honoring Juan López, a Honduran Catholic leader and human rights advocate murdered in the Tocoa municipality of the Bajo Aguán region of Honduras and commemorating one year since his assassination.",
  },
  {
    guid: "BILLS-119hres724",
    billType: "hres",
    headline: "Recognize Hurricane Maria's Eighth Anniversary",
    officialTitle:
      "Recognizing the eighth anniversary of Hurricane Maria’s destruction of Puerto Rico and the United States Virgin Islands.",
  },
  {
    guid: "BILLS-119hres771",
    billType: "hres",
    headline: "Designate September 2025 as National Kinship Care Month",
    officialTitle: "Expressing support for the designation of September 2025 as National Kinship Care Month.",
  },
  {
    guid: "BILLS-119hres790",
    billType: "hres",
    headline: "Designates October 10, 2025, as American Girls in Sports Day",
    officialTitle: "Designating October 10, 2025, as American Girls in Sports Day.",
  },
  {
    guid: "BILLS-119hres804",
    billType: "hres",
    headline: "Recognizes Spanish-language media importance",
    officialTitle: "Recognizing the importance of Spanish-language media in the United States.",
  },
  {
    guid: "BILLS-119hres809",
    billType: "hres",
    headline: "Support Indigenous Peoples' Day on Second Monday in October",
    officialTitle:
      "Expressing support for the designation of the second Monday in October 2025 as Indigenous Peoples’ Day to celebrate and honor Indigenous Peoples and their shared history and culture.",
  },
  {
    guid: "BILLS-119hres81",
    billType: "hres",
    headline: "Commends global efforts to eradicate wild polio",
    officialTitle: "Commending efforts to eradicate the wild poliovirus.",
  },
  {
    guid: "BILLS-119hres838",
    billType: "hres",
    headline: "Commemorates Día de los Muertos celebration in the United States",
    officialTitle:
      "Commemorating the annual celebration of Día de los Muertos in the United States and around the world.",
  },
  {
    guid: "BILLS-119hres898",
    billType: "hres",
    headline: "Recognize November 2025 as National Family Caregivers Month",
    officialTitle: "Recognizing November 2025 as National Family Caregivers Month.",
  },
  {
    guid: "BILLS-119hres921",
    billType: "hres",
    headline: "Recognizes 30th anniversary of Dayton Peace Accords",
    officialTitle: "Recognizing the 30th anniversary of the Dayton Peace Accords.",
  },
  {
    guid: "BILLS-119hres961",
    billType: "hres",
    headline: "Honors 2025 National Blue Ribbon Schools",
    officialTitle:
      "Recognizing the schools selected as National Blue Ribbon Schools for 2025 and celebrating the history of the Blue Ribbon Schools Program.",
  },
  {
    guid: "BILLS-119sconres24",
    billType: "sconres",
    headline: "Recognizes 30th Anniversary of Dayton Peace Accords",
    officialTitle: "Recognizing the 30th anniversary of the Dayton Peace Accords.",
  },
  {
    guid: "BILLS-119sres128",
    billType: "sres",
    headline: "Recognize March 14, 2025, as Black Midwives Day",
    officialTitle:
      "Recognizing March 14, 2025, as Black Midwives Day and the longstanding and invaluable contributions of Black midwives to maternal and infant health in the United States.",
  },
  {
    guid: "BILLS-119sres171",
    billType: "sres",
    headline: "Support National Youth HIV/AIDS Awareness Day",
    officialTitle: "Supporting the goals and ideals of National Youth HIV/AIDS Awareness Day.",
  },
  {
    guid: "BILLS-119sres172",
    billType: "sres",
    headline: "Designate April 11-17, 2025 as Black Maternal Health Week",
    officialTitle:
      "Supporting the designation of the week of April 11 through April 17, 2025, as the eighth annual Black Maternal Health Week, founded by Black Mamas Matter Alliance, Inc., to bring national attention to the maternal and reproductive health crisis in the United States and the importance of reducing maternal mortality and morbidity among Black women and birthing people.",
  },
  {
    guid: "BILLS-119sres21",
    billType: "sres",
    headline: "Designates October 10, 2025, as American Girls in Sports Day",
    officialTitle: "Designating October 10, 2025, as American Girls in Sports Day.",
  },
  {
    guid: "BILLS-119sres273",
    billType: "sres",
    headline: "Designate June 2025 as Black Music Month",
    officialTitle:
      "Recognizing the contributions of Black people to the musical heritage of the United States and the need for greater access to music education for Black students and designating June 2025 as Black Music Month.",
  },
  {
    guid: "BILLS-119sres283",
    billType: "sres",
    headline: "Commemorates Dalai Lama's 90th Birthday as Day of Compassion",
    officialTitle:
      "Commemorating the 90th birthday of His Holiness the 14th Dalai Lama on July 6, 2025, as A Day of Compassion and expressing support for the human rights and distinct religious, cultural, linguistic, and historical identity of the Tibetan people.",
  },
  {
    guid: "BILLS-119sres295",
    billType: "sres",
    headline: "Designate June 23-29, 2025 as National Women's Sports Week",
    officialTitle:
      "Supporting the designation of the week of June 23 through June 29, 2025, as National Women’s Sports Week to celebrate the anniversary of the enactment of title IX of the Education Amendments of 1972 and the growth of women’s sports.",
  },
  {
    guid: "BILLS-119sres306",
    billType: "sres",
    headline: "Designate June 26 as LGBTQI+ Equality Day",
    officialTitle: "Expressing support for the designation of June 26 as LGBTQI+ Equality Day.",
  },
  {
    guid: "BILLS-119sres358",
    billType: "sres",
    headline: "Honor Dr. Paul Farmer's work on global health",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres364",
    billType: "sres",
    headline: "Recognizes 20th Anniversary of Renewable Fuel Standard",
    officialTitle:
      "Recognizing the 20th anniversary of the Renewable Fuel Standard and its foundational role in strengthening American energy security, supporting rural communities, growing the United States economy, and improving environmental performance.",
  },
  {
    guid: "BILLS-119sres426",
    billType: "sres",
    headline: "Designates October 5-11, 2025 as Religious Education Week",
    officialTitle:
      "Designating the week of October 5, 2025, through October 11, 2025, as Religious Education Week to celebrate religious education in the United States.",
  },
  {
    guid: "BILLS-119sres450",
    billType: "sres",
    headline: "Support Indigenous Peoples' Day on Second Monday in October",
    officialTitle:
      "Expressing support for the designation of the second Monday in October 2025 as Indigenous Peoples’ Day to celebrate and honor Indigenous Peoples and their shared history and culture.",
  },
  {
    guid: "BILLS-119sres459",
    billType: "sres",
    headline: "Honors U.S. diplomatic partnership with five Central Asian nations",
    officialTitle:
      "Honoring the strategic importance of the C5+1 diplomatic platform and recognizing the deepening partnership between the United States and the nations of Kazakhstan, Kyrgyzstan, Tajikistan, Turkmenistan, and Uzbekistan.",
  },
  {
    guid: "BILLS-119sres460",
    billType: "sres",
    headline: "Recognize Trump's accomplishments and recommend Nobel Peace Prize",
    officialTitle:
      "Recognizing the accomplishments of President Donald J. Trump and recommending that he be awarded the Nobel Peace Prize in 2026.",
  },
  {
    guid: "BILLS-119sres505",
    billType: "sres",
    headline: "Recognize Memphis Safe Task Force Crime Reduction",
    officialTitle: "Recognizing the success of the Memphis Safe Task Force.",
  },
  {
    guid: "BILLS-119sres522",
    billType: "sres",
    headline: "Supports World AIDS Day and HIV/AIDS Response Goals",
    officialTitle: "Commemorating and supporting the goals of World AIDS Day.",
  },
  {
    guid: "BILLS-119sres646",
    billType: "sres",
    headline: "Recognize March 14, 2026, as Black Midwives Day",
    officialTitle:
      "Recognizing March 14, 2026, as Black Midwives Day and the longstanding and invaluable contributions of Black midwives to maternal and infant health in the United States.",
  },
  {
    guid: "BILLS-119sres650",
    billType: "sres",
    headline: "Recognizes Heritage and Contributions of Native Women",
    officialTitle:
      "Recognizing the heritage, culture, and contributions of American Indian, Alaska Native, and Native Hawaiian women in the United States.",
  },
  {
    guid: "BILLS-119sres700",
    billType: "sres",
    headline: "Designate April 2026 as Fair Chance Jobs Month",
    officialTitle:
      "Expressing support for the designation of April 1, 2026, through April 30, 2026, as Fair Chance Jobs Month.",
  },
  {
    guid: "BILLS-119sres710",
    billType: "sres",
    headline: "Recognizes Maternal Mental Health Day and raises awareness",
    officialTitle: "Recognizing Maternal Mental Health Day to raise awareness about maternal mental health.",
  },
  {
    guid: "BILLS-119sres841",
    billType: "sres",
    headline: "Celebrating Ukraine's 35 years of independence",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres891",
    billType: "sres",
    headline: "Designates September 27-October 3, 2026 as Religious Education Week",
    officialTitle:
      "Designating the week of September 27, 2026, through October 3, 2026, as Religious Education Week to celebrate religious education in the United States.",
  },
  {
    guid: "BILLS-119sres900",
    billType: "sres",
    headline: "Support Indigenous Peoples' Day on Second Monday in October",
    officialTitle:
      "Expressing support for the designation of the second Monday in October 2026 as Indigenous Peoples’ Day to celebrate and honor Indigenous Peoples and their shared history and culture.",
  },
  {
    guid: "BILLS-119sres934",
    billType: "sres",
    headline: "Designates October 10, 2026, as American Girls in Sports Day",
    officialTitle: "Designating October 10, 2026, as American Girls in Sports Day.",
  },
  {
    guid: "BILLS-119sres937",
    billType: "sres",
    headline: "Recognizes PCOS and Designates September 2026 Awareness Month",
    officialTitle:
      "Recognizing the seriousness of polycystic ovary syndrome (PCOS) and expressing support for the designation of September 2026 as PCOS Awareness Month.",
  },
  {
    guid: "BILLS-119sres947",
    billType: "sres",
    headline: "Designates September 2026 as National Childhood Cancer Awareness Month",
    officialTitle: "Designating September 2026 as National Childhood Cancer Awareness Month.",
  },
  {
    guid: "BILLS-119sres978",
    billType: "sres",
    headline: "Supports World AIDS Day and HIV/AIDS Response Goals",
    officialTitle: "Commemorating and supporting the goals of World AIDS Day.",
  },
  {
    guid: "BILLS-119sres985",
    billType: "sres",
    headline: "Designates National Promise Neighborhoods Week",
    officialTitle:
      "Recognizing the importance of Promise Neighborhoods in strengthening communities, supporting families, and improving cradle-to-career outcomes for children, and designating December 6, 2026, through December 12, 2026, as National Promise Neighborhoods Week.",
  },
  {
    guid: "BILLS-119sres422",
    billType: "sres",
    headline: "Designate September 2025 as PCOS Awareness Month",
    officialTitle:
      "Recognizing the seriousness of polycystic ovary syndrome (PCOS) and expressing support for the designation of September 2025 as PCOS Awareness Month.",
  },
  {
    guid: "BILLS-119hres919",
    billType: "hres",
    headline: "Commemorating and supporting World AIDS Day goals",
    officialTitle: "Commemorating and supporting the goals of World AIDS Day.",
  },
  {
    guid: "BILLS-119hres1109",
    billType: "hres",
    headline: "Support National Women and Girls HIV/AIDS Awareness Day",
    officialTitle: "Supporting the goals and ideals of National Women and Girls HIV/AIDS Awareness Day.",
  },
  {
    guid: "BILLS-119sres189",
    billType: "sres",
    headline: "Designate April 2025 as Fair Chance Jobs Month",
    officialTitle:
      "Expressing support for the designation of April 1, 2025, through April 30, 2025, as “Fair Chance Jobs Month”.",
  },
  {
    guid: "BILLS-119hres697",
    billType: "hres",
    headline: "Recognize suicide prevention as important public health issue",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres915",
    billType: "hres",
    headline: "Recognize Ukrainian famine as genocide",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres737",
    billType: "sres",
    headline: "Recognize Foster Care Month and Help Kids in Care",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1215",
    billType: "hres",
    headline: "Commend Vatican-Taiwan Diplomatic Relationship",
    officialTitle:
      "Commending the Holy See for its enduring diplomatic relationship with Taiwan and affirming the support of Congress for the continued preservation of the Vatican-Taiwan diplomatic relationship.",
  },
  {
    guid: "BILLS-119hres1366",
    billType: "hres",
    headline: "Commend Taiwan on 30 Years of Democratic Elections",
    officialTitle:
      "Commending Taiwan on the 30th anniversary of its first direct presidential election in 1996, and expressing support for Taiwan in the preservation of its democratic institutions.",
  },
  {
    guid: "BILLS-119hres1616",
    billType: "hres",
    headline: "Recognizes biodiversity conservation and Armenia's hosting of international conference",
    officialTitle:
      "Recognizing the importance of biodiversity conservation, welcoming the Republic of Armenia as host of the Seventeenth Meeting of the Conference of the Parties to the Convention on Biological Diversity, and supporting the protection of Armenia’s sovereign territory and natural heritage.",
  },
  {
    guid: "BILLS-119hres361",
    billType: "hres",
    headline: "Recognize International Day for Mine Awareness and Action",
    officialTitle:
      "Supporting the recognition of April 4, 2025, as the International Day for Mine Awareness and Assistance in Mine Action, and reaffirming the leadership of the United States in eliminating landmines and unexploded ordnance.",
  },
  {
    guid: "BILLS-119hres777",
    billType: "hres",
    headline: "Commends Council of Europe for Ukraine Justice Efforts",
    officialTitle:
      "Commending the Council of Europe for its efforts in seeking justice for the people of Ukraine in response to Russian crime of aggression and other international crimes.",
  },
  {
    guid: "BILLS-119sconres20",
    billType: "sconres",
    headline: "Recognize Helsinki Final Act 50th Anniversary",
    officialTitle:
      "Recognizing the 50th anniversary of the Helsinki Final Act and reaffirming the United States’ commitment to its principles and values.",
  },
  {
    guid: "BILLS-119sres188",
    billType: "sres",
    headline: "Recognize International Day for Mine Awareness and Action",
    officialTitle:
      "Recognizing April 4, 2025, as the International Day for Mine Awareness and Assistance in Mine Action, and reaffirming the leadership of the United States in eliminating landmines and unexploded ordnance.",
  },
  {
    guid: "BILLS-119sres304",
    billType: "sres",
    headline: "Commemorates Korean War 75th Anniversary and Military Readiness",
    officialTitle:
      "Commemorating the 75th anniversary of the outbreak of the Korean War and reaffirming the critical importance of maintaining military readiness in defense of the United States and its allies.",
  },
  {
    guid: "BILLS-119sres502",
    billType: "sres",
    headline: "Recognizes November 2025 as National Family Caregivers Month",
    officialTitle: "Recognizing November 2025 as National Family Caregivers Month.",
  },
  {
    guid: "BILLS-119sres142",
    billType: "sres",
    headline: "Recognizes heritage and contributions of Native women",
    officialTitle:
      "Recognizing the heritage, culture, and contributions of American Indian, Alaska Native, and Native Hawaiian women in the United States.",
  },
  {
    guid: "BILLS-119hres827",
    billType: "hres",
    headline: "Recognize October 26, 2025, as Intersex Awareness Day",
    officialTitle:
      "Expressing support for the recognition of October 26, 2025, as Intersex Awareness Day, and supporting the goals and ideals of Intersex Awareness Day.",
  },
];

/**
 * The bills the review of 2026-12-11 found not ceremonial or borderline that POLICY_POSITION_RE untags by its titles
 * alone, with no guid in either list: the stored headline and official title of each on 2026-12-11.
 */
export const GUARD_DECIDED_2026_12_11: readonly ReviewedResolution[] = [
  {
    guid: "BILLS-119hconres45",
    billType: "hconres",
    headline: "Recognizes need to improve access to federally funded facilities",
    officialTitle:
      "Recognizing the need to improve physical access to many federally funded facilities for all people of the United States, particularly people with disabilities.",
  },
  {
    guid: "BILLS-119hres1130",
    billType: "hres",
    headline: "Recognize Bangladesh 1971 Genocide and Religious Minorities",
    officialTitle: "Recognizing the Bangladesh Genocide of 1971 and protection of religious minorities in Bangladesh.",
  },
  {
    guid: "BILLS-119hres1138",
    billType: "hres",
    headline: "Recognizes FEMA, CISA, and TSA missions amid workforce reductions",
    officialTitle:
      "Recognizing the critical missions of the Federal Emergency Management Agency (FEMA), the Cybersecurity and Infrastructure Security Agency (CISA), and the Transportation Security Administration (TSA) and expressing concern that the systematic reduction of its career workforce has undermined those missions and endangered the safety and security of United States citizens.",
  },
  {
    guid: "BILLS-119hres1277",
    billType: "hres",
    headline: "Recognizes interconnected oppression and affirms human rights mandate globally",
    officialTitle:
      "Recognizing, from Chicago to Palestine to the Democratic Republic of the Congo to Puerto Rico, that the pain, violence, and oppression the global majority experiences are interconnected, acknowledges that the future must be self-determined, and affirms our humanity and dignity through a renewed mandate for human rights.",
  },
  {
    guid: "BILLS-119hres1287",
    billType: "hres",
    headline: "Recognizes stroke as a national health crisis",
    officialTitle:
      "Recognizing stroke as a national health crisis requiring immediate, coordinated Federal action, and for other purposes.",
  },
  {
    guid: "BILLS-119hres1385",
    billType: "hres",
    headline: "Celebrate Title IX accomplishments and education equality",
    officialTitle:
      "Celebrating the accomplishments of title IX of the Education Amendments of 1972, also known as the Patsy Takemoto Mink Equal Opportunity in Education Act, and recognizing the need to continue pursuing the goal of educational opportunities for all women and girls.",
  },
  {
    guid: "BILLS-119hres1554",
    billType: "hres",
    headline: "Recognizing Federal Duty to Create Job Guarantee",
    officialTitle: "Recognizing the duty of the Federal Government to create a Federal job guarantee.",
  },
  {
    guid: "BILLS-119hres1582",
    billType: "hres",
    headline: "Recognize need to support mothers in workforce through Mom Economy",
    officialTitle:
      "Recognizing that the United States needs to support and strengthen mothers in the workforce by investing in the Mom Economy.",
  },
  {
    guid: "BILLS-119hres16",
    billType: "hres",
    headline: "Recognizes Russian actions in Ukraine as genocide",
    officialTitle: "Recognizing Russian actions in Ukraine as a genocide.",
  },
  {
    guid: "BILLS-119hres1688",
    billType: "hres",
    headline: "Honor John Wayne and oppose airport name removal",
    officialTitle:
      "Honoring the life and legacy of John Wayne, recognizing his enduring contributions to the cultural heritage of the United States, and expressing disappointment in the decision to remove his name from the Orange County, California, airport.",
  },
  {
    guid: "BILLS-119hres185",
    billType: "hres",
    headline: "Recognize obesity as a disease needing prevention and treatment",
    officialTitle:
      "Recognizing the need of Congress to prevent, address, and treat obesity as a disease in the United States on this World Obesity Day, March 4, 2025.",
  },
  {
    guid: "BILLS-119hres245",
    billType: "hres",
    headline: "Recognizes Sjögren's disease and supports April 2025 awareness month",
    officialTitle:
      "Recognizing the significance of Sjögren’s disease as a serious and systemic autoimmune disease and expressing support for the designation of April 2025 as Sjögren’s Awareness Month.",
  },
  {
    guid: "BILLS-119hres290",
    billType: "hres",
    headline: "Recognizes threat to grid reliability from retiring power plants",
    officialTitle:
      "Recognizing that the retirement of nonintermittent electric generation facilities, before facilities with equal or greater reliability attributes are available, is a threat to the reliability of the United States electric grid.",
  },
  {
    guid: "BILLS-119hres303",
    billType: "hres",
    headline: "Recognizes Tren de Aragua as alien enemies invading the United States",
    officialTitle:
      "Recognizing that members and affiliates of Tren de Aragua are alien enemies perpetrating an invasion of the United States and affirming that the President is exercising his constitutional authority to repel that invasion.",
  },
  {
    guid: "BILLS-119hres347",
    billType: "hres",
    headline: "Recognizes Environmental Justice Legacy and Climate Change Impacts",
    officialTitle:
      "Recognizing the significant impact and legacy of Cecil Corbin-Mark in the environmental justice community and further recognizing that climate change most severely impacts vulnerable and disadvantaged communities in the United States and around the world, and that it is the responsibility of the United States Government to work with its global partners to promote environmental justice.",
  },
  {
    guid: "BILLS-119hres414",
    billType: "hres",
    headline: "Recognizes U.S. obligation to provide reparations for slavery",
    officialTitle:
      "Recognizing that the United States has a moral and legal obligation to provide reparations for the crime of enslavement of Africans and its lasting harm on the lives of millions of Black people in the United States.",
  },
  {
    guid: "BILLS-119hres522",
    billType: "hres",
    headline: "Recognizes Adriana Smith case and maternal health concerns",
    officialTitle:
      "Recognizing that Adriana Smith and her family’s prolonged ordeal without their consent is the direct result of the Black maternal health crisis, the danger of laws that give rights to fetuses and take them away from pregnant people, and anti-abortion laws that continue to harm people who can become pregnant.",
  },
  {
    guid: "BILLS-119hres559",
    billType: "hres",
    headline: "Supports diplomatic and humanitarian efforts for peace in Democratic Republic of Congo",
    officialTitle:
      "Recognizing the urgent need for peace, stability, and reconciliation in the Democratic Republic of the Congo (DRC) and supporting diplomatic, economic, and humanitarian efforts to achieve lasting peace in the region.",
  },
  {
    guid: "BILLS-119hres568",
    billType: "hres",
    headline: "Recognizes climate change as a public health threat requiring coordinated action",
    officialTitle:
      "Recognizing that climate change poses a growing threat to public health and necessitates coordinated action to mitigate its impacts and safeguard the health and well-being of all people in the United States.",
  },
  {
    guid: "BILLS-119hres601",
    billType: "hres",
    headline: "Recognizing Federal Leadership in Biomedical Research",
    officialTitle: "Recognizing the duty of the Federal Government to lead the world in biomedical research.",
  },
  {
    guid: "BILLS-119hres631",
    billType: "hres",
    headline: "Recognizes national debt as threat to security",
    officialTitle: "Recognizing the national debt as a threat to national security.",
  },
  {
    guid: "BILLS-119hres660",
    billType: "hres",
    headline: "Recognizing U.S. moral obligation to ensure justice for all",
    officialTitle:
      "Recognizing that the United States has a moral obligation to meet its foundational promise of guaranteed justice for all.",
  },
  {
    guid: "BILLS-119hres680",
    billType: "hres",
    headline: "Recognizes suicide as public health problem, supports 988 Day",
    officialTitle:
      "Recognizing suicide as a serious public health problem, expressing support for the designation of September 8, 2025, as 988 Day and the role of 988 Suicide and Crisis Lifeline, and for other purposes.",
  },
  {
    guid: "BILLS-119hres876",
    billType: "hres",
    headline: "Recognizes genocide of Palestinian people in Gaza",
    officialTitle: "Recognizing the genocide of the Palestinian people in Gaza.",
  },
  {
    guid: "BILLS-119sres250",
    billType: "sres",
    headline: "Recognizes National Foster Care Month and Encourages Policy Improvements",
    officialTitle:
      "Recognizing National Foster Care Month as an opportunity to raise awareness about the challenges of children in the foster care system, and encouraging Congress to implement policies to improve the lives of children in the foster care system.",
  },
  {
    guid: "BILLS-119sres318",
    billType: "sres",
    headline: "Recognize climate change as a public health threat",
    officialTitle:
      "Recognizing that climate change poses a growing threat to public health and necessitates coordinated action to mitigate its impacts and safeguard the health and well-being of all people in the United States.",
  },
  {
    guid: "BILLS-119sres376",
    billType: "sres",
    headline: "Recognizes suicide as public health problem, supports 988 Day",
    officialTitle:
      "Recognizing suicide as a serious public health problem, expressing support for the designation of September 8, 2025, as 988 Day and the role of 988 Suicide and Crisis Lifeline.",
  },
  {
    guid: "BILLS-119sres385",
    billType: "sres",
    headline: "Recognize Suicide as Public Health Problem",
    officialTitle:
      "Recognizing suicide as a serious public health problem and expressing support for the designation of September as National Suicide Prevention Month.",
  },
  {
    guid: "BILLS-119sres552",
    billType: "sres",
    headline: "Recognizes oceans are warming from human-caused climate change",
    officialTitle: "Recognizing that oceans are warming due to human-caused climate change.",
  },
  {
    guid: "BILLS-119sres785",
    billType: "sres",
    headline: "Celebrate Title IX accomplishments and educational equality",
    officialTitle:
      "Celebrating the accomplishments of title IX of the Education Amendments of 1972, also known as the Patsy Takemoto Mink Equal Opportunity in Education Act, and recognizing the need to continue pursuing the goal of educational opportunities for all women and girls.",
  },
  {
    guid: "BILLS-119sres899",
    billType: "sres",
    headline: "Recognize Suicide as Public Health Problem",
    officialTitle:
      "Recognizing suicide as a serious public health problem and expressing support for the designation of September as National Suicide Prevention Month.",
  },
  {
    guid: "BILLS-119sres901",
    billType: "sres",
    headline: "Recognize need to support mothers in workforce through Mom Economy",
    officialTitle:
      "Recognizing that the United States needs to support and strengthen mothers in the workforce by investing in the Mom Economy.",
  },
];

/**
 * The maintainers' answers of 2026-12-11 to the review's open questions: ceremonial, by guid (CURATED_OVERRIDES true),
 * with the headline and official title each stored processed bill had on 2026-12-11.
 */
export const CEREMONIAL_2026_12_11: readonly ReviewedResolution[] = [
  {
    guid: "BILLS-119hres787",
    billType: "hres",
    headline: "Designate September 2025 as Hawaiian History Month",
    officialTitle:
      "Expressing support for the designation of September 2025 as Hawaiian History Month to recognize the history, culture and contributions of Native Hawaiians and reaffirm the United States Federal trust responsibility to the Native Hawaiian community to support their well-being.",
  },
  {
    guid: "BILLS-119hres1590",
    billType: "hres",
    headline: "Designate September 2026 as Hawaiian History Month",
    officialTitle:
      "Expressing support for the designation of September 2026 as Hawaiian History Month to recognize the history, culture, and contributions of Native Hawaiians and reaffirm the United States Federal trust responsibility to the Native Hawaiian Community to support their well-being.",
  },
  {
    guid: "BILLS-119sres419",
    billType: "sres",
    headline: "Designate September 2025 as Hawaiian History Month",
    officialTitle:
      "Expressing support for the designation of September 2025 as Hawaiian History Month to recognize the history, culture and contributions of Native Hawaiians and reaffirm the United States Federal trust responsibility to the Native Hawaiian Community to support their well-being.",
  },
  {
    guid: "BILLS-119hres329",
    billType: "hres",
    headline: "Commemorates Louisville shootings and reaffirms commitment against gun violence",
    officialTitle:
      "Commemorating the second anniversary of the shootings that occurred in Louisville, Kentucky, on April 10, 2023, in the Old National Bank building, and near Jefferson Community and Technical College and the shooting on April 15, 2023, in Chickasaw Park, honoring the memory of the victims of the attacks, expressing support to all those impacted by these tragedies, and reaffirming the commitment of the House of Representatives to support all victims of gun violence.",
  },
  {
    guid: "BILLS-119hres1572",
    billType: "hres",
    headline: "Recognize National LGBTQ+ Servicemembers and Veterans Day",
    officialTitle: "Encouraging the recognition of a National LGBTQ+ Servicemembers and Veterans Day.",
  },
  {
    guid: "BILLS-119sres408",
    billType: "sres",
    headline: "Recognizes September 20, 2025, as National LGBTQ+ Servicemembers and Veterans Day",
    officialTitle: "Recognizing September 20, 2025, as National LGBTQ+ Servicemembers and Veterans Day.",
  },
  {
    guid: "BILLS-119sres868",
    billType: "sres",
    headline: "Recognize September 20, 2026 as LGBTQ+ Servicemembers and Veterans Day",
    officialTitle: "Recognizing September 20, 2026, as National LGBTQ+ Servicemembers and Veterans Day.",
  },
  {
    guid: "BILLS-119sres756",
    billType: "sres",
    headline: "Recognize Gun Violence Awareness Day and Month",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres457",
    billType: "hres",
    headline: "Designate June 6, 2025 as National Gun Violence Awareness Day",
    officialTitle:
      "Expressing support for the designation of June 6, 2025, as National Gun Violence Awareness Day and June 2025 as National Gun Violence Awareness Month.",
  },
  {
    guid: "BILLS-119sres260",
    billType: "sres",
    headline: "Designates June 6, 2025 as National Gun Violence Awareness Day",
    officialTitle:
      "Expressing support for the designation of June 6, 2025, as National Gun Violence Awareness Day and June 2025 as National Gun Violence Awareness Month.",
  },
  {
    guid: "BILLS-119hres1342",
    billType: "hres",
    headline: "Designate June 5, 2026, as National Gun Violence Awareness Day",
    officialTitle:
      "Expressing support for the designation of June 5, 2026, as National Gun Violence Awareness Day and June 2026 as National Gun Violence Awareness Month.",
  },
  {
    guid: "BILLS-119hres1477",
    billType: "hres",
    headline: "Honors Small Firearm Makers and Designates National Shooting Sports Month",
    officialTitle:
      "Honoring the contributions of small manufacturers of firearms to the economy, culture, and recreational heritage of the United States and supporting the designation of August 2026 as National Shooting Sports Month.",
  },
  {
    guid: "BILLS-119hconres18",
    billType: "hconres",
    headline: "Recognize Abortion Providers Appreciation Day",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hconres78",
    billType: "hconres",
    headline: "Honor Abortion Providers Day",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sconres9",
    billType: "sconres",
    headline: "Recognize abortion providers on March 10",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1225",
    billType: "hres",
    headline: "Commend Pakistan for mediating U.S.-Israel-Iran peace",
    officialTitle:
      "Commending the Islamic Republic of Pakistan for its efforts to facilitate peace between the United States and Israel with Iran.",
  },
  {
    guid: "BILLS-119hres219",
    billType: "hres",
    headline: "Recognizes Fellowship Programs for Foreign Affairs Workforce",
    officialTitle:
      "Recognizing the contributions of the Charles B. Rangel Graduate Fellowship Program, the Thomas R. Pickering Foreign Affairs Graduate Fellowship Program, the William D. Clarke, Sr. Diplomatic Security Fellowship, and the Donald M. Payne International Development Graduate Fellowship Program to advance America’s national security, development, and diplomacy efforts.",
  },
  {
    guid: "BILLS-119hres225",
    billType: "hres",
    headline: "Designate March as Autoimmune Awareness Month",
    officialTitle:
      "Supporting the designation of March as Autoimmune Awareness Month and supporting efforts to increase awareness of autoimmune diseases and increase funding for autoimmune disease research.",
  },
  {
    guid: "BILLS-119sres210",
    billType: "sres",
    headline: "Honor Blinded Veterans Association 80th Anniversary",
    officialTitle: "Honoring and commending the 80th anniversary of the Blinded Veterans Association.",
  },
  {
    guid: "BILLS-119sres437",
    billType: "sres",
    headline: "Honors pilots and personnel in Operation Midnight Hammer",
    officialTitle:
      "Honoring the pilots, maintainers, analysts, sailors, support aircraft, and families, among various other essential groups involved in the success of Operation Midnight Hammer.",
  },
  {
    guid: "BILLS-119sres482",
    billType: "sres",
    headline: "Recognize National Veterans Small Business Week",
    officialTitle:
      "Recognizing the week of November 3 through November 7, 2025, as National Veterans Small Business Week.",
  },
  {
    guid: "BILLS-119sres509",
    billType: "sres",
    headline: "Designates October 16, 2025 and 2026 as World Food Day",
    officialTitle: "Designating October 16, 2025, and October 16, 2026, as World Food Day.",
  },
  {
    guid: "BILLS-119sres540",
    billType: "sres",
    headline: "Recognizes Human Rights Day and Universal Declaration Anniversary",
    officialTitle:
      "Recognizing Human Rights Day on December 10, 2025, and commemorating the 77th anniversary of the Universal Declaration of Human Rights and the Celebration of Human Rights Day.",
  },
  {
    guid: "BILLS-119sres580",
    billType: "sres",
    headline: "Honor cops who protected Capitol on January 6",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres587",
    billType: "sres",
    headline: "National School Choice Week",
    officialTitle: null,
  },
  {
    guid: "BILLS-119sres613",
    billType: "sres",
    headline: "Recognize Army-Navy Football Game as America's Game",
    officialTitle: "A resolution recognizing the Army-Navy football game as America’s Game.",
  },
  {
    guid: "BILLS-119sres762",
    billType: "sres",
    headline: "Designate Second Friday in June as National Service and Conservation Corps Day",
    officialTitle:
      "Supporting the designation of the second Friday in June as National Service and Conservation Corps Day.",
  },
  {
    guid: "BILLS-119sres933",
    billType: "sres",
    headline: "Designate October 2026 as National Dyslexia Awareness Month",
    officialTitle: "Expressing support for the designation of October 2026 as National Dyslexia Awareness Month.",
  },
  {
    guid: "BILLS-119sres958",
    billType: "sres",
    headline: "Recognize National Veterans Small Business Week",
    officialTitle:
      "Recognizing the week of November 9 through November 13, 2026, as National Veterans Small Business Week.",
  },
  {
    guid: "BILLS-119sres246",
    billType: "sres",
    headline: "Recognize Jewish American Heritage Month and Counter Antisemitism",
    officialTitle:
      "Recognizing the significance of Jewish American Heritage Month and calling on elected officials and civil society leaders to counter antisemitism.",
  },
  {
    guid: "BILLS-119hres352",
    billType: "hres",
    headline: "Calls on leaders to counter antisemitism and educate on Jewish American contributions",
    officialTitle:
      "Calling on elected officials and civil society leaders to counter antisemitism and educate the public on the contributions of the Jewish American community.",
  },
  {
    guid: "BILLS-119hres1251",
    billType: "hres",
    headline: "Fight antisemitism and celebrate Jewish-American contributions",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1565",
    billType: "hres",
    headline: "Issue Commemorative Stamp Honoring Lewis Howard Latimer",
    officialTitle:
      "Expressing the sense of the House of Representatives that the United States Postal Service should issue a commemorative postage stamp honoring Lewis Howard Latimer, in recognition of his distinctive life, scientific achievements, and his civic contributions to technological advancement, to commemorate the 178th year anniversary of his birth and that the Citizens Stamp Advisory Committee should recommend to the Postmaster General that such a stamp be issued.",
  },
  {
    guid: "BILLS-119hres69",
    billType: "hres",
    headline: "Celebrates Hindu Americans and condemns anti-Hindu bigotry",
    officialTitle:
      "Celebrating Hindu Americans, condemning attacks on Hindu places of worship, Hinduphobia, and anti-Hindu bigotry, and for other purposes.",
  },
  {
    guid: "BILLS-119hconres21",
    billType: "hconres",
    headline: "Recognizes wage disparity between men and women",
    officialTitle: "Recognizing the significance of equal pay and the disparity between wages paid to men and women.",
  },
  {
    guid: "BILLS-119hres1637",
    billType: "hres",
    headline: "Recognizes pay gap between disabled women and nondisabled men",
    officialTitle:
      "Recognizing the significance of equal pay and the pay disparity between disabled women and nondisabled men.",
  },
  {
    guid: "BILLS-119sconres41",
    billType: "sconres",
    headline: "Recognizes wage gap between Latinas and White men",
    officialTitle:
      "Recognizing the significance of equal pay and the disparity in wages paid to Latinas in comparison to White, non-Hispanic men.",
  },
  {
    guid: "BILLS-119hres1004",
    billType: "hres",
    headline: "Honor MLK and stand against hate",
    officialTitle: null,
  },
  {
    guid: "BILLS-119hres1077",
    billType: "hres",
    headline: "Honor a Black Army pioneer with a stamp",
    officialTitle: null,
  },
];
