import type { ExtensionPreviewDto, ExtensionOfferResultDto, ExtensionWithdrawalResultDto } from '@nba/server/api';

export type ExtensionTerms = {playerId:string;contractId:string;expectedVersion:string;firstSeason:number} & (
  {salaries:number[]} | {clause:{kind:'CAP_PERCENT';basisPoints:number}|{kind:'CAP_PERCENT_ROOKIE';higherBasisPoints:number};relativeBasisPoints:number[]}) & {promise?:{kind:'ROTATION_MINUTES';minutes:15|20|25|30}};
export type ExtensionCommand = ExtensionTerms & {idempotencyKey:string};
export type ExtensionReply<T> = {ok:true;data:T} | {ok:false;error:string;uncertain:boolean};

export async function extensionRequest<T>(path:string, body:unknown, mutation=false):Promise<ExtensionReply<T>> {
  try {
    const base=(process.env.NBA_API_URL??'http://127.0.0.1:4000').replace(/\/$/,'');
    const response=await fetch(`${base}/api/contracts/extensions/${path}`,{method:'POST',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const json=await response.json().catch(()=>null);
    if(response.ok&&json)return {ok:true,data:json as T};
    return {ok:false,uncertain:mutation&&(response.status>=500||response.ok),error:[json?.message??`Game service returned ${response.status}.`,...(json?.blockers??[]).map((b:{detail:string})=>b.detail)].join(' ')};
  } catch {
    return {ok:false,uncertain:mutation,error:mutation?'Offer outcome is unknown. Refresh status or retry the same request.':'Preview unavailable. Check the game service and try again.'};
  }
}
export const previewExtensionRequest=(terms:ExtensionTerms)=>extensionRequest<ExtensionPreviewDto>('preview',terms);
export const submitExtensionRequest=(command:ExtensionCommand)=>extensionRequest<ExtensionOfferResultDto>('offers',command,true);
export const withdrawExtensionRequest=(id:string)=>extensionRequest<ExtensionWithdrawalResultDto>(`offers/${encodeURIComponent(id)}/withdraw`,{},true);
