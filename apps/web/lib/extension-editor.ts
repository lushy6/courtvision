import type { ExtensionTerms } from './extension-api';
export function buildExtensionTerms(identity:Omit<Extract<ExtensionTerms,{salaries:number[]}>, 'salaries'>,mode:'FIXED'|'ROOKIE'|'DESIGNATED',schedule:string,percentage:string):ExtensionTerms {
  const values=schedule.split(',').map(s=>Number(s.trim()));
  if(values.length<1||values.length>5||values.some(n=>!Number.isSafeInteger(n)||n<=0||n>1_000_000_000))throw new Error('Enter one to five positive whole-number salaries or year percentages, separated by commas.');
  if(!Number.isSafeInteger(identity.firstSeason)||identity.firstSeason<2023||identity.firstSeason>9998)throw new Error('Enter a valid first season.');
  if(mode==='FIXED')return {...identity,salaries:values};
  const bp=Number(percentage);
  if(!Number.isInteger(bp)||bp<1||bp>10000||values[0]!==10000||values.some(n=>n>20000))throw new Error('Use basis points: first year 10000, following years up to 20000, cap percentage 1–10000. The server checks legal limits.');
  return {...identity,relativeBasisPoints:values,clause:mode==='ROOKIE'?{kind:'CAP_PERCENT_ROOKIE',higherBasisPoints:bp}:{kind:'CAP_PERCENT',basisPoints:bp}};
}
