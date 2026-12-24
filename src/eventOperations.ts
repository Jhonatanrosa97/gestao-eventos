import { useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

type OperationStatus = {
  participant_writes:boolean;
  current_lot_ready:boolean;
  calendar_writes:boolean;
};

export function useEventOperations(api:SupabaseClient,eventId:string|undefined,revision:number) {
  const [result,setResult]=useState<{eventId:string;revision:number;status:OperationStatus|null}|null>(null);
  useEffect(()=>{
    if (!eventId) return;
    let current=true;
    async function load(id:string) {
      try {
        const {data,error}=await api.rpc('read_event_operation_status',{p_event:id}).maybeSingle<OperationStatus>();
        if (current) setResult({eventId:id,revision,status:error?null:data});
      } catch {
        if (current) setResult({eventId:id,revision,status:null});
      }
    }
    void load(eventId);
    return ()=>{current=false;};
  },[api,eventId,revision]);
  const ready=Boolean(eventId && result?.eventId===eventId && result.revision===revision);
  const status=ready ? result?.status??null : null;
  return {status,loading:Boolean(eventId && !ready),failed:ready && !status};
}
