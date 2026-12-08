import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { customFetch } from '@workspace/api-client-react';
import { Button } from './ui/button';
import { Input } from './ui/input';

export function AllDayEventForm({event,onSuccess}:{event:any;onSuccess:()=>void}) {
  const [title,setTitle]=useState(event.title||'');
  const [start,setStart]=useState(event.startDate||'');
  const [end,setEnd]=useState(new Date(Date.parse(event.endDate)-86400000).toISOString().slice(0,10));
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const client=useQueryClient();
  async function save(remove=false){
    setBusy(true);setError('');
    try{
      if(!remove&&(!title.trim()||!start||!end||end<start))throw new Error('Enter a title and valid date range.');
      const endDate=remove?null:new Date(Date.parse(end)+86400000).toISOString().slice(0,10);
      await customFetch(`/api/meetings/${event.id}`,{method:remove?'DELETE':'PATCH',responseType:'json',...(remove?{}:{body:JSON.stringify({title:title.trim(),startDate:start,endDate})})});
      await client.invalidateQueries({queryKey:['/api/meetings']});onSuccess();
    }catch(e){setError(e instanceof Error?e.message:'Could not save event');}finally{setBusy(false);}
  }
  return <form className="space-y-4" onSubmit={e=>{e.preventDefault();void save();}}>
    <p className="text-sm text-muted-foreground">All-day event · does not block booking availability. No time or automatic reminder is assigned.</p>
    <label className="block text-sm">Title<Input required value={title} onChange={e=>setTitle(e.target.value)} disabled={busy}/></label>
    <label className="block text-sm">Start date<Input required type="date" value={start} onChange={e=>setStart(e.target.value)} disabled={busy}/></label>
    <label className="block text-sm">Last day (inclusive)<Input required type="date" min={start} value={end} onChange={e=>setEnd(e.target.value)} disabled={busy}/></label>
    {error&&<p role="alert" className="text-destructive">{error}</p>}
    <div className="flex gap-2"><Button disabled={busy} type="submit">Save event</Button><Button disabled={busy} variant="destructive" type="button" onClick={()=>{if(window.confirm('Delete this all-day event?'))void save(true);}}>Delete event</Button></div>
  </form>;
}
