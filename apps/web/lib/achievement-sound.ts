'use client';
import { readSoundPrefs } from './sound';

let context: AudioContext | null = null;
/** Call synchronously from a click/key action, never from mount or replay evaluation. */
export function armAchievementAudio() {
  try {
    if (!readSoundPrefs().enabled || !navigator.userActivation?.isActive) return;
    const Audio = window.AudioContext;
    if (!Audio) return;
    context ??= new Audio();
    if(context.state==='suspended')void context.resume().catch(()=>{});
  } catch { /* Persistence and claims do not depend on audio hardware. */ }
}
export function playAchievementChime(tier: string): boolean {
  try {
    const prefs=readSoundPrefs(),c=context;
    if(!prefs.enabled||prefs.volume<=0||!c||c.state!=='running')return false;
    const notes=tier==='Platinum'?[261.63,329.63,392,523.25,659.25]:tier==='Gold'?[392,493.88,587.33,783.99]:tier==='Silver'?[440,554.37,659.25]:[523.25,659.25];
    notes.forEach((frequency,i)=>{
      const start=c.currentTime+i*.065,duration=tier==='Platinum'?.65:.26;
      const gain=c.createGain(),osc=c.createOscillator();osc.type='sine';osc.frequency.value=frequency;
      gain.gain.setValueAtTime(.0001,start);gain.gain.exponentialRampToValueAtTime(.1*prefs.volume/Math.sqrt(notes.length),start+.012);gain.gain.exponentialRampToValueAtTime(.0001,start+duration);
      osc.connect(gain);gain.connect(c.destination);osc.start(start);osc.stop(start+duration+.02);
    });return true;
  } catch { return false; }
}
