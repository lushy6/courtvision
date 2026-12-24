/** Invented coaching identities for the fictional league. Ratings are GAME conventions. */
export const COACH_IDENTITY_SOURCE = 'fictional';
export const HEAD_COACHES_2026: Readonly<Record<string, string>> = {
  ATL: 'Alden Abernethy',
  BOS: 'Boaz Hollowell',
  BKN: 'Corin Overholt',
  CHA: 'Darrow Brackwater',
  CHI: 'Emory Ironside',
  CLE: 'Finch Pemberly',
  DAL: 'Garrick Colvane',
  DEN: 'Hadley Jessop',
  DET: 'Ingram Quarrie',
  GSW: 'Jarvis Drummel',
  HOU: 'Kester Kettering',
  IND: 'Leander Ravensole',
  LAC: 'Merritt Eastmere',
  LAL: 'Nolan Lockridge',
  MEM: 'Osric Stanmore',
  MIA: 'Perrin Fairlock',
  MIL: 'Quincy Marwood',
  MIN: 'Roderick Thistlewood',
  NOP: 'Stellan Grimsby',
  NYK: 'Thaddeus Netherby',
  OKC: 'Alden Brackwater',
  ORL: 'Boaz Ironside',
  PHI: 'Corin Pemberly',
  PHX: 'Darrow Colvane',
  POR: 'Emory Jessop',
  SAC: 'Finch Quarrie',
  SAS: 'Garrick Drummel',
  TOR: 'Hadley Kettering',
  UTA: 'Ingram Ravensole',
  WAS: 'Jarvis Eastmere',
};
export const FORMER_COACHES = ['Kester Lockridge', 'Leander Stanmore', 'Merritt Fairlock', 'Nolan Marwood'] as const;
export const FORMER_COACH_SOURCES: string[] = [];
export const SOURCED_ASSISTANTS_2026 = [
  { id: 'osric-thistlewood', name: 'Osric Thistlewood', teamId: 'GSW', sourceUrl: '' },
  { id: 'perrin-grimsby', name: 'Perrin Grimsby', teamId: 'GSW', sourceUrl: '' },
  { id: 'quincy-netherby', name: 'Quincy Netherby', teamId: 'GSW', sourceUrl: '' },
  { id: 'roderick-abernethy', name: 'Roderick Abernethy', teamId: 'OKC', sourceUrl: '' },
  { id: 'stellan-hollowell', name: 'Stellan Hollowell', teamId: 'OKC', sourceUrl: '' },
  { id: 'thaddeus-overholt', name: 'Thaddeus Overholt', teamId: 'OKC', sourceUrl: '' },
] as const;
