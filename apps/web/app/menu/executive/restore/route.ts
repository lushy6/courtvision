export async function POST(request:Request){
  const body=await request.text();
  if(body.length>16*1024*1024)return Response.json({message:'Executive export exceeds 16 MB.'},{status:413});
  const base=(process.env.NBA_API_URL??'http://127.0.0.1:4000').replace(/\/$/,'');
  const response=await fetch(`${base}/api/executive/restore`,{method:'POST',headers:{'content-type':'application/json'},body,cache:'no-store'});
  return new Response(await response.text(),{status:response.status,headers:{'content-type':'application/json'}});
}
