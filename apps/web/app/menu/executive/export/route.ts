export async function GET(){
  const base=(process.env.NBA_API_URL??'http://127.0.0.1:4000').replace(/\/$/,'');
  const response=await fetch(`${base}/api/executive/export`,{cache:'no-store'});
  return new Response(await response.text(),{status:response.status,headers:{'content-type':'application/json','content-disposition':'attachment; filename="courtvision-executive.json"'}});
}
