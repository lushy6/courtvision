/** ISO 3166 alpha-2 → alpha-3 for countries that appear in League rosters (BBRef uses alpha-2). */
const MAP: Record<string, string> = {
  AO: 'AGO', AR: 'ARG', AT: 'AUT', AU: 'AUS', BA: 'BIH', BE: 'BEL', BR: 'BRA', BS: 'BHS', CA: 'CAN', CD: 'COD',
  CH: 'CHE', CM: 'CMR', CN: 'CHN', CV: 'CPV', CZ: 'CZE', DE: 'DEU', DK: 'DNK', DO: 'DOM', EE: 'EST', EG: 'EGY',
  ES: 'ESP', FI: 'FIN', FR: 'FRA', GB: 'GBR', GE: 'GEO', GH: 'GHA', GN: 'GIN', GR: 'GRC', HR: 'HRV', HU: 'HUN',
  IL: 'ISR', IT: 'ITA', JM: 'JAM', JP: 'JPN', KR: 'KOR', LT: 'LTU', LV: 'LVA', ME: 'MNE', MK: 'MKD', ML: 'MLI',
  MX: 'MEX', NG: 'NGA', NL: 'NLD', NZ: 'NZL', PH: 'PHL', PL: 'POL', PR: 'PRI', PT: 'PRT', RS: 'SRB', RU: 'RUS',
  SE: 'SWE', SI: 'SVN', SN: 'SEN', SS: 'SSD', SD: 'SDN', TR: 'TUR', TT: 'TTO', UA: 'UKR', US: 'USA', VE: 'VEN',
  ZA: 'ZAF',
};

export function alpha3(alpha2: string): string | undefined {
  return MAP[alpha2.toUpperCase()];
}
