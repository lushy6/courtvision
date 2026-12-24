'use server';
import { refresh } from 'next/cache';
export async function recordMoveGrades():Promise<{message:string;ok:boolean}>{
  try{const base=(process.env.NBA_API_URL??'http://127.0.0.1:4000').replace(/\/$/,'');const response=await fetch(`${base}/api/gm-moves/grade`,{method:'POST',cache:'no-store'});
    if(!response.ok)return {ok:false,message:'Grade recording is unavailable.'};
    const value=await response.json();refresh();return {ok:true,message:`${value.recorded} new production grades recorded. Missing or immature evidence stays ungraded.`};
  }catch{return {ok:false,message:'The local game service is unavailable.'};}
}
