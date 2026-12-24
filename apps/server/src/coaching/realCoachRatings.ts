/**
 * Curated ratings for the invented head coaches (offense, defense, development, man management, adaptivity 0–1).
 * Tiers: elite 88–95, strong 80–88, established 74–84, new/unproven 70–78.
 * Used when a franchise is created; coaches not listed (fictional market hires) keep generated ratings.
 */
export interface RealCoachRating { offense: number; defense: number; development: number; management: number; adaptivity: number }

const r = (offense: number, defense: number, development: number, management: number, adaptivity: number): RealCoachRating =>
  ({ offense, defense, development, management, adaptivity });

export const REAL_COACH_RATINGS: Readonly<Record<string, RealCoachRating>> = {
  // Elite
  'Perrin Fairlock': r(90, 94, 88, 95, 0.92),
  'Leander Ravensole': r(93, 86, 84, 90, 0.9),
  'Jarvis Drummel': r(91, 88, 85, 93, 0.85),
  'Alden Brackwater': r(89, 93, 92, 88, 0.9),
  'Merritt Eastmere': r(89, 89, 80, 92, 0.95),
  'Boaz Hollowell': r(92, 88, 80, 84, 0.88),
  'Nolan Lockridge': r(91, 84, 86, 88, 0.9),
  'Alden Abernethy': r(90, 85, 86, 84, 0.84),
  // Strong
  'Finch Pemberly': r(87, 84, 88, 86, 0.85),
  'Corin Pemberly': r(87, 88, 82, 82, 0.86),
  'Roderick Thistlewood': r(88, 85, 80, 85, 0.84),
  'Kester Kettering': r(82, 90, 84, 85, 0.82),
  'Thaddeus Netherby': r(84, 88, 80, 85, 0.8),
  'Ingram Quarrie': r(80, 86, 85, 90, 0.8),
  'Ingram Ravensole': r(82, 80, 87, 82, 0.83),
  'Hadley Kettering': r(82, 80, 86, 80, 0.8),
  'Hadley Jessop': r(85, 78, 80, 82, 0.8),
  'Quincy Marwood': r(80, 82, 84, 82, 0.76),
  // Established
  'Stellan Grimsby': r(76, 84, 82, 84, 0.75),
  'Corin Overholt': r(79, 77, 84, 80, 0.8),
  'Garrick Drummel': r(79, 78, 84, 80, 0.8),
  'Osric Stanmore': r(82, 76, 82, 78, 0.8),
  'Garrick Colvane': r(80, 80, 82, 80, 0.82),
  'Darrow Brackwater': r(77, 80, 80, 79, 0.78),
  'Boaz Ironside': r(76, 84, 78, 78, 0.78),
  'Darrow Colvane': r(76, 78, 80, 78, 0.76),
  'Jarvis Eastmere': r(74, 76, 84, 80, 0.74),
  // New / unproven
  'Emory Ironside': r(75, 74, 76, 76, 0.74),
  'Emory Jessop': r(72, 74, 76, 76, 0.72),
  'Finch Quarrie': r(72, 76, 74, 80, 0.7),
  // Former head coaches in the hiring pool
  'Leander Stanmore': r(86, 87, 82, 84, 0.84),
  'Kester Lockridge': r(84, 86, 86, 86, 0.8),
  'Merritt Fairlock': r(84, 82, 76, 90, 0.78),
  'Nolan Marwood': r(87, 86, 82, 80, 0.78),
};

/** Approximate birth years for the curated coaches (coach development ages). */
export const REAL_COACH_BIRTH_YEAR: Readonly<Record<string, number>> = {
  'Perrin Fairlock': 1970, 'Leander Ravensole': 1959, 'Jarvis Drummel': 1965, 'Alden Brackwater': 1985, 'Merritt Eastmere': 1977, 'Boaz Hollowell': 1988,
  'Nolan Lockridge': 1984, 'Alden Abernethy': 1966, 'Finch Pemberly': 1967, 'Corin Pemberly': 1967, 'Roderick Thistlewood': 1969, 'Kester Kettering': 1977,
  'Thaddeus Netherby': 1970, 'Ingram Quarrie': 1979, 'Ingram Ravensole': 1988, 'Hadley Kettering': 1979, 'Hadley Jessop': 1981, 'Quincy Marwood': 1984,
  'Stellan Grimsby': 1978, 'Corin Overholt': 1982, 'Garrick Drummel': 1986, 'Osric Stanmore': 1982, 'Garrick Colvane': 1976, 'Darrow Brackwater': 1984,
  'Boaz Ironside': 1985, 'Darrow Colvane': 1985, 'Jarvis Eastmere': 1976, 'Emory Ironside': 1985, 'Emory Jessop': 1972, 'Finch Quarrie': 1970,
  'Leander Stanmore': 1973, 'Kester Lockridge': 1965, 'Merritt Fairlock': 1961, 'Nolan Marwood': 1969,
};
