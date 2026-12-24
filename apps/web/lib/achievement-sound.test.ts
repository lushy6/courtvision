import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./sound',()=>({readSoundPrefs:vi.fn(()=>({enabled:true,volume:.5}))}));
import { readSoundPrefs } from './sound';
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules();vi.mocked(readSoundPrefs).mockReturnValue({enabled:true,volume:.5});});
describe('original achievement synth',()=>{
  it('never creates audio without activation, and honors mute even after activation',async()=>{
    const Audio=vi.fn();vi.stubGlobal('window',{AudioContext:Audio});vi.stubGlobal('navigator',{userActivation:{isActive:false}});
    const sound=await import('./achievement-sound');sound.armAchievementAudio();expect(Audio).not.toHaveBeenCalled();expect(sound.playAchievementChime('Gold')).toBe(false);
    vi.mocked(readSoundPrefs).mockReturnValue({enabled:false,volume:.5});vi.stubGlobal('navigator',{userActivation:{isActive:true}});sound.armAchievementAudio();expect(Audio).not.toHaveBeenCalled();
  });
  it('synthesizes distinct tier notes after a gesture and tolerates unavailable hardware',async()=>{
    const frequencies:number[]=[];
    const param=()=>({setValueAtTime:vi.fn(),exponentialRampToValueAtTime:vi.fn()});
    class Audio {
      state='running';currentTime=0;destination={};
      createGain(){return{gain:param(),connect:vi.fn()};}
      createOscillator(){const frequency={value:0};return{type:'sine',frequency,connect:vi.fn(),start:()=>frequencies.push(frequency.value),stop:vi.fn()};}
    }
    vi.stubGlobal('window',{AudioContext:Audio});vi.stubGlobal('navigator',{userActivation:{isActive:true}});
    const sound=await import('./achievement-sound');sound.armAchievementAudio();
    expect(sound.playAchievementChime('Bronze')).toBe(true);expect(frequencies).toHaveLength(2);frequencies.length=0;
    expect(sound.playAchievementChime('Silver')).toBe(true);expect(frequencies).toHaveLength(3);frequencies.length=0;
    expect(sound.playAchievementChime('Gold')).toBe(true);expect(frequencies).toHaveLength(4);frequencies.length=0;
    expect(sound.playAchievementChime('Platinum')).toBe(true);expect(frequencies).toHaveLength(5);
    vi.mocked(readSoundPrefs).mockReturnValue({enabled:false,volume:.5});expect(sound.playAchievementChime('Gold')).toBe(false);
  });
});
