type Request = (method: 'GET' | 'POST', path: string) => Promise<{status:number;json:unknown}>;
/** AUTO_GM: decline current draft interruptions through the user route; never wait on wall-clock expiry. */
export async function declineDraftOffers(request: Request): Promise<number> {
  const room = await request('GET','/draft/room');
  if(room.status!==200 || !room.json || typeof room.json!=='object') throw new Error('Could not read the draft room.');
  const offers=(room.json as {offers?:{id:string}[]}).offers;
  if(!Array.isArray(offers)) throw new Error('Draft room omitted its offer list.');
  for(const offer of [...offers].sort((a,b)=>a.id.localeCompare(b.id))){
    const result=await request('POST',`/trades/offers/${encodeURIComponent(offer.id)}/decline`);
    if(result.status!==200 || !['REJECTED','EXPIRED'].includes(String((result.json as {status?:unknown}|null)?.status)))
      throw new Error(`Could not confirm the draft offer response: ${offer.id}`);
  }
  return offers.length;
}
