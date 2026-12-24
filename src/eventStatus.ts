export const eventStatusLabels = {draft:'Rascunho',open:'Aberto',closed:'Encerrado'} as const;
export type EventStatus = keyof typeof eventStatusLabels;

export type ManagedEvent = {
  id:string; name:string; status:EventStatus; participant_portal_key:string|null;
  starts_on:string|null; ends_on:string|null; venue:string|null; city:string|null; state_code:string|null;
};
