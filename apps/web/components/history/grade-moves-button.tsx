'use client';
import { useState } from 'react';
import { recordMoveGrades } from '../../app/gm-profile/grade-actions';
export function GradeMovesButton(){
  const[pending,setPending]=useState(false),[message,setMessage]=useState('');
  return <div className="mt-3"><button type="button" disabled={pending} className="rounded bg-white/10 px-3 py-2 text-sm" onClick={async()=>{
    setPending(true);try{const result=await recordMoveGrades();setMessage(result.message);}finally{setPending(false);}
  }}>{pending?'Evaluating stored evidence…':'Record retrospective grades'}</button>{message&&<p role="status" className="mt-2 text-xs text-muted">{message}</p>}</div>;
}
