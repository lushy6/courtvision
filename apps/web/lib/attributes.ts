const groupKeys: Record<string, readonly string[]> = {
  Shooting: ['midRange', 'catchShoot3', 'pullUp3', 'freeThrow'],
  Finishing: ['rimFinishing', 'postScoring', 'foulDrawing'],
  Playmaking: ['ballHandling', 'playmaking', 'ballSecurity', 'screenSetting', 'offBallMovement'],
  Defense: ['perimeterContest', 'interiorDefense', 'rimProtection', 'stealDeflection', 'foulDiscipline', 'helpIQ'],
  Rebounding: ['offRebounding', 'defRebounding'],
  Physical: ['speed', 'acceleration', 'lateralQuickness', 'vertical', 'strength', 'stamina', 'durability'],
  Mental: ['shotIQ', 'basketballIQ', 'clutch', 'composure', 'consistency'],
};

export const attributeGroups = Object.keys(groupKeys);
export const attributeGroup = (key: string) => Object.entries(groupKeys).find(([, keys]) => keys.includes(key))?.[0] ?? 'Mental';
export const attributeNames: Record<string, string> = {
  catchShoot3: 'Catch & shoot 3', pullUp3: 'Pull-up 3', midRange: 'Mid-range',
  offRebounding: 'Offensive rebounding', defRebounding: 'Defensive rebounding',
  shotIQ: 'Shot IQ', helpIQ: 'Help IQ', basketballIQ: 'Basketball IQ',
};
