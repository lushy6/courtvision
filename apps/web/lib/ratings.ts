/**
 * Presentation of ratings: 0–99 category names and descriptions, the word for each band, and a
 * one-line description of every attribute. The idea (category ratings with short plain-language
 * descriptions) follows modern basketball games; all wording here is our own.
 */

export const CATEGORY_INFO: Record<string, { name: string; short: string; blurb: string }> = {
  insideScoring: { name: 'Inside Scoring', short: 'INS', blurb: 'Finishing at the rim, scoring from the post and drawing contact in the paint.' },
  outsideScoring: { name: 'Outside Scoring', short: 'OUT', blurb: 'Making jumpers: spot-up and off-the-dribble threes, the mid-range and free throws.' },
  playmaking: { name: 'Playmaking', short: 'PLY', blurb: 'Running the offense: handling pressure, creating for others and protecting the ball.' },
  perimeterDefense: { name: 'Perimeter Defense', short: 'PER', blurb: 'Staying in front of ball handlers, contesting jumpers and jumping passing lanes.' },
  interiorDefense: { name: 'Interior Defense', short: 'INT', blurb: 'Protecting the rim, defending the post and holding position against bigger players.' },
  rebounding: { name: 'Rebounding', short: 'REB', blurb: 'Ending opponent possessions and creating second chances on the offensive glass.' },
  athleticism: { name: 'Athleticism', short: 'ATH', blurb: 'Speed, burst, leaping, strength and the engine to sustain it for heavy minutes.' },
  iq: { name: 'Basketball IQ', short: 'IQ', blurb: 'Decision making, shot selection, help-side reads, movement without the ball and poise.' },
};

/** Word for a 0–99 rating band. */
export function ratingWord(r: number): string {
  if (r >= 90) return 'Elite';
  if (r >= 82) return 'Excellent';
  if (r >= 75) return 'Strong';
  if (r >= 68) return 'Solid';
  if (r >= 60) return 'Average';
  if (r >= 50) return 'Below average';
  return 'Weak';
}

/** What each attribute governs in the simulation, in a sentence. */
export const ATTRIBUTE_INFO: Record<string, string> = {
  speed: 'Top speed with and without the ball, in transition and on closeouts.',
  acceleration: 'First-step burst: beating a defender off the bounce or recovering a step late.',
  lateralQuickness: 'Sliding side to side to stay in front of drivers.',
  vertical: 'How high and how quickly he gets off the floor for finishes, blocks and boards.',
  strength: 'Holding position, finishing through contact and not getting moved in the post.',
  stamina: 'How many minutes he can play before fatigue drags down every other skill.',
  durability: 'Resistance to injury and how quickly he bounces back from knocks.',
  rimFinishing: 'Converting layups and dunks around the basket, including in traffic.',
  postScoring: 'Scoring with his back to the basket: hooks, turnarounds and footwork.',
  midRange: 'Making two-point jumpers from the elbows, baselines and pull-ups inside the arc.',
  catchShoot3: 'Knocking down threes off the catch, in rhythm, from the corners and above the break.',
  pullUp3: 'Creating and making threes off the dribble.',
  freeThrow: 'Accuracy at the line, and how much fouling him costs the opponent.',
  ballHandling: 'Dribbling under pressure and getting where he wants to go.',
  playmaking: 'Seeing and delivering passes that lead to good shots for teammates.',
  ballSecurity: 'Avoiding turnovers: careless passes, strips and offensive fouls.',
  screenSetting: 'Setting solid screens that free the ball handler or a shooter.',
  offRebounding: 'Crashing the offensive glass and creating second-chance possessions.',
  foulDrawing: 'Getting to the line by drawing contact on drives and shots.',
  perimeterContest: 'Contesting and bothering jump shots without fouling.',
  interiorDefense: 'Defending post-ups and drives inside without giving up position.',
  rimProtection: 'Blocking and altering shots at the rim as the last line of defense.',
  stealDeflection: 'Pressuring handlers and getting hands on passes for steals and deflections.',
  defRebounding: 'Securing defensive boards to finish the opponent’s possession.',
  foulDiscipline: 'Defending without fouling; low ratings mean early foul trouble.',
  offBallMovement: 'Cutting, relocating and using screens to get open without the ball.',
  shotIQ: 'Taking good shots and passing up bad ones.',
  helpIQ: 'Rotating on time, tagging the roller and covering for beaten teammates.',
  basketballIQ: 'Overall feel for the game: reads, spacing and making the right play.',
  clutch: 'Performance when the game is close late; can lift or sink him in big moments.',
  composure: 'Staying steady under pressure, on the road and after mistakes.',
  consistency: 'How reliably he plays to his ratings night after night.',
};
