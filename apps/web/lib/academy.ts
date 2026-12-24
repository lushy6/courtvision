import type { AcademyLessonId } from '@nba/server/api';

/** GM Academy content. Lesson ids mirror ACADEMY_LESSONS in apps/server/src/executive/meta.ts. */
export interface GlossaryEntry { term: string; definition: string }
export const GLOSSARY: Record<string, GlossaryEntry> = {
  'salary-cap': { term: 'Salary cap', definition: 'The payroll line below which a team can sign free agents outright with cap space.' },
  'luxury-tax': { term: 'Luxury tax', definition: 'A penalty owed on every dollar of payroll above the tax line; rates rise the further over you go and for repeat taxpayers.' },
  'first-apron': { term: 'First apron', definition: 'A payroll line above the tax. Teams over it lose the full MLE, sign-and-trade acquisitions and taking back more salary than they send.' },
  'second-apron': { term: 'Second apron', definition: 'The strictest line. Teams over it cannot aggregate salaries in trades, use the taxpayer MLE or trade cash, and their future first can be frozen.' },
  'cap-hold': { term: 'Cap hold', definition: 'A placeholder charge for your own free agents and unsigned picks that counts against the cap until renounced or signed.' },
  'bird-rights': { term: 'Bird rights', definition: 'The right to re-sign your own free agent over the cap, up to the max, after three seasons with the team (Early Bird after two, Non-Bird after one).' },
  'mle': { term: 'Mid-level exception', definition: 'An exception that lets over-the-cap teams sign a free agent to a set starting salary. Non-taxpayer, taxpayer and room versions exist.' },
  'rookie-scale': { term: 'Rookie scale', definition: 'Fixed first-round contracts by draft slot: two guaranteed years plus team options for years three and four.' },
  'extension': { term: 'Extension', definition: 'A new contract signed before a player reaches free agency. Rookie and veteran extensions have their own windows and raise limits.' },
  'qualifying-offer': { term: 'Qualifying offer', definition: 'A one-year offer that makes your expiring player a restricted free agent, letting you match any offer sheet.' },
  'offer-sheet': { term: 'Offer sheet', definition: 'A contract a restricted free agent signs with another team; the original team has the matching window to keep him on the same terms.' },
  'salary-matching': { term: 'Salary matching', definition: 'Over-the-cap teams must take back salary within set limits of what they send out in a trade.' },
  'trade-exception': { term: 'Trade exception', definition: 'Credit created when you send out more salary than you take back, usable later to absorb a player.' },
  'stepien': { term: 'Stepien rule', definition: 'A team cannot be without a first-round pick in two consecutive future drafts.' },
  'two-way': { term: 'Two-way contract', definition: 'A deal splitting a player between the Development League and the League roster with a cap on active games.' },
  'draft-lottery': { term: 'Draft lottery', definition: 'The drawing that sets the top four picks among non-playoff teams; worse records get better odds.' },
  'potential': { term: 'Potential', definition: 'A scouting estimate of the rating a player may reach. Development, age and coaching decide how close he gets.' },
  'owner-trust': { term: 'Owner trust', definition: 'How much your owner believes in your plan, moved by results against the mandates you accepted each preseason.' },
  'nba-cup': { term: 'League Cup', definition: 'The in-season tournament: group games count in the standings; the knockout final does not.' },
  'play-in': { term: 'Play-In', definition: 'Seeds 7–10 in each conference play for the last two playoff spots.' },
};

export interface Lesson { id: AcademyLessonId; title: string; summary: string; points: string[]; terms: string[]; href: string | null; hrefLabel: string }
export const LESSONS: Lesson[] = [
  { id: 'salary-cap', title: 'The salary cap & aprons', summary: 'Every move starts with knowing which payroll line you sit under.', terms: ['salary-cap', 'luxury-tax', 'first-apron', 'second-apron', 'cap-hold'], href: '/gm', hrefLabel: 'Open the GM ledger',
    points: ['Under the cap you can sign anyone into your space; over it you work with exceptions and Bird rights.', 'Cap holds count against space until you renounce them — clearing space often means giving up rights.', 'The tax is money; the aprons are rules. Crossing the second apron limits how you can trade and sign.'] },
  { id: 'bird-rights', title: 'Bird rights', summary: 'Why keeping your own players is easier than buying new ones.', terms: ['bird-rights', 'cap-hold', 'qualifying-offer'], href: '/gm', hrefLabel: 'Review your contracts',
    points: ['Full Bird rights let you exceed the cap to re-sign your own player up to the max.', 'Rights travel with a player in a trade, so acquired players can still be re-signed.', 'Renouncing a player frees his cap hold but forfeits the rights for good.'] },
  { id: 'extensions', title: 'Extensions', summary: 'Lock players up before free agency — at a price.', terms: ['extension', 'rookie-scale'], href: '/extensions', hrefLabel: 'Open extensions',
    points: ['Rookie-scale players can extend after their third season, before the deadline.', 'Veterans have their own windows and raise limits.', 'Players weigh role, money and team direction; an extension that fails now may cost more in free agency.'] },
  { id: 'trades', title: 'Making trades', summary: 'Salary matching, aprons and the value of picks.', terms: ['salary-matching', 'trade-exception', 'stepien', 'second-apron'], href: '/trades', hrefLabel: 'Open the trade machine',
    points: ['Over the cap, the salary you take back must stay within the matching range.', 'Second-apron teams cannot combine contracts to match a bigger one.', 'You can never leave yourself without a first in back-to-back future drafts.'] },
  { id: 'draft', title: 'The draft', summary: 'Lottery odds, scouting and rookie contracts.', terms: ['draft-lottery', 'rookie-scale', 'two-way', 'potential'], href: '/draft', hrefLabel: 'Open the draft board',
    points: ['The lottery decides the top four picks; the rest follow by record.', 'First-rounders sign fixed scale deals; second-rounders and undrafted players are negotiated.', 'Scouting reports estimate potential — they are not guarantees.'] },
  { id: 'free-agency', title: 'Free agency', summary: 'Cap space, exceptions and restricted free agents.', terms: ['mle', 'qualifying-offer', 'offer-sheet', 'cap-hold'], href: '/offseason', hrefLabel: 'Open the offseason hub',
    points: ['Decide early whether you are a cap-space team or an exception team — you rarely get both.', 'A restricted free agent can sign an offer sheet; his team then gets the right to match.', 'Players compare money, role, contention and market.'] },
  { id: 'coaching', title: 'Coaching staff', summary: 'Your head coach and assistants shape every game.', terms: [], href: '/coaching', hrefLabel: 'Open coaching',
    points: ['Coaches have tactical, development and motivation strengths.', 'In-season adjustments react to how your team is actually playing.', 'Coaches grow with age and results, and decline late in their careers.'] },
  { id: 'development', title: 'Player development', summary: 'How young players get better — and veterans slow down.', terms: ['potential'], href: '/players', hrefLabel: 'Browse players',
    points: ['Young players grow toward their potential each offseason; minutes and coaching help.', 'Growth slows in the late twenties and decline begins in the thirties.', 'Development League assignments keep prospects playing.'] },
  { id: 'owner', title: 'Your owner', summary: 'Mandates, trust and job security.', terms: ['owner-trust', 'luxury-tax'], href: null, hrefLabel: 'Owner office opens from the inbox',
    points: ['Each preseason you accept mandates: wins, playoffs, finances or development.', 'Trust rises and falls with your results against those mandates.', 'Low trust puts you on the hot seat.'] },
  { id: 'nba-cup', title: 'League Cup & Play-In', summary: 'The in-season tournament and the road to the playoffs.', terms: ['nba-cup', 'play-in'], href: '/cup', hrefLabel: 'Open the League Cup',
    points: ['Cup group games are regular-season games and count in the standings.', 'The knockout rounds run in December; the final does not count in the standings.', 'Seeds 7–10 go to the Play-In; only two per conference advance.'] },
];
export const lesson = (id: string) => LESSONS.find((l) => l.id === id) ?? null;

/** Keyboard shortcuts listed in the help sheet. */
export const SHORTCUTS: [string, string][] = [['?', 'Open this help'], ['Ctrl K', 'Command palette'], ['Esc', 'Pause menu / close dialogs'], ['↑ ↓ Enter', 'Move and select in menus']];

/** `?` must never fire while the player is typing (inputs, textareas, selects, search, editable text). */
export function isTypingTarget(el: Element | null): boolean {
  if (!el) return false;
  const h = el as HTMLElement;
  if (h.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'checkbox' && (el as HTMLInputElement).type !== 'radio' && (el as HTMLInputElement).type !== 'button';
  return !!el.closest('[role="search"],[role="searchbox"],[role="combobox"]');
}
