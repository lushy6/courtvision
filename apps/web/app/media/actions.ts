'use server';
import type { MediaFeedDto } from '@nba/server/api';
export async function refreshMedia():Promise<{feed:MediaFeedDto}|{error:string}>{
  try{
    const base=(process.env.NBA_API_URL??'http://127.0.0.1:4000').replace(/\/$/,'');
    const response=await fetch(`${base}/api/media/refresh`,{method:'POST',cache:'no-store'});
    return response.ok?{feed:await response.json() as MediaFeedDto}:{error:'Media feed unavailable. Try again.'};
  }catch{return {error:'The local game service is unavailable.'};}
}
